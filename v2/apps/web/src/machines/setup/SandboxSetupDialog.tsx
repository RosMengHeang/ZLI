import {
  awakeSummary,
  type CloudProviderId,
  parseGitHubRepo,
  type RuntimeProjection,
  SANDBOX_BASE_WEBSITES,
  type SandboxSetup,
  type SandboxSetupRun,
  type SandboxSetupStep,
  type SandboxStatus,
  sandboxAbilities,
} from "@zli-v2/contracts";
import { type FormEvent, useContext, useEffect, useId, useRef, useState } from "react";

import { agentStatus } from "../../agent/agentStatus.js";
import { AgentInstallContext, type RunInstall } from "../../agent/InstallAgent.js";
import { listedDiscoveries } from "../../agent/providers.js";
import { openExternalLink } from "../../review/links.js";
import type { MachineBridge } from "../../runtime/bridge.js";
import { useRuntime, useRuntimeSelector } from "../../runtime/RuntimeProvider.js";
import { Button, IconButton } from "../../ui/Button.js";
import { Dialog } from "../../ui/Dialog.js";
import { Field, Select } from "../../ui/Field.js";
import { Icon } from "../../ui/Icon.js";
import { LoadingState } from "../../ui/Pane.js";
import { Segmented } from "../../ui/Segmented.js";
import { canChat, HostAgents } from "../HostAgents.js";
import { useMachineView } from "../useMachineView.js";
import {
  draftOf,
  EMPTY_DRAFT,
  hasExtras,
  keptLimit,
  readDraft,
  type SetupDraft,
  type SetupProblem,
} from "./setupForm.js";
import "./setup.css";

type SetupBridge = NonNullable<MachineBridge["setup"]>;

const TOKEN_PAGE = "https://github.com/settings/personal-access-tokens/new";
const NEW_SETUP = "";
const NO_PROJECTS: RuntimeProjection["projects"] = [];
const selectProjects = (projection: RuntimeProjection | undefined) => projection?.projects ?? NO_PROJECTS;
const selectProviders = (projection: RuntimeProjection | undefined) => projection?.providers;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const STEPS: Record<SandboxSetupStep, string> = {
  github: "Sign in to GitHub",
  signout: "Remove the GitHub sign-in",
  project: "Get the project",
  packages: "Install packages",
  secrets: "Add secrets",
  commands: "Run your commands",
  websites: "Limit websites",
};

/** This machine's setup state, kept current by the main process. */
function useSandboxStatus(setup: SetupBridge | undefined, machineId: string | undefined): SandboxStatus | undefined {
  const [status, setStatus] = useState<SandboxStatus>();
  useEffect(() => {
    if (!setup || !machineId) return;
    let live = true;
    let heard = false;
    const off = setup.onChange((next) => {
      if (next.machineId !== machineId) return;
      heard = true;
      setStatus(next);
    });
    void setup.status(machineId).then(
      (first) => {
        if (live && !heard) setStatus(first);
      },
      () => undefined,
    );
    return () => {
      live = false;
      off();
    };
  }, [setup, machineId]);
  return status;
}

/**
 * Opens the setup window on a cloud machine's own page, when it was asked for. While a sign-in runs in a terminal
 * the window steps aside and leaves a button to come back.
 */
export function SandboxSetupHost({
  machine,
  onStartChat,
}: {
  machine: MachineBridge | undefined;
  onStartChat(repo: string | undefined): void;
}) {
  const identity = machine?.current();
  const machineId = identity && identity.kind !== "local" ? identity.machineId : undefined;
  const status = useSandboxStatus(machineId ? machine?.setup : undefined, machineId);
  const view = useMachineView(machineId ? machine : undefined);
  const cloud = view?.machines.find((entry) => entry.machineId === machineId)?.cloud;
  const install = useContext(AgentInstallContext);
  const [aside, setAside] = useState(false);
  const wanted = status?.wanted === true;
  useEffect(() => {
    if (!wanted) setAside(false);
  }, [wanted]);
  if (!machine?.setup || !identity || !machineId || !status || !wanted || !cloud) return null;
  const { setup } = machine;
  if (aside) {
    return (
      <Button size="sm" icon="settings" onClick={() => setAside(false)}>
        Continue setup
      </Button>
    );
  }
  const close = () => void setup.want(machineId, false).catch(() => undefined);
  const installAside: RunInstall | undefined =
    install &&
    (async (...input) => {
      const failed = await install(...input);
      if (!failed) setAside(true);
      return failed;
    });
  return (
    <AgentInstallContext.Provider value={installAside}>
      <SandboxSetupDialog
        setup={setup}
        machineId={machineId}
        label={identity.label}
        provider={cloud.provider}
        status={status}
        onClose={close}
        onStartChat={(repo) => {
          close();
          onStartChat(repo);
        }}
      />
    </AgentInstallContext.Provider>
  );
}

export function SandboxSetupDialog({
  setup,
  machineId,
  label,
  provider,
  status,
  onClose,
  onStartChat,
}: {
  setup: SetupBridge;
  machineId: string;
  label: string;
  provider: CloudProviderId;
  status: SandboxStatus;
  onClose(): void;
  onStartChat(repo: string | undefined): void;
}) {
  const projects = useRuntimeSelector(selectProjects);
  const agents = listedDiscoveries(useRuntimeSelector(selectProviders)).filter(canChat);
  const signedIn = agents.find((entry) => agentStatus(entry).kind !== "unknown");
  const [setups, setSetups] = useState<SandboxSetup[]>();
  const [editing, setEditing] = useState(false);
  const { run, repo, awake } = status;
  const running = run?.state === "running";
  const hasProject = projects.length > 0;
  const showForm = !running && (editing || run?.state === "failed" || (run?.state !== "done" && !hasProject));

  useEffect(() => {
    let live = true;
    void setup.list().then(
      (list) => live && setSetups(list),
      () => live && setSetups([]),
    );
    return () => {
      live = false;
    };
  }, [setup]);

  const ready = hasProject && agents.length > 0 && !showForm && !running;
  const note = running
    ? "You can close this window. Setup keeps going."
    : ready
      ? signedIn
        ? `Ready. ${signedIn.displayName} can work here.`
        : `Ready to try. ZLI cannot check the ${agents[0]?.displayName} sign-in here.`
      : showForm
        ? "ZLI saves this setup for your next sandbox."
        : "Install and sign in to one agent to finish.";

  return (
    <Dialog
      label={`Set up ${label}`}
      title={`Set up ${label}`}
      subtitle={awakeSummary(provider)}
      size="lg"
      stacked
      onClose={onClose}
    >
      {awake?.problem ? (
        <p className="setup-warning" role="alert">
          <Icon name="alert" size={13} />
          <span>ZLI could not keep this machine awake: {awake.problem}</span>
        </p>
      ) : null}
      {showForm ? (
        setups ? (
          <SetupForm
            setup={setup}
            machineId={machineId}
            provider={provider}
            setups={setups}
            onSetups={setSetups}
            startWith={repo}
            failed={run?.state === "failed" ? run : undefined}
            note={note}
            onCancel={editing && hasProject ? () => setEditing(false) : undefined}
            onStarted={() => setEditing(false)}
            onClose={onClose}
          />
        ) : (
          <LoadingState label="Reading saved setups" />
        )
      ) : (
        <>
          <div className="dialog-body">
            <section className="setup-section" aria-label="Project">
              <h3 className="setup-heading">Project</h3>
              {running && run ? (
                <SetupProgress run={run} />
              ) : (
                <div className="setup-done">
                  <Icon name="check" size={14} />
                  <span className="setup-done-name">{repo ?? projects[0]?.name}</span>
                  <span className="setup-done-note">{status.websites ? "Websites limited" : "Any website"}</span>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                    Change setup
                  </Button>
                </div>
              )}
              {run?.restartNeeded && !running ? (
                <p className="machine-note">
                  Agents already running keep the old secrets. Stop and start ZLI on this machine when they finish.
                </p>
              ) : null}
            </section>
            {running ? null : <HostAgents label={label} shortFirst />}
          </div>
          <div className="dialog-footer">
            <span className="dialog-footer-note" role="status">
              {note}
            </span>
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
            {running ? null : (
              <Button variant="primary" disabled={!ready} onClick={() => onStartChat(repo)}>
                Start a chat
              </Button>
            )}
          </div>
        </>
      )}
    </Dialog>
  );
}

function SetupProgress({ run }: { run: SandboxSetupRun }) {
  const at = run.steps.indexOf(run.step);
  return (
    <ul className="setup-steps" aria-label={`Setting up ${run.repo}`}>
      {run.steps.map((step, index) => {
        const state = index < at ? "done" : index === at ? "now" : "next";
        return (
          <li key={step} className={`setup-step is-${state}`} aria-current={state === "now" ? "step" : undefined}>
            <span className="setup-step-mark">
              {state === "done" ? (
                <Icon name="check" size={13} />
              ) : state === "now" ? (
                <span className="spinner" aria-hidden="true" />
              ) : null}
            </span>
            {STEPS[step]}
            {step === "project" ? <span className="setup-step-repo">{run.repo}</span> : null}
          </li>
        );
      })}
    </ul>
  );
}

function SetupForm({
  setup,
  machineId,
  provider,
  setups,
  onSetups,
  startWith,
  failed,
  note,
  onCancel,
  onStarted,
  onClose,
}: {
  setup: SetupBridge;
  machineId: string;
  provider: CloudProviderId;
  setups: SandboxSetup[];
  onSetups(setups: SandboxSetup[]): void;
  startWith: string | undefined;
  failed: SandboxSetupRun | undefined;
  note: string;
  onCancel: (() => void) | undefined;
  onStarted(): void;
  onClose(): void;
}) {
  const { bridge } = useRuntime();
  const abilities = sandboxAbilities(provider);
  const first = setups.find((entry) => entry.repo === startWith);
  const [picked, setPicked] = useState(first?.repo ?? NEW_SETUP);
  const [draft, setDraft] = useState<SetupDraft>(() => (first ? draftOf(first) : EMPTY_DRAFT));
  const [more, setMore] = useState(() => hasExtras(draft));
  const [problem, setProblem] = useState<SetupProblem>();
  const [refused, setRefused] = useState<string>();
  const [starting, setStarting] = useState(false);
  const moreId = useId();
  const repoRef = useRef<HTMLInputElement>(null);
  const nextKey = useRef(draft.secrets.length);
  const saved = setups.find((entry) => entry.repo.toLowerCase() === parseGitHubRepo(draft.repo)?.toLowerCase());
  const kept = keptLimit(draft, saved, abilities.websites);
  const [anyWebsite, setAnyWebsite] = useState(false);
  const keptToken = saved?.hasGitHubToken === true && !draft.forgetToken;

  const change = (patch: Partial<SetupDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setProblem(undefined);
  };
  const pick = (repo: string) => {
    setAnyWebsite(false);
    const next = setups.find((entry) => entry.repo === repo);
    const chosen = next ? draftOf(next) : EMPTY_DRAFT;
    nextKey.current = chosen.secrets.length;
    setPicked(repo);
    setDraft(chosen);
    setMore(hasExtras(chosen));
    setProblem(undefined);
    setRefused(undefined);
  };
  const forget = async () => {
    try {
      await setup.remove(picked);
      onSetups(setups.filter((entry) => entry.repo !== picked));
      pick(NEW_SETUP);
    } catch (error) {
      setRefused(messageOf(error));
    }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const read = readDraft(kept ?? draft);
    if ("problem" in read) {
      setProblem(read.problem);
      if (read.problem.field === "repo") repoRef.current?.focus();
      else setMore(true);
      return;
    }
    if (kept && !anyWebsite) {
      setProblem({ field: "websites", message: "Agree to run without the limit, or use a service that has one." });
      return;
    }
    setStarting(true);
    setRefused(undefined);
    try {
      const done = await setup.save(read.save);
      onSetups([...setups.filter((entry) => entry.repo.toLowerCase() !== done.repo.toLowerCase()), done]);
      onStarted();
      // How it goes, and how it ends, arrives with the machine's status.
      await setup.apply(machineId, done.repo, kept ? { anyWebsite: true } : {});
    } catch (error) {
      setRefused(messageOf(error));
    } finally {
      setStarting(false);
    }
  };
  const errorFor = (field: SetupProblem["field"]) =>
    problem?.field === field ? (
      <p className="setup-problem" role="alert">
        {problem.message}
      </p>
    ) : null;

  return (
    <form className="setup-form" noValidate onSubmit={(event) => void submit(event)}>
      <div className="dialog-body">
        {failed && !starting ? (
          <div className="setup-failed" role="alert">
            <strong>{STEPS[failed.step]} did not work</strong>
            <pre>{failed.message ?? "The machine gave no reason."}</pre>
          </div>
        ) : null}
        {setups.length > 0 ? (
          <div className="setup-saved">
            <Field label="Saved setup">
              <Select
                label="Saved setup"
                value={picked}
                options={[
                  { value: NEW_SETUP, label: "New setup" },
                  ...setups.map((entry) => ({ value: entry.repo, label: entry.repo })),
                ]}
                onChange={pick}
                disabled={starting}
              />
            </Field>
            {picked ? (
              <Button variant="ghost" disabled={starting} onClick={() => void forget()}>
                Forget it
              </Button>
            ) : null}
          </div>
        ) : null}
        <div>
          <Field label="GitHub repository">
            <input
              ref={repoRef}
              className="input"
              placeholder="owner/name"
              spellCheck={false}
              autoComplete="off"
              value={draft.repo}
              aria-invalid={problem?.field === "repo" || undefined}
              onChange={(event) => change({ repo: event.target.value })}
            />
          </Field>
          {errorFor("repo")}
        </div>
        <div>
          <Field
            label="GitHub token"
            hint={
              draft.forgetToken && !draft.token
                ? "Setting up removes the sign-in from this machine. Other sandboxes keep theirs until you set them up again, so delete the token on GitHub to end it everywhere."
                : keptToken
                  ? "A token is saved. Leave this empty to keep it."
                  : "Public repositories work without one, but the agent cannot push. Use a fine-grained token, choose Only select repositories, and allow Contents and Pull requests."
            }
          >
            <input
              className="input"
              type="password"
              placeholder={keptToken ? "Saved" : "github_pat_..."}
              autoComplete="off"
              value={draft.token}
              onChange={(event) => change({ token: event.target.value, forgetToken: false })}
            />
          </Field>
          <div className="setup-links">
            <Button
              size="xs"
              variant="ghost"
              icon="externalLink"
              onClick={() => void openExternalLink(bridge, TOKEN_PAGE).then((message) => setRefused(message))}
            >
              Make a token on GitHub
            </Button>
            {keptToken ? (
              <Button size="xs" variant="ghost" onClick={() => change({ token: "", forgetToken: true })}>
                Forget the saved token
              </Button>
            ) : null}
          </div>
        </div>
        <button
          type="button"
          className="setup-more"
          aria-expanded={more}
          aria-controls={moreId}
          onClick={() => setMore(!more)}
        >
          <Icon name="chevronRight" size={13} />
          Packages, commands, secrets, and websites
        </button>
        <div id={moreId} className="setup-extras" hidden={!more}>
          <div>
            <Field label="Packages" hint="System packages, separated by spaces.">
              <input
                className="input setup-mono"
                placeholder="ripgrep postgresql-client"
                spellCheck={false}
                value={draft.packages}
                onChange={(event) => change({ packages: event.target.value })}
              />
            </Field>
            {errorFor("packages")}
          </div>
          <div>
            <Field label="Setup commands" hint="One per line. They run in the project folder, in order.">
              <textarea
                className="textarea setup-mono"
                rows={3}
                placeholder="npm ci"
                spellCheck={false}
                value={draft.commands}
                onChange={(event) => change({ commands: event.target.value })}
              />
            </Field>
            {errorFor("commands")}
          </div>
          <fieldset className="setup-secrets">
            <legend className="field-label">Secrets</legend>
            {draft.secrets.map((row, index) => {
              const edit = (patch: Partial<typeof row>) =>
                change({
                  secrets: draft.secrets.map((other) => (other.key === row.key ? { ...other, ...patch } : other)),
                });
              return (
                <div key={row.key} className="setup-secret">
                  <input
                    className="input setup-mono"
                    aria-label={`Name of secret ${index + 1}`}
                    placeholder="DATABASE_URL"
                    spellCheck={false}
                    autoComplete="off"
                    value={row.name}
                    onChange={(event) => edit({ name: event.target.value, saved: false })}
                  />
                  <input
                    className="input setup-mono"
                    type="password"
                    aria-label={`Value of ${row.name || `secret ${index + 1}`}`}
                    placeholder={row.saved ? "Saved" : "Value"}
                    autoComplete="off"
                    value={row.value}
                    onChange={(event) => edit({ value: event.target.value })}
                  />
                  <IconButton
                    label={`Remove ${row.name || `secret ${index + 1}`}`}
                    icon="x"
                    size="sm"
                    onClick={() => change({ secrets: draft.secrets.filter((other) => other.key !== row.key) })}
                  />
                </div>
              );
            })}
            <Button
              size="sm"
              icon="plus"
              onClick={() => {
                const key = nextKey.current;
                nextKey.current += 1;
                change({ secrets: [...draft.secrets, { key, name: "", value: "", saved: false }] });
              }}
            >
              Add secret
            </Button>
            <span className="field-hint">
              Saved in this computer's keychain and sent to the machine. Agents there can read them.
            </span>
            {errorFor("secrets")}
          </fieldset>
          {kept ? null : (
            <div className="setup-websites">
              <span className="field-label">Websites</span>
              <Segmented
                label="Websites"
                value={draft.limited ? "limited" : "any"}
                options={[
                  { value: "any", label: "Any website" },
                  {
                    value: "limited",
                    label: "Only these",
                    disabled: !abilities.websites,
                    ...(abilities.websites ? {} : { tooltip: "This service cannot limit websites." }),
                  },
                ]}
                onChange={(value) => change({ limited: value === "limited" })}
              />
              {draft.limited ? (
                <>
                  <textarea
                    className="textarea setup-mono"
                    aria-label="Allowed websites"
                    rows={3}
                    placeholder={"docs.example.com\napi.example.com"}
                    spellCheck={false}
                    value={draft.websites}
                    onChange={(event) => change({ websites: event.target.value })}
                  />
                  <details className="setup-always">
                    <summary>GitHub, package downloads, and agent services always stay allowed</summary>
                    <p>{SANDBOX_BASE_WEBSITES.join(", ")}</p>
                  </details>
                  <span className="field-hint">
                    This limits where an agent can go. It does not stop one from sending data to an allowed site.
                  </span>
                </>
              ) : null}
              {abilities.websites ? null : <span className="field-hint">This service cannot limit websites.</span>}
              {abilities.websitesNote ? <span className="field-hint">{abilities.websitesNote}</span> : null}
              {errorFor("websites")}
            </div>
          )}
        </div>
        {kept ? (
          <div className="setup-websites">
            <span className="field-label">Websites</span>
            <p className="setup-warning is-inline">
              <Icon name="alert" size={13} />
              <span>
                The saved setup for this repository limits websites, and this service cannot. Agents on this machine
                could reach any website.
              </span>
            </p>
            <label className="setup-consent">
              <input
                type="checkbox"
                checked={anyWebsite}
                onChange={(event) => {
                  setAnyWebsite(event.target.checked);
                  setProblem(undefined);
                }}
              />
              <span>Run without the limit on this machine. The saved setup keeps it.</span>
            </label>
            {errorFor("websites")}
          </div>
        ) : null}
        {refused ? (
          <p className="setup-problem" role="alert">
            {refused}
          </p>
        ) : null}
      </div>
      <div className="dialog-footer">
        <span className="dialog-footer-note">{note}</span>
        <Button variant="ghost" onClick={onCancel ?? onClose}>
          {onCancel ? "Cancel" : "Close"}
        </Button>
        <Button type="submit" variant="primary" loading={starting}>
          {failed ? "Try again" : "Set up project"}
        </Button>
      </div>
    </form>
  );
}
