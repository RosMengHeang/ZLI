import { agentFit } from "@zli-v2/client-runtime";
import type {
  MachineId,
  MachineSummary,
  MoveAgentChoice,
  MoveCheck,
  ProjectId,
  ProviderDiscovery,
} from "@zli-v2/contracts";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { formatBytes } from "../../mobile/mobile.js";
import type { MachineBridge } from "../../runtime/bridge.js";
import { requestSettings } from "../../settings/openSettings.js";
import { Button } from "../../ui/Button.js";
import { FormSection } from "../../ui/Choice.js";
import { Dialog } from "../../ui/Dialog.js";
import { StateText } from "../../ui/StateText.js";
import { connectMachine, sharesOnlyProjects } from "../connectMachine.js";
import { isAsleep, machineStatus } from "../machineStatus.js";
import { useMachineView } from "../useMachineView.js";
import { AgentSection, settledAgent } from "./AgentSection.js";
import {
  count,
  firstProject,
  leftOutText,
  messageOf,
  NEW_PROJECT,
  nameOfMachine,
  Problem,
  ProjectSection,
  sentence,
  TrackedSecrets,
} from "./moveParts.js";
import type { MoveApi, MoveRequest } from "./moves.js";
import "./move.css";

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
        // Another agent or account is only ever the person's choice, so then nothing is picked for them.
        setAgent(settledAgent(questionOf(result)));
        setProject(firstProject(result.target));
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
      setPicked(entry.machineId);
      setError(undefined);
      void connectMachine(machine, entry).catch((cause: unknown) => setError(messageOf(cause)));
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
              question={questionOf(result)}
              agent={agent}
              known={providers}
              memory={result.source.memory ? memory : undefined}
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
              source={result.source.project}
              target={result.target}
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
      <StateText tone={status.tone} busy={status.busy === true}>
        {status.text}
      </StateText>
      {entry.link !== "connected" && !partial && !status.busy ? (
        <Button size="sm" disabled={busy} onClick={onConnect}>
          {isAsleep(entry) ? "Resume" : "Connect"}
        </Button>
      ) : null}
    </div>
  );
}

const questionOf = ({ source, target, providers }: MoveCheck) => ({
  wanted: source.agent,
  account: source.account,
  target,
  providers,
});

/** Only the same agent can go on from the record it kept here. */
const carriesMemory = (result: MoveCheck, agent: MoveAgentChoice) =>
  result.source.memory && result.source.agent.provider === agent.provider;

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
  const stays = [...leftOutText(source.leftOut.filter((path) => !files.includes(path))), "sign-ins and keys"];
  return (
    <FormSection label="What goes">
      {result.notice ? <p className="form-section-hint">{result.notice}</p> : null}
      <p className="form-section-hint">
        Branch {source.branch},{" "}
        {source.changedFiles === 0 ? "no changed files" : count(source.changedFiles, "changed file")} and{" "}
        {count(source.messages, "message")}
        {source.attachments > 0 ? ` with ${count(source.attachments, "attachment")}` : ""}. Committed and new files go
        as they are, so check them for secrets. {sentence(stays.join(", "))} stay behind.
      </p>
      <TrackedSecrets paths={source.envFiles} />
      {source.queued > 0 ? (
        <p className="form-section-hint">
          {count(source.queued, "queued message")} {source.queued === 1 ? "goes" : "go"} too. The agent starts on{" "}
          {source.queued === 1 ? "it" : "them"} as soon as it arrives.
        </p>
      ) : null}
      {source.ignored.length > 0 ? (
        <details className="move-ignored">
          <summary>
            Files Git ignores and .env files stay behind too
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
