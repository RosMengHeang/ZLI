import {
  type Account,
  type ListedProviderKind,
  MAX_AGENT_NAME_LENGTH,
  type PermissionMode,
  type ProjectProjection,
  type RpcResponse,
  type RuntimeProjection,
  startingPermission,
  worktreeHasLiveThread,
} from "@zli-v2/contracts";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { accountOptions, defaultAccountId, launchAccountId } from "../accounts/accounts.js";
import { offListOf, pickableDiscoveries } from "../agent/agentsOff.js";
import { InstallAgentButton } from "../agent/InstallAgent.js";
import { listedDiscoveries, preferredProvider } from "../agent/providers.js";
import { insertAtCaret, usePastedSecrets } from "../chat/PastedSecrets.js";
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
import { type ChoiceOption, ChoiceSegmented, FormSection, ProviderOptions } from "../ui/Choice.js";
import { Dialog } from "../ui/Dialog.js";
import { Select } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { ModelMark, modelOptions } from "../ui/ModelMark.js";
import { Picker } from "../ui/Picker.js";
import { BranchStatus } from "./BranchStatus.js";
import { checkoutWorktree, type LaunchOptions, type Placement, safeBranchName } from "./launch.js";
import { type BranchRead, useProjectBranch } from "./projectBranch.js";
import { agentNameProblem, type SessionMode } from "./sessions.js";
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
  { value: "terminal", label: "Terminal", icon: "terminal" },
  { value: "chat", label: "Chat", icon: "message" },
];

export const viewHint: Record<SessionMode, string> = {
  terminal: "Runs the agent's own CLI inside the tile. You can't change this later.",
  chat: "Shows messages, a work log, and changed files. You can't change this later.",
};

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
  // Chat only, set in Settings, means every new agent is a chat and the dialog does not ask.
  const chatOnly =
    workStyleOf(settings.defaults) === "chat" ||
    listed.some(
      (entry) => entry.provider === provider && entry.status === "found" && (entry.bundled || entry.chatOnly),
    );
  const [chosenMode, setMode] = useState<SessionMode>(initial.mode ?? "terminal");
  const mode = chatOnly ? "chat" : chosenMode;
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(initial.permissionMode ?? "supervised");
  const [model, setModel] = useState(initial.model ?? "");
  const [showMissing, setShowMissing] = useState(false);
  // Unset follows the agent's default account, which can change while the dialog is open.
  const [pickedAccount, setPickedAccount] = useState<string>();
  const installed = listed.filter((entry) => entry.status === "found");
  const missing = listed.filter((entry) => entry.status !== "found");
  const shownProviders = installed.length === 0 || showMissing ? [...installed, ...missing] : installed;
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
  const [chosenPlacement, setPlacementKind] = useState<Placement["kind"]>(() =>
    !prefill && initialWorktreeId && projectWorktrees.some((worktree) => worktree.worktreeId === initialWorktreeId)
      ? "existing"
      : "new",
  );
  const branchFor = (agent: ListedProviderKind | undefined) =>
    prefill
      ? issueBranchName(settings.branchTemplate, agent, prefill.issue)
      : branchFromTemplate(settings.branchTemplate, agent);
  const [branch, setBranch] = useState(() => branchFor(provider));
  const [prompt, setPrompt] = useState(prefill?.prompt ?? "");
  const promptBox = useRef<HTMLTextAreaElement>(null);
  const pastedSecrets = usePastedSecrets({
    projectId,
    box: promptBox,
    onText: (pasted) => setPrompt((current) => insertAtCaret(promptBox.current, current, pasted)),
  });
  const [name, setName] = useState("");
  const [branchEdited, setBranchEdited] = useState(false);
  const [baseRef, setBaseRef] = useState("");
  const [pickedExistingId, setExistingId] = useState<string | undefined>(
    projectWorktrees.find((worktree) => worktree.worktreeId === initialWorktreeId)?.worktreeId ??
      projectWorktrees[0]?.worktreeId,
  );
  // A worktree made a moment ago can reach this window after the dialog opens. It is still the one in view, so
  // the dialog moves to it when it arrives, unless the person has already picked a place.
  const [awaitedWorktreeId, setAwaitedWorktreeId] = useState(() =>
    !prefill && !projection.worktrees.some((worktree) => worktree.worktreeId === initialWorktreeId)
      ? initialWorktreeId
      : undefined,
  );
  if (awaitedWorktreeId && projectWorktrees.some((worktree) => worktree.worktreeId === awaitedWorktreeId)) {
    setAwaitedWorktreeId(undefined);
    setPlacementKind("existing");
    setExistingId(awaitedWorktreeId);
  }
  // A worktree picked before switching projects belongs to the old project, so it gives way to this one's.
  const existingId = projectWorktrees.some((worktree) => worktree.worktreeId === pickedExistingId)
    ? pickedExistingId
    : projectWorktrees[0]?.worktreeId;
  // Worktrees need Git, so a folder without it only has its own checkout.
  const placementKind = noGit
    ? "checkout"
    : chosenPlacement === "existing" && existingId === undefined
      ? "new"
      : chosenPlacement;
  const machineBridge = getBridge()?.machine;
  const [machineError, setMachineError] = useState<string>();
  const machineControls = useMachineControls(machineBridge, setMachineError, { showOpened: false });
  const [busy, setBusy] = useState(false);
  // `busy` state lags a render behind, so two quick Cmd/Ctrl+Enter presses would both see it false.
  const launching = useRef(false);
  const [error, setError] = useState<string>();
  const submitRef = useRef<HTMLButtonElement>(null);
  const ids = useId();
  const discovery = listed.find((entry) => entry.provider === provider);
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
  const sharedWorktreeId =
    placementKind === "checkout" ? checkout?.worktreeId : placementKind === "existing" ? existingId : undefined;
  const sharing = sharedWorktreeId !== undefined && worktreeHasLiveThread(projection.threads, sharedWorktreeId);
  const newBranch = placementKind === "new" ? safeBranchName(branch) : "";
  const accountChoices = accountOptions(accounts, provider, off.accounts);
  const shownAccount = provider ? (pickedAccount ?? defaultAccountId(accounts, provider, off.accounts)) : "";

  const checkoutOption: ChoiceOption<Placement["kind"]> = {
    value: "checkout",
    label: "Current checkout",
    icon: "folder",
    title: project?.path,
  };
  const placementOptions: ChoiceOption<Placement["kind"]>[] = noGit
    ? [checkoutOption]
    : [
        {
          value: "new",
          label: "New worktree",
          icon: "branch",
          title: "Its own folder and branch, so agents never collide",
        },
        checkoutOption,
        ...(projectWorktrees.length > 0
          ? [{ value: "existing" as const, label: "Existing worktree", icon: "folderOpen" as const }]
          : []),
      ];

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
    }
    if (override.mode) setMode(override.mode);
    if (override.permissionMode) setPermissionMode(override.permissionMode);
  };

  const peerGrant = machineControls.identity?.kind === "peer" ? machineControls.identity.peerGrant : undefined;
  const peerReadOnly = peerGrant?.mode === "projects" && peerGrant.permission === "read";
  const peerProjectScoped = peerGrant?.mode === "projects";
  const effectiveMode: SessionMode = peerProjectScoped ? "chat" : mode;
  // In a terminal the agent's own CLI asks, so every level works there.
  const permissionAgent = effectiveMode === "chat" ? provider : provider === "cursor-agent" ? undefined : provider;
  const allowedPermissionOptions = useMemo(() => {
    const all = permissionOptionsFor(permissionAgent);
    return peerProjectScoped ? all.filter((opt) => opt.value !== "full-access") : all;
  }, [permissionAgent, peerProjectScoped]);
  const effectivePermissionMode: PermissionMode = startingPermission(
    permissionAgent,
    peerProjectScoped && permissionMode === "full-access" ? "supervised" : permissionMode,
  );

  const nameError = agentNameProblem(projection, projectId, name);

  const ready =
    !peerReadOnly &&
    nameError === undefined &&
    project !== undefined &&
    discovery?.status === "found" &&
    (placementKind !== "new" || newBranch.length > 0) &&
    (placementKind !== "existing" || existingId !== undefined);

  const submit = async () => {
    if (launching.current || !ready || !project || !provider) return;
    launching.current = true;
    const accountId = launchAccountId(accounts, provider, pickedAccount, off.accounts);
    const placement: Placement =
      placementKind === "new"
        ? { kind: "new", branch, baseRef }
        : placementKind === "checkout"
          ? { kind: "checkout" }
          : { kind: "existing", worktreeId: existingId ?? "" };
    setBusy(true);
    setError(undefined);
    try {
      window.localStorage.setItem(LAST_LAUNCH_KEY, JSON.stringify({ provider, mode, permissionMode }));
    } catch {
      // Remembering the last choice is a convenience only.
    }
    let failure: string | undefined;
    try {
      failure = await onSubmit({
        project,
        placement,
        provider,
        mode: effectiveMode,
        permissionMode: effectivePermissionMode,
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
    if (failure) setError(failure);
  };

  return (
    <>
      <Dialog
        label="New agent"
        size="lg"
        title="New agent"
        subtitle={projection.projects.length > 1 ? undefined : project?.name}
        className="new-agent-dialog"
        scrimLabel="Close new agent dialog"
        initialFocusRef={submitRef}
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
            {machineBridge && machineControls.identity && machineControls.view ? (
              <FormSection label="Machine">
                <div className="new-agent-machine-bar">
                  <div className="new-agent-machine-copy">
                    <Icon
                      name={
                        machineControls.identity.kind === "local"
                          ? "monitor"
                          : machineControls.shown?.cloud
                            ? "globe"
                            : "terminal"
                      }
                      size={15}
                    />
                    <span>{machineControls.identity.label}</span>
                    {machineControls.shown ? (
                      <Badge tone={machineStatus(machineControls.shown).tone} dot>
                        {machineControls.identity.kind === "local"
                          ? "Local"
                          : machineStatus(machineControls.shown).text}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="new-agent-machine-actions">
                    {machineControls.view.machines
                      .filter((entry) => entry.machineId !== machineControls.identity?.machineId && canShow(entry))
                      .slice(0, 2)
                      .map((entry) => (
                        <Button
                          key={entry.machineId}
                          size="xs"
                          disabled={machineControls.busy}
                          onClick={() => machineControls.switchTo(entry)}
                        >
                          Open {entry.label}
                        </Button>
                      ))}
                    {machineControls.view.machines
                      .filter(
                        (entry) =>
                          entry.machineId !== machineControls.identity?.machineId &&
                          !canShow(entry) &&
                          (entry.kind === "peer" || entry.cloud !== undefined) &&
                          entry.problem?.code !== "revoked",
                      )
                      .slice(0, 1)
                      .map((entry) => (
                        <Button
                          key={entry.machineId}
                          size="xs"
                          disabled={machineControls.busy}
                          loading={machineStatus(entry).busy === true}
                          onClick={() => void machineControls.connectGuided(entry.machineId)}
                        >
                          {entry.cloud ? "Wake" : "Connect"} {entry.label}
                        </Button>
                      ))}
                    {machineControls.canAddMore ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={machineControls.busy}
                        onClick={() => machineControls.openAdd()}
                      >
                        Add machine…
                      </Button>
                    ) : null}
                  </div>
                </div>
                {machineError ? (
                  <p className="inline-error" role="alert">
                    {machineError}
                  </p>
                ) : null}
              </FormSection>
            ) : null}

            {projection.projects.length > 1 ? (
              <FormSection label="Project" htmlFor={`${ids}-project`}>
                <Select<string>
                  id={`${ids}-project`}
                  label="Project"
                  value={projectId ?? ""}
                  options={projection.projects.map((candidate) => ({
                    value: candidate.projectId,
                    label: candidate.name,
                    icon: <Icon name="folder" size={15} />,
                  }))}
                  onChange={(next) => chooseProject(next as typeof projectId)}
                />
              </FormSection>
            ) : null}

            <FormSection label="Agent">
              {projection.providers === undefined ? (
                <p className="loading-line">
                  <span className="spinner" aria-hidden="true" />
                  Looking for installed agent CLIs
                </p>
              ) : listed.length === 0 ? (
                <p className="form-section-hint">
                  {listedDiscoveries(projection.providers).length > 0
                    ? "Every agent is switched off. Turn one on in Settings > Providers."
                    : "No agent CLIs were found on this computer."}
                </p>
              ) : (
                <>
                  <ProviderOptions
                    name="agent-provider"
                    entries={shownProviders}
                    value={provider}
                    onChange={(next) => {
                      setProvider(next as ListedProviderKind);
                      setModel("");
                      setPickedAccount(undefined);
                    }}
                  />
                  {installed.length > 0 && missing.length > 0 ? (
                    <button
                      className="form-link"
                      type="button"
                      aria-expanded={showMissing}
                      onClick={() => setShowMissing((value) => !value)}
                    >
                      {showMissing ? "Hide not installed" : `Show ${missing.length} not installed`}
                    </button>
                  ) : null}
                  {missing.length > 0 && (installed.length === 0 || showMissing) ? (
                    <ul className="new-agent-missing" aria-label="Agents not installed">
                      {missing.map((entry) => (
                        <li key={entry.provider}>
                          <span>{entry.displayName}</span>
                          <InstallAgentButton provider={entry.provider} name={entry.displayName} size="xs" />
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </>
              )}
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

            <FormSection
              label="Name"
              htmlFor={`${ids}-name`}
              hint={nameError ? undefined : "Optional. You and other agents can use it in place of the agent's id."}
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

            {peerReadOnly ? (
              <p className="inline-error" role="status">
                <Icon name="lock" size={13} />
                This host granted read-only access, so starting new agents is disabled here.
              </p>
            ) : null}

            {chatOnly || peerProjectScoped ? null : (
              <FormSection label="View" hint={viewHint[mode]}>
                <ChoiceSegmented<SessionMode>
                  name="agent-mode"
                  label="View"
                  value={mode}
                  options={viewOptions}
                  onChange={setMode}
                />
              </FormSection>
            )}

            <FormSection
              label="Workspace"
              hint={noGit ? "This folder is not a Git repository, so the agent works in the folder itself." : undefined}
            >
              <ChoiceSegmented<typeof placementKind>
                name="agent-placement"
                label="Workspace"
                value={placementKind}
                options={placementOptions}
                onChange={(kind) => {
                  setAwaitedWorktreeId(undefined);
                  setPlacementKind(kind);
                }}
              />
              <div className="workspace-detail">
                {placementKind === "new" ? (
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
                      {branchRead && branchRead.status !== "done" ? (
                        <span className="workspace-hint">
                          <BranchStatus read={branchRead} onRetry={folderBranch.retry} />
                        </span>
                      ) : branchRead?.status === "done" && branchRead.result.detachedAt ? (
                        <span className="workspace-hint">
                          <BranchStatus read={branchRead} />
                        </span>
                      ) : null}
                    </FormSection>
                  </div>
                ) : placementKind === "checkout" ? (
                  <p className="workspace-path" title={project?.path}>
                    <Icon name="folder" size={14} />
                    <span>{project?.path ?? "The project folder"}</span>
                    {branchRead?.status === "done" && !branchRead.result.git ? null : (
                      <BranchStatus read={branchRead} onRetry={folderBranch.retry} />
                    )}
                  </p>
                ) : (
                  <Select<string>
                    label="Worktree"
                    value={existingId ?? ""}
                    options={projectWorktrees.map((worktree) => ({
                      value: worktree.worktreeId,
                      label: worktree.branch,
                      icon: <Icon name="branch" size={15} />,
                    }))}
                    onChange={setExistingId}
                  />
                )}
              </div>
              {sharing ? (
                <p className="form-section-hint is-warning">
                  Another agent is already working here, so both will edit the same files.
                </p>
              ) : null}
            </FormSection>

            <div className="form-grid">
              <FormSection
                label="Model"
                htmlFor={`${ids}-model`}
                hint={modelUnsupported ? "Droid picks its model inside the CLI." : undefined}
              >
                <Picker
                  variant="field"
                  id={`${ids}-model`}
                  label="Model"
                  value={shownModel}
                  options={modelChoices}
                  disabled={modelUnsupported}
                  onChange={setModel}
                >
                  <ModelMark id={shownModel || undefined} label={modelLabel} agent={provider} size={15} />
                  <span className="picker-trigger-label">{modelLabel}</span>
                </Picker>
              </FormSection>
              <FormSection
                label="Permissions"
                htmlFor={`${ids}-permissions`}
                hint={permissionText(permissionAgent, effectivePermissionMode).hint}
              >
                <Picker<PermissionMode>
                  variant="field"
                  id={`${ids}-permissions`}
                  label="Permissions"
                  value={effectivePermissionMode}
                  options={allowedPermissionOptions}
                  onChange={setPermissionMode}
                >
                  <PermissionIcon mode={effectivePermissionMode} size={15} />
                  <span className="picker-trigger-label">
                    {permissionText(permissionAgent, effectivePermissionMode).label}
                  </span>
                </Picker>
              </FormSection>
            </div>

            {prefill ? (
              <FormSection
                label="First message"
                htmlFor={`${ids}-prompt`}
                hint="Sent to the agent as soon as it is ready. Edit it as you like."
              >
                <p className="new-agent-issue">
                  <Icon name="issue" size={14} />
                  <span>
                    From {ISSUE_SOURCE_NAMES[prefill.issue.source]} issue{" "}
                    <span className="issue-ref">{prefill.issue.reference}</span>
                  </span>
                </p>
                {pastedSecrets.notice}
                <textarea
                  ref={promptBox}
                  id={`${ids}-prompt`}
                  onPaste={pastedSecrets.hold}
                  className="textarea new-agent-prompt"
                  aria-label="First message"
                  rows={8}
                  value={prompt}
                  onChange={(event) => setPrompt(event.target.value)}
                />
              </FormSection>
            ) : null}

            {error ? (
              <p className="inline-error" role="alert">
                <Icon name="alert" size={13} />
                {error}
              </p>
            ) : null}
          </div>
          <div className="dialog-footer">
            <span className="dialog-footer-note">
              {newBranch ? (
                <>
                  Creates branch <code>{newBranch}</code>
                </>
              ) : null}
            </span>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              type="submit"
              ref={submitRef}
              disabled={!ready}
              loading={busy}
              shortcut="Mod+Enter"
            >
              {busy ? "Starting" : "Start agent"}
            </Button>
          </div>
        </form>
      </Dialog>
      {machineControls.dialogs}
    </>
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
    ...(defaults.mode ? { mode: defaults.mode } : {}),
    ...(defaults.permissionMode ? { permissionMode: defaults.permissionMode } : {}),
    ...(model ? { model } : {}),
  };
}
