import { agentFit, readyAgents } from "@zli-v2/client-runtime";
import type {
  MachineId,
  MachineSummary,
  MoveAgentChoice,
  MoveCheck,
  ProjectId,
  ProviderDiscovery,
} from "@zli-v2/contracts";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";

import { providerDisplayName } from "../../agent/providers.js";
import { permissionText } from "../../chat/permissions.js";
import { formatBytes } from "../../mobile/mobile.js";
import type { MachineBridge } from "../../runtime/bridge.js";
import { requestSettings } from "../../settings/openSettings.js";
import { Badge } from "../../ui/Badge.js";
import { Button } from "../../ui/Button.js";
import { FormSection } from "../../ui/Choice.js";
import { Dialog } from "../../ui/Dialog.js";
import { Select } from "../../ui/Field.js";
import { Icon } from "../../ui/Icon.js";
import { ProviderMark } from "../../ui/ProviderMark.js";
import { useMachineView } from "../MachineSwitcher.js";
import { machineStatus } from "../machineStatus.js";
import type { MoveApi, MoveRequest } from "./moves.js";
import "./move.css";

const DEFAULT_MODEL = "";
const NEW_PROJECT = "new";
const CONNECT_AFTER_MS = 400;
type Checked = { to: MachineId; result?: MoveCheck; error?: string };

/** Picks the machine and the agent a chat goes on with. Nothing is sent before Move chat is pressed. */
export function MoveDialog({
  machine,
  move,
  request,
  providers,
  onClose,
}: {
  machine: MachineBridge;
  move: MoveApi;
  request: MoveRequest;
  /** Names agents the destination does not have. */
  providers: readonly ProviderDiscovery[] | undefined;
  onClose(): void;
}) {
  const view = useMachineView(machine);
  const targets = (view?.machines ?? []).filter(
    (entry) => entry.machineId !== request.from && (!request.to || entry.machineId === request.to),
  );
  const usable = targets.filter((entry) => entry.link === "connected" && !sharesOnlyProjects(entry));
  const [picked, setPicked] = useState<MachineId | undefined>(request.to);
  const to = picked ?? (usable.length === 1 ? usable[0]?.machineId : undefined);
  const target = targets.find((entry) => entry.machineId === to);
  const ready = usable.some((entry) => entry.machineId === to);
  // A machine that is asleep or not connected is woken by picking it.
  const away = target !== undefined && !ready && !sharesOnlyProjects(target) && machineStatus(target).busy !== true;

  const [checked, setChecked] = useState<Checked>();
  const [attempt, setAttempt] = useState(0);
  const [agent, setAgent] = useState<MoveAgentChoice>();
  const [project, setProject] = useState<string>();
  const [files, setFiles] = useState<readonly string[]>([]);
  const [memory, setMemory] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { threadId, from } = request;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is Check again, which repeats the same check.
  useEffect(() => {
    if (!to || !ready) return;
    let live = true;
    setChecked(undefined);
    setError(undefined);
    move.check({ threadId, from, to }).then(
      (result) => {
        if (!live) return;
        const wanted = result.source.agent;
        // Another agent is only ever the person's choice, so nothing is picked when this one cannot run there.
        setAgent(agentFit(wanted, result.providers).kind === "ready" ? wanted : undefined);
        setProject(
          result.target.projects.length > 1 ? undefined : (result.target.projects[0]?.projectId ?? NEW_PROJECT),
        );
        setFiles([]);
        setChecked({ to, result });
      },
      (cause: unknown) => {
        if (live) setChecked({ to, error: messageOf(cause) });
      },
    );
    return () => {
      live = false;
    };
  }, [move, threadId, from, to, ready, attempt]);
  const check = checked?.to === to ? checked : undefined;
  const result = check?.result;

  const act = useCallback((action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    void action()
      .catch((cause: unknown) => setError(messageOf(cause)))
      .finally(() => setBusy(false));
  }, []);
  // Connecting can take a while, so it leaves the dialog free to close.
  const connect = useCallback(
    (entry: MachineSummary) => {
      const { cloud } = entry;
      setPicked(entry.machineId);
      setError(undefined);
      const asleep = cloud && machine.cloud && (cloud.state === "paused" || cloud.state === "stopped");
      const connecting = asleep
        ? machine.cloud?.resume({ provider: cloud.provider, remoteId: cloud.remoteId, label: entry.label })
        : machine.connect(entry.machineId);
      void connecting?.catch((cause: unknown) => setError(messageOf(cause)));
    },
    [machine],
  );
  const awayId = away ? to : undefined;
  const connectPicked = useRef<() => void>(() => undefined);
  connectPicked.current = () => {
    if (target) connect(target);
  };
  useEffect(() => {
    if (!awayId) return;
    // Arrow keys pass over machines on the way to another one; only the one they stop on is connected.
    const timer = setTimeout(() => connectPicked.current(), CONNECT_AFTER_MS);
    return () => clearTimeout(timer);
  }, [awayId]);

  const canMove =
    result !== undefined &&
    result.problems.length === 0 &&
    agent !== undefined &&
    agentFit(agent, result.providers).kind === "ready" &&
    project !== undefined;
  const submit = () => {
    if (!canMove || !to || !agent) return;
    act(async () => {
      const started = await move.start({
        threadId,
        from,
        to,
        files: [...files],
        agent,
        memory: memory && carriesMemory(result, agent),
        ...(project === NEW_PROJECT ? {} : { projectId: project as ProjectId }),
        ...(request.returnsTo ? { returnsTo: request.returnsTo } : {}),
      });
      if (started) onClose();
    });
  };

  const headingRef = useRef<HTMLDivElement>(null);
  return (
    <Dialog
      label="Move chat"
      title={request.returnsTo ? "Bring chat back" : "Move chat"}
      subtitle={request.title}
      className="move-dialog"
      initialFocusRef={headingRef}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="dialog-body" ref={headingRef} tabIndex={-1}>
        <FormSection label="To">
          {view && targets.length === 0 ? (
            <p className="form-section-hint">
              This is the only machine ZLI knows. Add a server, a sandbox, or another computer that runs ZLI, then move
              the chat there.
            </p>
          ) : (
            <div className="move-machines" role="radiogroup" aria-label="Move to">
              {targets.map((entry) => (
                <MachineOption
                  key={entry.machineId}
                  entry={entry}
                  checked={entry.machineId === to}
                  busy={busy}
                  onPick={() => setPicked(entry.machineId)}
                  onConnect={() => connect(entry)}
                />
              ))}
            </div>
          )}
          {view && targets.length === 0 ? (
            <Button
              icon="plus"
              onClick={() => {
                onClose();
                requestSettings("machines");
              }}
            >
              Add a machine
            </Button>
          ) : null}
        </FormSection>

        {target && ready && !check ? (
          <p className="move-checking" role="status">
            <span className="spinner" aria-hidden="true" />
            Checking the agents, files and space on {nameOfMachine(target)}
          </p>
        ) : null}
        {check?.error ? (
          <Problem>
            <span>{check.error}</span>
            <Button size="sm" onClick={() => setAttempt((count) => count + 1)}>
              Check again
            </Button>
          </Problem>
        ) : null}
        {result?.problems.map((problem) => (
          <Problem key={problem}>
            <span>{problem}</span>
          </Problem>
        ))}
        {result && target && result.problems.length === 0 ? (
          <>
            <AgentSection
              label={nameOfMachine(target)}
              result={result}
              agent={agent}
              providers={providers}
              memory={memory}
              onMemory={setMemory}
              onChange={setAgent}
              onRecheck={() => setAttempt((count) => count + 1)}
              onOpenThere={
                target.machineId === machine.current().machineId
                  ? () => {
                      onClose();
                      requestSettings("machines");
                    }
                  : () => act(() => move.open({ machineId: target.machineId, show: { settings: "machines" } }))
              }
            />
            <ProjectSection
              returning={request.returnsTo !== undefined}
              label={nameOfMachine(target)}
              result={result}
              value={project}
              onChange={setProject}
            />
            <Contents result={result} files={files} onChange={setFiles} />
          </>
        ) : null}
        {error ? (
          <Problem>
            <span>{error}</span>
          </Problem>
        ) : null}
      </div>
      <div className="dialog-footer">
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="primary" loading={busy} disabled={!canMove} onClick={submit}>
          {request.returnsTo ? "Bring back" : "Move chat"}
        </Button>
      </div>
    </Dialog>
  );
}

function MachineOption({
  entry,
  checked,
  busy,
  onPick,
  onConnect,
}: {
  entry: MachineSummary;
  checked: boolean;
  busy: boolean;
  onPick(): void;
  onConnect(): void;
}) {
  const id = useId();
  const status = machineStatus(entry);
  const partial = sharesOnlyProjects(entry);
  const asleep = entry.cloud?.state === "paused" || entry.cloud?.state === "stopped";
  const detail = partial
    ? "Shares only some projects with you. Moving a chat needs full access."
    : checked
      ? status.detail
      : undefined;
  return (
    <div className={`move-machine${checked ? " is-checked" : ""}`}>
      <input id={id} type="radio" name="move-machine" checked={checked} disabled={partial} onChange={onPick} />
      <label className="move-machine-copy" htmlFor={id}>
        <span className="move-machine-name">{sentence(nameOfMachine(entry))}</span>
        {detail ? <span className="move-machine-detail">{detail}</span> : null}
      </label>
      <Badge tone={status.tone} dot spinner={status.busy === true}>
        {status.text}
      </Badge>
      {entry.link !== "connected" && !partial && !status.busy ? (
        <Button size="sm" disabled={busy} onClick={onConnect}>
          {asleep ? "Resume" : "Connect"}
        </Button>
      ) : null}
    </div>
  );
}

/** The chat's agent on the other machine: ready, or what is wrong and the ways out of it. */
function AgentSection({
  label,
  result,
  agent,
  providers,
  memory,
  onMemory,
  onChange,
  onRecheck,
  onOpenThere,
}: {
  label: string;
  result: MoveCheck;
  agent: MoveAgentChoice | undefined;
  providers: readonly ProviderDiscovery[] | undefined;
  memory: boolean;
  onMemory(memory: boolean): void;
  onChange(agent: MoveAgentChoice): void;
  onRecheck(): void;
  onOpenThere(): void;
}) {
  const wanted = result.source.agent;
  const nameOf = (provider: string) => {
    const there = providerDisplayName(provider, result.providers);
    return there === provider ? providerDisplayName(provider, providers) : there;
  };
  const wantedName = nameOf(wanted.provider);
  const wantedFit = agentFit(wanted, result.providers);
  const fit = agent ? agentFit(agent, result.providers) : undefined;
  const ready = readyAgents(result.providers);
  const chosen = ready.find((entry) => entry.provider === agent?.provider);
  const models = chosen?.models ?? [];
  const pickAgent = (provider: string) => {
    const entry = ready.find((candidate) => candidate.provider === provider);
    if (!entry) return;
    onChange(
      entry.provider === wanted.provider && wantedFit.kind === "ready"
        ? wanted
        : { provider: entry.provider, permissionMode: wanted.permissionMode },
    );
  };
  const pickModel = (model: string) => {
    if (!agent) return;
    const { model: _model, ...rest } = agent;
    onChange(model === DEFAULT_MODEL ? rest : { ...rest, model });
  };
  const needsPerson = wantedFit.kind === "missing" || wantedFit.kind === "signed-out";
  return (
    <FormSection label={`Agent on ${label}`}>
      {wantedFit.kind !== "ready" ? (
        <Problem>
          <span>
            {wantedFit.kind === "missing"
              ? `${wantedName} is not installed on ${label}.`
              : wantedFit.kind === "signed-out"
                ? `${wantedName} is not signed in on ${label}.`
                : wantedFit.kind === "no-plan"
                  ? `${wantedName} could not run there last time: ${wantedFit.message}`
                  : `${wantedName} on ${label} does not offer ${wantedFit.model}. Pick another model.`}
          </span>
          {needsPerson ? (
            <span className="move-problem-actions">
              <Button size="sm" onClick={onOpenThere}>
                {wantedFit.kind === "missing" ? `Install on ${label}` : `Sign in on ${label}`}
              </Button>
              <Button size="sm" variant="ghost" onClick={onRecheck}>
                Check again
              </Button>
            </span>
          ) : null}
        </Problem>
      ) : null}
      {ready.length === 0 ? (
        <p className="form-section-hint">No agent on {label} is ready. Install one or sign in there first.</p>
      ) : (
        <div className="move-agent">
          <Select
            label="Agent"
            value={agent?.provider ?? ""}
            options={[
              ...(agent ? [] : [{ value: "", label: "Pick an agent", disabled: true }]),
              ...ready.map((entry) => ({
                value: entry.provider as string,
                label: entry.displayName,
                icon: <ProviderMark provider={entry.provider} size={14} iconUrl={entry.iconUrl} />,
              })),
            ]}
            onChange={pickAgent}
          />
          {agent && models.length > 0 ? (
            <Select
              label="Model"
              value={agent.model ?? DEFAULT_MODEL}
              options={[
                { value: DEFAULT_MODEL, label: "Its own default model" },
                ...models.map((model) => ({ value: model.id, label: model.label })),
              ]}
              onChange={pickModel}
            />
          ) : null}
        </div>
      )}
      {agent && fit?.kind === "ready" ? (
        <p className="form-section-hint">
          {carriesMemory(result, agent) && memory
            ? `${nameOf(agent.provider)} goes on from where it stopped.`
            : `${nameOf(agent.provider)} starts a new session and reads this chat.`}{" "}
          Its permission stays {permissionText(agent.provider, agent.permissionMode).label}.
          {fit.effortDropped ? ` It has no ${fit.effortDropped} reasoning there, so it uses its default.` : ""}
          {fit.loginUnknown ? " ZLI could not check its sign-in." : ""}
        </p>
      ) : null}
      {agent && fit?.kind === "ready" && carriesMemory(result, agent) ? (
        <label className="move-memory">
          <input type="checkbox" checked={memory} onChange={(event) => onMemory(event.target.checked)} />
          <span>
            Send its memory of this chat
            <span className="move-memory-detail">Everything it read and ran here, secrets it saw included.</span>
          </span>
        </label>
      ) : null}
    </FormSection>
  );
}

/** Only the same agent can go on from the record it kept here. */
const carriesMemory = (result: MoveCheck, agent: MoveAgentChoice) =>
  result.source.memory && result.source.agent.provider === agent.provider;

function ProjectSection({
  label,
  returning,
  result,
  value,
  onChange,
}: {
  label: string;
  returning: boolean;
  result: MoveCheck;
  value: string | undefined;
  onChange(value: string): void;
}) {
  const { projects } = result.target;
  if (projects.length > 1)
    return (
      <FormSection label="Project" hint={`${sentence(label)} has this project more than once.`}>
        <Select
          label="Project"
          value={value ?? ""}
          options={[
            ...(value ? [] : [{ value: "", label: "Pick a folder", disabled: true }]),
            ...projects.map((project) => ({
              value: project.projectId as string,
              label: project.path,
            })),
          ]}
          onChange={onChange}
        />
      </FormSection>
    );
  return (
    <FormSection label="Project">
      <p className="form-section-hint">
        {returning
          ? "Goes back to the folder it left when nothing changed there. Otherwise it gets a new worktree and both versions stay."
          : projects[0]
            ? `Joins ${projects[0].name} in ${projects[0].path}. Its files there stay as they are: the chat gets its own worktree.`
            : `${sentence(label)} does not have ${result.source.project.name} yet. ZLI makes it in ~/zli-projects.`}
      </p>
    </FormSection>
  );
}

/** What goes along, what stays, and the ignored files the person may add one by one. */
function Contents({
  result,
  files,
  onChange,
}: {
  result: MoveCheck;
  files: readonly string[];
  onChange(files: string[]): void;
}) {
  const { source } = result;
  const stays = [
    ...(source.leftOut.length > 0 ? [`${count(source.leftOut.length, "file")} too big to send`] : []),
    "sign-ins and keys",
  ];
  return (
    <FormSection label="What goes">
      <p className="form-section-hint">
        Branch {source.branch},{" "}
        {source.changedFiles === 0 ? "no changed files" : count(source.changedFiles, "changed file")} and{" "}
        {count(source.messages, "message")}
        {source.attachments > 0 ? ` with ${count(source.attachments, "attachment")}` : ""}. Committed and new files go
        as they are, so check them for secrets. {sentence(stays.join(", "))} stay behind.
      </p>
      {source.queued > 0 ? (
        <p className="form-section-hint">
          {count(source.queued, "queued message")} {source.queued === 1 ? "goes" : "go"} too. The agent starts on{" "}
          {source.queued === 1 ? "it" : "them"} as soon as it arrives.
        </p>
      ) : null}
      {source.ignored.length > 0 ? (
        <details className="move-ignored">
          <summary>
            Files Git ignores stay behind too
            {files.length > 0 ? `, except ${files.length}` : ""}
          </summary>
          <ul>
            {source.ignored.map((file) => (
              <li key={file.path}>
                <label>
                  <input
                    type="checkbox"
                    checked={files.includes(file.path)}
                    onChange={(event) =>
                      onChange(
                        event.target.checked ? [...files, file.path] : files.filter((path) => path !== file.path),
                      )
                    }
                  />
                  <span className="move-ignored-path">{file.path}</span>
                  <span className="move-ignored-size">{formatBytes(file.bytes)}</span>
                </label>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </FormSection>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <div className="move-problem" role="alert">
      <Icon name="alert" size={14} />
      <div className="move-problem-copy">{children}</div>
    </div>
  );
}

const nameOfMachine = (entry: MachineSummary) => (entry.kind === "local" ? "this computer" : entry.label);
const sharesOnlyProjects = (entry: MachineSummary) => entry.peer !== undefined && entry.peer.grant.mode !== "full";
const count = (value: number, noun: string) => `${value.toLocaleString()} ${noun}${value === 1 ? "" : "s"}`;
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
