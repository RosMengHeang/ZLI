import {
  type Account,
  type ListedProviderKind,
  MAX_AGENT_NAME_LENGTH,
  type PermissionMode,
  type ProjectProjection,
  type RpcResponse,
  type RuntimeProjection,
  worktreeHasLiveThread,
} from "@zli-v2/contracts";
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";

import { accountOptions, defaultAccountId, launchAccountId } from "../accounts/accounts.js";
import { offListOf, pickableDiscoveries } from "../agent/agentsOff.js";
import { InstallAgentButton } from "../agent/InstallAgent.js";
import { listedDiscoveries, preferredProvider } from "../agent/providers.js";
import { NEW_AGENT_DRAFT, readDraft, writeDraft } from "../chat/drafts.js";
import { PermissionIcon, permissionOptionsFor, permissionText } from "../chat/permissions.js";
import { ISSUE_SOURCE_NAMES, type IssueRef, issueBranchName } from "../issues/issueStart.js";
import { useMachineControls } from "../machines/MachineSwitcher.js";
import { canShow, machineStatus } from "../machines/machineStatus.js";
import { getBridge } from "../runtime/bridge.js";
import {
  branchFromTemplate,
  type LaunchDefaults,
  resolveLaunchDefaults,
  useAppSettings,
  workStyleOf,
} from "../settings/appSettings.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { type ChoiceOption, ChoiceSegmented, FormSection } from "../ui/Choice.js";
import { Collapse } from "../ui/Collapse.js";
import { Dialog } from "../ui/Dialog.js";
import { Select } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { ModelMark, modelOptions } from "../ui/ModelMark.js";
import { Picker, type PickerOption } from "../ui/Picker.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { BranchStatus } from "./BranchStatus.js";
import { checkoutWorktree, type LaunchOptions, type Placement, safeBranchName } from "./launch.js";
import { type BranchRead, useProjectBranch } from "./projectBranch.js";
import { agentNameProblem, type SessionMode } from "./sessions.js";
import "../chat/chat.css";
import "../issues/issues.css";

const LAST_LAUNCH_KEY = "zli.lastLaunch.v1";
const noAccounts: readonly Account[] = [];

function readLastLaunch(): LaunchDefaults {
  try {
    const value = JSON.parse(window.localStorage.getItem(LAST_LAUNCH_KEY) ?? "{}") as LaunchDefaults;
    if (typeof value !== "object" || value === null) return {};
    // The last launch never pins a model; that only comes from Settings.
    const { model: _model, ...rest } = value;
    return rest;
  } catch {
    return {};
  }
}

export type NewAgentRequest = LaunchOptions & {
  project: ProjectProjection;
  placement: Placement;
  /** Sent to the agent once it is ready. */
  prompt?: string;
  /** A chat that waits for its first message before its agent starts. */
  draft?: boolean;
  /** The new session's id, when the caller keeps something for it, such as a branch's conversation. */
  sessionId?: string;
};

/** Starting values when the agent is started from an issue. */
export type NewAgentPrefill = { issue: IssueRef; prompt: string };

export const viewOptions: readonly ChoiceOption<SessionMode>[] = [
  { value: "chat", label: "Chat", icon: "message" },
  { value: "terminal", label: "Terminal", icon: "terminal" },
];

export const viewHint: Record<SessionMode, string> = {
  terminal: "Runs the agent's own CLI inside the tile. You can't change this later.",
  chat: "Shows messages, a work log, and changed files. You can't change this later.",
};

/** One list for where the agent works: a new worktree, the project folder, or a worktree that already exists. */
type WorkspaceChoice = "new" | "checkout" | `worktree:${string}`;
const worktreeChoice = (worktreeId: string): WorkspaceChoice => `worktree:${worktreeId}`;

/**
 * New agent with every option. It opens as a chat: a message box with the agent, model, and permissions in it, and
 * where the agent works right under it. What most chats never change (Terminal view, name, branch, account,
 * machine) waits under Options, whose closed row names the choices that matter.
 */
export function NewAgentDialog({
  projection,
  initialProject,
  initialWorktreeId,
  prefill,
  accounts = noAccounts,
  dispatch,
  onClose,
  onSubmit,
}: {
  projection: RuntimeProjection;
  initialProject: ProjectProjection | undefined;
  initialWorktreeId: string | undefined;
  prefill?: NewAgentPrefill | undefined;
  accounts?: readonly Account[];
  /** Reads the project folder's branch before ZLI has a checkout for it. */
  dispatch?: (request: unknown) => Promise<RpcResponse | undefined>;
  onClose(): void;
  onSubmit(request: NewAgentRequest): Promise<string | undefined>;
}) {
  const settings = useAppSettings();
  const last = useMemo(readLastLaunch, []);
  // Agents switched off in Settings > Providers are not offered here.
  const off = offListOf(settings);
  const listed = useMemo(
    () => listedDiscoveries(pickableDiscoveries(projection.providers, offListOf(settings), accounts)),
    [projection.providers, settings, accounts],
  );
  const [projectId, setProjectId] = useState(initialProject?.projectId ?? projection.projects[0]?.projectId);
  const [initial] = useState(() => launchStart(listed, resolveLaunchDefaults(settings, projectId, last)));
  const [provider, setProvider] = useState<ListedProviderKind | undefined>(initial.provider);
  const machineBridge = getBridge()?.machine;
  const [machineError, setMachineError] = useState<string>();
  const machineControls = useMachineControls(machineBridge, setMachineError);
  const peerGrant = machineControls.identity?.kind === "peer" ? machineControls.identity.peerGrant : undefined;
  const peerReadOnly = peerGrant?.mode === "projects" && peerGrant.permission === "read";
  const peerProjectScoped = peerGrant?.mode === "projects";
  // Chat only, set in Settings, means every new agent is a chat and the dialog does not ask.
  const chatOnly =
    peerProjectScoped ||
    workStyleOf(settings.defaults) === "chat" ||
    listed.some(
      (entry) => entry.provider === provider && entry.status === "found" && (entry.bundled || entry.chatOnly),
    );
  // Unset follows the project's view from Settings, which is Chat unless the person chose Terminal there.
  const [pickedMode, setPickedMode] = useState<SessionMode>();
  const mode = chatOnly ? "chat" : (pickedMode ?? resolveLaunchDefaults(settings, projectId).mode ?? "chat");
  const [chosenPermissionMode, setPermissionMode] = useState<PermissionMode>(initial.permissionMode ?? "supervised");
  const permissionMode: PermissionMode =
    peerProjectScoped && chosenPermissionMode === "full-access" ? "supervised" : chosenPermissionMode;
  const permissionOptions = useMemo(() => {
    const all = permissionOptionsFor(provider);
    return peerProjectScoped ? all.filter((option) => option.value !== "full-access") : all;
  }, [provider, peerProjectScoped]);
  const permission = permissionText(provider, permissionMode);
  const [model, setModel] = useState(initial.model ?? "");
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [showMissing, setShowMissing] = useState(false);
  // Unset follows the agent's default account, which can change while the dialog is open.
  const [pickedAccount, setPickedAccount] = useState<string>();
  const installed = listed.filter((entry) => entry.status === "found");
  const missing = listed.filter((entry) => entry.status !== "found");
  const project = projection.projects.find((candidate) => candidate.projectId === projectId);
  const projectWorktrees = projection.worktrees.filter(
    (worktree) =>
      worktree.projectId === projectId &&
      worktree.kind !== "checkout" &&
      (worktree.status === "ready" ||
        worktree.status === "queued" ||
        worktree.status === "creating" ||
        worktree.status === "fetching" ||
        worktree.status === "bootstrapping"),
  );
  const noGit = project?.git === false;
  const [chosenWorkspace, setWorkspace] = useState<WorkspaceChoice>(() =>
    !prefill && initialWorktreeId && projectWorktrees.some((worktree) => worktree.worktreeId === initialWorktreeId)
      ? worktreeChoice(initialWorktreeId)
      : "new",
  );
  const existing = projectWorktrees.find((worktree) => worktreeChoice(worktree.worktreeId) === chosenWorkspace);
  // Worktrees need Git, so a folder without it only has its own checkout. A worktree picked before switching
  // projects belongs to the old project, so it gives way to a new one.
  const workspace: WorkspaceChoice = noGit
    ? "checkout"
    : existing || chosenWorkspace === "checkout"
      ? chosenWorkspace
      : "new";
  const branchFor = (agent: ListedProviderKind | undefined) =>
    prefill
      ? issueBranchName(settings.branchTemplate, agent, prefill.issue)
      : branchFromTemplate(settings.branchTemplate, agent);
  const [branch, setBranch] = useState(() => branchFor(provider));
  const [prompt, setPrompt] = useState(() => prefill?.prompt ?? readDraft(NEW_AGENT_DRAFT));
  const [name, setName] = useState("");
  const [branchEdited, setBranchEdited] = useState(false);
  const [baseRef, setBaseRef] = useState("");
  const [busy, setBusy] = useState(false);
  // `busy` state lags a render behind, so two quick Cmd/Ctrl+Enter presses would both see it false.
  const launching = useRef(false);
  const [error, setError] = useState<string>();
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const ids = useId();
  const discovery = listed.find((entry) => entry.provider === provider);
  const agentName = discovery?.displayName ?? "the agent";
  const models = discovery?.status === "found" ? (discovery.models ?? []) : [];
  const modelUnsupported = mode === "terminal" && provider === "droid";
  const modelChoices = useMemo(() => modelOptions(models, model || undefined, provider), [models, model, provider]);
  const shownModel = modelUnsupported ? "" : model;
  const modelLabel = modelChoices.find((option) => option.value === shownModel)?.label ?? shownModel;
  const checkout = project ? checkoutWorktree(projection, project) : undefined;
  // A folder added a moment ago has no checkout yet, so its branch is read from the folder.
  const knownBranch = checkout && checkout.branch !== "HEAD" ? checkout.branch : undefined;
  const folderBranch = useProjectBranch(knownBranch ? undefined : dispatch, projectId);
  const branchRead: BranchRead | undefined = knownBranch
    ? { status: "done", result: { git: true, branch: knownBranch } }
    : folderBranch.read;
  const currentBranch = branchRead?.status === "done" ? branchRead.result.branch : undefined;
  const sharedWorktreeId = workspace === "checkout" ? checkout?.worktreeId : existing?.worktreeId;
  const sharing = sharedWorktreeId !== undefined && worktreeHasLiveThread(projection.threads, sharedWorktreeId);
  const newBranch = workspace === "new" ? safeBranchName(branch) : "";
  const accountChoices = accountOptions(accounts, provider, off.accounts);
  const shownAccount = provider ? (pickedAccount ?? defaultAccountId(accounts, provider, off.accounts)) : "";

  const workspaceOptions: PickerOption<WorkspaceChoice>[] = [
    ...(noGit
      ? []
      : [
          {
            value: "new" as const,
            label: "New worktree",
            description: "Its own folder and branch",
            icon: <Icon name="branch" size={15} />,
          },
        ]),
    {
      value: "checkout",
      label: "Current checkout",
      description: "Works in the project folder itself",
      icon: <Icon name="folder" size={15} />,
    },
    ...(noGit
      ? []
      : projectWorktrees.map((worktree) => ({
          value: worktreeChoice(worktree.worktreeId),
          label: worktree.branch,
          icon: <Icon name="folderOpen" size={15} />,
          group: "Existing worktrees",
        }))),
  ];
  const workspaceOption = workspaceOptions.find((option) => option.value === workspace);

  // The agent list can arrive after the dialog opens, or an agent can finish installing while it is open.
  const needsAgent = discovery?.status !== "found" && installed.length > 0;
  useEffect(() => {
    if (!needsAgent) return;
    const start = launchStart(listed, resolveLaunchDefaults(settings, projectId, last));
    setProvider(start.provider);
    setModel(start.model ?? "");
    setPickedAccount(undefined);
  }, [needsAgent, listed, settings, projectId, last]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: branchFor only reads the template and the prefill.
  useEffect(() => {
    if (!branchEdited) setBranch(branchFor(provider));
  }, [provider, branchEdited, settings.branchTemplate]);

  const chooseProject = (nextId: typeof projectId) => {
    setProjectId(nextId);
    // Moving to another project applies that project's own settings, and leaves other choices alone.
    const override = nextId ? settings.projects[nextId] : undefined;
    if (!override) return;
    const start = launchStart(listed, override);
    if (override.provider && start.provider === override.provider) {
      setProvider(start.provider);
      setModel(start.model ?? "");
      setPickedAccount(undefined);
    }
    if (override.mode) setPickedMode(undefined);
    if (override.permissionMode) setPermissionMode(override.permissionMode);
  };

  const nameError = agentNameProblem(projection, projectId, name);
  const branchMissing = workspace === "new" && newBranch.length === 0;

  const ready =
    !peerReadOnly &&
    nameError === undefined &&
    project !== undefined &&
    discovery?.status === "found" &&
    !branchMissing;

  /** The message outlives the dialog, so a stray click outside never loses it. An issue's own text is not kept. */
  const keepMessage = (text: string) => {
    if (!prefill) writeDraft(NEW_AGENT_DRAFT, text);
  };

  const submit = async () => {
    if (launching.current || !ready || !project || !provider) return;
    launching.current = true;
    const accountId = launchAccountId(accounts, provider, pickedAccount, off.accounts);
    const placement: Placement = existing
      ? { kind: "existing", worktreeId: existing.worktreeId }
      : workspace === "checkout"
        ? { kind: "checkout" }
        : { kind: "new", branch, baseRef };
    setBusy(true);
    setError(undefined);
    keepMessage("");
    try {
      window.localStorage.setItem(LAST_LAUNCH_KEY, JSON.stringify({ provider, permissionMode }));
    } catch {
      // Remembering the last choice is a convenience only.
    }
    let failure: string | undefined;
    try {
      failure = await onSubmit({
        project,
        placement,
        provider,
        mode,
        permissionMode,
        ...(model && !modelUnsupported ? { model } : {}),
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        ...(accountId ? { accountId } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
      });
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : String(cause);
    } finally {
      launching.current = false;
      setBusy(false);
    }
    if (failure) {
      setError(failure);
      keepMessage(prompt);
      // A taken branch name or a base that does not exist is fixed in Options.
      if (placement.kind === "new") setOptionsOpen(true);
    }
  };

  /** Enter sends, as in every message box. With nothing typed it does nothing, so an agent never starts by accident. */
  const onMessageKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing)
      return;
    event.preventDefault();
    if (prompt.trim()) void submit();
  };

  const optionsSummary = [
    chatOnly ? undefined : viewOptions.find((option) => option.value === mode)?.label,
    name.trim() || undefined,
    accountChoices.find((option) => option.value === shownAccount)?.label,
    machineControls.view ? machineControls.identity?.label : undefined,
  ].filter(Boolean);

  return (
    <>
      <Dialog
        label="New agent"
        size="lg"
        title={mode === "chat" ? "New chat" : "New terminal agent"}
        className="new-agent-dialog"
        scrimLabel="Close new agent dialog"
        initialFocusRef={messageRef}
        onClose={onClose}
      >
        <form
          className="dialog-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void submit();
            }
          }}
        >
          <div className="dialog-body new-agent-body">
            {prefill ? (
              <p className="new-agent-issue">
                <Icon name="issue" size={14} />
                <span>
                  From {ISSUE_SOURCE_NAMES[prefill.issue.source]} issue{" "}
                  <span className="issue-ref">{prefill.issue.reference}</span>
                </span>
              </p>
            ) : null}

            <div className="composer-shell new-agent-composer">
              <div className="composer-well">
                <div className="composer">
                  <textarea
                    ref={messageRef}
                    aria-label="First message"
                    rows={3}
                    value={prompt}
                    placeholder={
                      mode === "chat"
                        ? `Ask ${agentName} anything${project ? ` in ${project.name}` : ""}`
                        : `Optional. Typed into ${agentName} once its terminal is ready`
                    }
                    onChange={(event) => {
                      setPrompt(event.target.value);
                      keepMessage(event.target.value);
                    }}
                    onKeyDown={onMessageKeyDown}
                  />
                  <div className="composer-footer">
                    {projection.providers === undefined ? (
                      <span className="loading-line" role="status">
                        <span className="spinner" aria-hidden="true" />
                        Looking for installed agents
                      </span>
                    ) : installed.length > 0 && provider ? (
                      <>
                        <Picker<ListedProviderKind>
                          label="Agent"
                          value={provider}
                          options={installed.map((entry) => ({
                            value: entry.provider as ListedProviderKind,
                            label: entry.displayName,
                            description: entry.version,
                            icon: (
                              <ProviderMark
                                provider={entry.provider}
                                size={15}
                                iconUrl={entry.status === "found" ? entry.iconUrl : undefined}
                              />
                            ),
                          }))}
                          onChange={(next) => {
                            setProvider(next);
                            setModel("");
                            setPickedAccount(undefined);
                          }}
                        >
                          <ProviderMark
                            provider={provider}
                            size={14}
                            iconUrl={discovery?.status === "found" ? discovery.iconUrl : undefined}
                          />
                          <span className="picker-trigger-label">{agentName}</span>
                        </Picker>
                        <Picker
                          label="Model"
                          className="composer-model"
                          value={shownModel}
                          options={modelChoices}
                          disabled={modelUnsupported}
                          tooltip={modelUnsupported ? "Droid picks its model inside the CLI." : undefined}
                          onChange={setModel}
                        >
                          <ModelMark id={shownModel || undefined} label={modelLabel} agent={provider} size={14} />
                          <span className="picker-trigger-label">{modelLabel}</span>
                        </Picker>
                      </>
                    ) : null}
                    <span className="composer-spacer" />
                    <Picker<PermissionMode>
                      label="Permissions"
                      className={`composer-permission is-${permissionMode}`}
                      value={permissionMode}
                      options={permissionOptions}
                      tooltip={`${permission.label}: ${permission.hint}`}
                      onChange={setPermissionMode}
                    >
                      <PermissionIcon mode={permissionMode} />
                      <span className="picker-trigger-label">{permission.label}</span>
                    </Picker>
                  </div>
                </div>
                <div className="composer-below">
                  {projection.projects.length > 1 ? (
                    <Picker<string>
                      label="Project"
                      value={projectId ?? ""}
                      options={projection.projects.map((candidate) => ({
                        value: candidate.projectId,
                        label: candidate.name,
                        icon: <Icon name="folder" size={15} />,
                      }))}
                      tooltip={project?.path}
                      onChange={(next) => chooseProject(next as typeof projectId)}
                    >
                      <Icon name="folder" size={13} />
                      <span className="picker-trigger-label">{project?.name}</span>
                    </Picker>
                  ) : (
                    <span className="new-agent-project" title={project?.path}>
                      <Icon name="folder" size={13} />
                      <span>{project?.name}</span>
                    </span>
                  )}
                  <Picker<WorkspaceChoice>
                    label="Workspace"
                    value={workspace}
                    options={workspaceOptions}
                    onChange={setWorkspace}
                  >
                    <Icon name={existing ? "folderOpen" : workspace === "checkout" ? "folder" : "branch"} size={13} />
                    <span className="picker-trigger-label">{workspaceOption?.label}</span>
                  </Picker>
                  {workspace === "checkout" && !noGit ? (
                    <BranchStatus read={branchRead} onRetry={folderBranch.retry} />
                  ) : null}
                </div>
              </div>
            </div>

            {projection.providers !== undefined && installed.length === 0 ? (
              <div className="new-agent-none">
                <p className="form-section-hint">
                  {listed.length === 0 && listedDiscoveries(projection.providers).length > 0
                    ? "Every agent is switched off. Turn one on in Settings > Providers."
                    : missing.length > 0
                      ? "No agent is installed on this computer. Install one to start."
                      : "No agent CLIs were found on this computer."}
                </p>
                <MissingAgents entries={missing} />
              </div>
            ) : null}
            {noGit ? (
              <p className="form-section-hint">
                This folder is not a Git repository, so the agent works in the folder itself.
              </p>
            ) : null}
            {sharing ? (
              <p className="form-section-hint is-warning">
                Another agent is already working here, so both will edit the same files.
              </p>
            ) : null}
            {peerReadOnly ? (
              <p className="inline-error" role="status">
                <Icon name="lock" size={13} />
                This host granted read-only access, so starting new agents is disabled here.
              </p>
            ) : null}
            {error ? (
              <p className="inline-error" role="alert">
                <Icon name="alert" size={13} />
                {error}
              </p>
            ) : null}

            <div className="new-agent-options">
              <button
                type="button"
                className="new-agent-options-toggle"
                aria-expanded={optionsOpen}
                aria-controls={optionsOpen ? `${ids}-options` : undefined}
                onClick={() => setOptionsOpen((value) => !value)}
              >
                <Icon name="chevronRight" size={13} />
                <span>Options</span>
                {optionsOpen || optionsSummary.length === 0 ? null : (
                  <span className="new-agent-options-summary">{optionsSummary.join(", ")}</span>
                )}
              </button>
              <Collapse open={optionsOpen}>
                <div className="new-agent-options-body" id={`${ids}-options`}>
                  {chatOnly ? null : (
                    <FormSection label="View" hint={viewHint[mode]}>
                      <ChoiceSegmented<SessionMode>
                        name="agent-mode"
                        label="View"
                        value={mode}
                        options={viewOptions}
                        onChange={setPickedMode}
                      />
                    </FormSection>
                  )}

                  {workspace === "new" ? (
                    <div className="form-grid">
                      <FormSection label="Branch name" htmlFor={`${ids}-branch`}>
                        <input
                          id={`${ids}-branch`}
                          className="input is-mono"
                          aria-label="Branch name"
                          value={branch}
                          onChange={(event) => {
                            setBranch(event.target.value);
                            setBranchEdited(true);
                          }}
                          placeholder="feature/my-change"
                          spellCheck={false}
                        />
                      </FormSection>
                      <FormSection label="Start from" htmlFor={`${ids}-base`}>
                        <input
                          id={`${ids}-base`}
                          className="input is-mono"
                          aria-label="Start from"
                          value={baseRef}
                          onChange={(event) => setBaseRef(event.target.value)}
                          placeholder={currentBranch ?? "HEAD"}
                          spellCheck={false}
                        />
                        {branchRead && (branchRead.status !== "done" || branchRead.result.detachedAt) ? (
                          <span className="workspace-hint">
                            <BranchStatus read={branchRead} onRetry={folderBranch.retry} />
                          </span>
                        ) : null}
                      </FormSection>
                    </div>
                  ) : null}

                  <FormSection
                    label="Name"
                    htmlFor={`${ids}-name`}
                    hint={
                      nameError ? undefined : "Optional. You and other agents can use it in place of the agent's id."
                    }
                  >
                    <input
                      id={`${ids}-name`}
                      className="input"
                      aria-label="Name"
                      aria-invalid={nameError ? true : undefined}
                      aria-describedby={nameError ? `${ids}-name-error` : undefined}
                      value={name}
                      maxLength={MAX_AGENT_NAME_LENGTH}
                      onChange={(event) => setName(event.target.value)}
                      placeholder="Bob"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    {nameError ? (
                      <p id={`${ids}-name-error`} className="form-section-hint is-warning" role="alert">
                        {nameError}
                      </p>
                    ) : null}
                  </FormSection>

                  {accountChoices.length > 0 ? (
                    <FormSection label="Account" htmlFor={`${ids}-account`}>
                      <Select<string>
                        id={`${ids}-account`}
                        label="Account"
                        value={shownAccount}
                        options={accountChoices.map((option) => ({ ...option, icon: <Icon name="user" size={15} /> }))}
                        onChange={setPickedAccount}
                      />
                    </FormSection>
                  ) : null}

                  <MachineSection controls={machineControls} error={machineError} />

                  {installed.length > 0 && missing.length > 0 ? (
                    <div>
                      <button
                        className="form-link"
                        type="button"
                        aria-expanded={showMissing}
                        onClick={() => setShowMissing((value) => !value)}
                      >
                        {showMissing ? "Hide agents not installed" : `Show ${missing.length} not installed`}
                      </button>
                      {showMissing ? <MissingAgents entries={missing} /> : null}
                    </div>
                  ) : null}
                </div>
              </Collapse>
            </div>
          </div>
          <div className="dialog-footer">
            <span className="dialog-footer-note">
              {branchMissing ? (
                "Give the new branch a name in Options."
              ) : nameError && !optionsOpen ? (
                "Fix the agent's name in Options."
              ) : newBranch ? (
                <>
                  Creates branch <code>{newBranch}</code>
                </>
              ) : null}
            </span>
            <Button
              onClick={() => {
                keepMessage("");
                onClose();
              }}
            >
              Cancel
            </Button>
            <Button variant="primary" type="submit" disabled={!ready} loading={busy} shortcut="Mod+Enter">
              {busy ? "Starting" : mode === "chat" ? "Start chat" : "Start agent"}
            </Button>
          </div>
        </form>
      </Dialog>
      {machineControls.dialogs}
    </>
  );
}

/** Agents ZLI knows that are not on this computer, each with its Install button. */
function MissingAgents({ entries }: { entries: ReturnType<typeof listedDiscoveries> }) {
  if (entries.length === 0) return null;
  return (
    <ul className="new-agent-missing" aria-label="Agents not installed">
      {entries.map((entry) => (
        <li key={entry.provider} title={entry.status === "found" ? undefined : entry.reason}>
          <span>{entry.displayName}</span>
          <InstallAgentButton provider={entry.provider} name={entry.displayName} size="xs" />
        </li>
      ))}
    </ul>
  );
}

/** The machine this window shows, with the quickest ways to another one. Nothing outside the desktop app. */
function MachineSection({
  controls,
  error,
}: {
  controls: ReturnType<typeof useMachineControls>;
  error: string | undefined;
}) {
  const { identity, view, shown } = controls;
  if (!identity || !view) return null;
  const others = view.machines.filter((entry) => entry.machineId !== identity.machineId);
  return (
    <FormSection label="Machine">
      <div className="new-agent-machine-bar">
        <div className="new-agent-machine-copy">
          <Icon name={identity.kind === "local" ? "monitor" : shown?.cloud ? "globe" : "terminal"} size={15} />
          <span>{identity.label}</span>
          {shown ? (
            <Badge tone={machineStatus(shown).tone} dot>
              {identity.kind === "local" ? "Local" : machineStatus(shown).text}
            </Badge>
          ) : null}
        </div>
        <div className="new-agent-machine-actions">
          {others
            .filter((entry) => canShow(entry))
            .slice(0, 2)
            .map((entry) => (
              <Button key={entry.machineId} size="xs" disabled={controls.busy} onClick={() => controls.switchTo(entry)}>
                Switch to {entry.label}
              </Button>
            ))}
          {others
            .filter((entry) => !canShow(entry) && entry.kind === "peer" && entry.problem?.code !== "revoked")
            .slice(0, 1)
            .map((entry) => (
              <Button
                key={entry.machineId}
                size="xs"
                disabled={controls.busy}
                onClick={() => void controls.connectGuided(entry.machineId)}
              >
                Connect {entry.label}
              </Button>
            ))}
          {controls.canAddMore ? (
            <Button size="xs" variant="ghost" disabled={controls.busy} onClick={() => controls.openAdd()}>
              Add machine…
            </Button>
          ) : null}
        </div>
      </div>
      {error ? (
        <p className="inline-error" role="alert">
          {error}
        </p>
      ) : null}
    </FormSection>
  );
}

/**
 * Turns the resolved defaults into the dialog's starting state: a default agent that is not installed falls
 * back to the preferred one, and a default model is kept only if that agent still offers it.
 */
function launchStart(listed: ReturnType<typeof listedDiscoveries>, defaults: LaunchDefaults): LaunchDefaults {
  const found = listed.find((entry) => entry.provider === defaults.provider && entry.status === "found");
  const provider = found?.provider ?? preferredProvider(listed);
  const models = found?.status === "found" ? (found.models ?? []) : [];
  const model =
    found && defaults.model && models.some((option) => option.id === defaults.model) ? defaults.model : undefined;
  return {
    ...(provider ? { provider } : {}),
    ...(defaults.permissionMode ? { permissionMode: defaults.permissionMode } : {}),
    ...(model ? { model } : {}),
  };
}
