import { agentFit } from "@zli-v2/client-runtime";
import {
  type FolderCheck,
  type FolderProgress,
  LOCAL_MACHINE_ID,
  type MachineId,
  type MoveAgentChoice,
  MoveId,
  type ProjectId,
  type ProviderDiscovery,
  type WorktreeId,
} from "@zli-v2/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { formatBytes } from "../../mobile/mobile.js";
import type { MachineBridge } from "../../runtime/bridge.js";
import { makeCommandId } from "../../runtime/commandId.js";
import { Button } from "../../ui/Button.js";
import { FormSection } from "../../ui/Choice.js";
import { Dialog } from "../../ui/Dialog.js";
import { Select } from "../../ui/Field.js";
import { Segmented } from "../../ui/Segmented.js";
import { connectMachine } from "../connectMachine.js";
import { machineStatus } from "../machineStatus.js";
import { AgentSection, settledAgent } from "../move/AgentSection.js";
import { count, firstProject, messageOf, NEW_PROJECT, Problem, ProjectSection, sentence } from "../move/moveParts.js";
import type { MoveApi } from "../move/moves.js";
import { useMachineView, wasCancelled } from "../useMachineView.js";
import "../move/move.css";

/** Sends a new chat's folder to another machine and opens the chat there. Nothing is sent before the button. */
export function RunOnDialog({
  machine,
  move,
  to,
  folder,
  agent: wanted,
  text,
  providers,
  onSent,
  onClose,
}: {
  machine: MachineBridge;
  move: MoveApi;
  to: MachineId;
  /** The folder this chat would work in here, made ready first when it is not yet. */
  folder(): Promise<WorktreeId>;
  /** The agent the new chat is set to here. */
  agent: MoveAgentChoice;
  /** What is typed so far, read when the chat opens there. */
  text(): string;
  providers: readonly ProviderDiscovery[] | undefined;
  onSent(): void;
  onClose(): void;
}) {
  const view = useMachineView(machine);
  const entry = view?.machines.find((candidate) => candidate.machineId === to);
  const label = entry?.label ?? "that machine";
  const connected = entry?.link === "connected";
  const [connecting, setConnecting] = useState(false);
  const [check, setCheck] = useState<FolderCheck>();
  const [failed, setFailed] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [agent, setAgent] = useState<MoveAgentChoice>();
  const [mode, setMode] = useState<"send" | "remote">("send");
  const [project, setProject] = useState<string>();
  const [remoteWorktree, setRemoteWorktree] = useState<WorktreeId>();
  const [sending, setSending] = useState<MoveId>();
  const [opening, setOpening] = useState(false);
  const [progress, setProgress] = useState<FolderProgress>();
  const [error, setError] = useState<string>();

  const entryRef = useRef(entry);
  entryRef.current = entry;
  const known = entry !== undefined;
  const connect = useCallback(async () => {
    const target = entryRef.current;
    if (!target) return;
    setConnecting(true);
    setFailed(undefined);
    try {
      await connectMachine(machine, target);
    } catch (cause) {
      if (!wasCancelled(messageOf(cause))) setFailed(messageOf(cause));
    } finally {
      setConnecting(false);
    }
  }, [machine]);
  useEffect(() => {
    const target = entryRef.current;
    // Picking the machine asked for it, so a sleeping one wakes at once.
    if (known && target && target.link !== "connected" && !machineStatus(target).busy) void connect();
  }, [known, connect]);

  const { provider, accountId } = wanted;
  const wantedRef = useRef(wanted);
  wantedRef.current = wanted;
  const folderRef = useRef(folder);
  folderRef.current = folder;
  const [worktreeId, setWorktreeId] = useState<WorktreeId>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is Check again, which repeats the same check.
  useEffect(() => {
    if (!connected) return;
    let live = true;
    setCheck(undefined);
    setFailed(undefined);
    const ask = async () => {
      const from = await folderRef.current();
      const route = { worktreeId: from, from: LOCAL_MACHINE_ID, to, provider, ...(accountId ? { accountId } : {}) };
      return { from, result: await move.checkFolder(route) };
    };
    ask().then(
      ({ from, result }) => {
        if (!live) return;
        const existing = result.remoteFolders ?? [];
        setWorktreeId(from);
        setAgent(settledAgent({ wanted: plain(wantedRef.current), account: result.source.account, ...result }));
        setProject(firstProject(result.target));
        setRemoteWorktree(existing[0]?.worktreeId);
        setMode(result.problems.length > 0 && existing.length > 0 ? "remote" : "send");
        setCheck(result);
      },
      (cause: unknown) => {
        if (live) setFailed(messageOf(cause));
      },
    );
    return () => {
      live = false;
    };
  }, [move, to, connected, provider, accountId, attempt]);

  useEffect(
    () =>
      sending
        ? move.onFolder((next) => {
            if (next.moveId === sending) setProgress(next);
          })
        : undefined,
    [move, sending],
  );

  const recheck = () => setAttempt((times) => times + 1);
  const remoteFolders = check?.remoteFolders ?? [];
  const chosenRemote = remoteFolders.find((candidate) => candidate.worktreeId === remoteWorktree);
  const agentReady = check !== undefined && agent !== undefined && agentFit(agent, check.providers).kind === "ready";
  const canSend =
    connected &&
    agentReady &&
    (mode === "remote" ? chosenRemote !== undefined : check.problems.length === 0 && project !== undefined);
  const busy = sending !== undefined || opening;
  const send = async () => {
    if (!canSend) return;
    if (mode === "remote") {
      if (!chosenRemote) return;
      setOpening(true);
      setError(undefined);
      try {
        await move.open({
          machineId: to,
          show: { draft: { worktreeId: chosenRemote.worktreeId, text: text(), agent } },
        });
        onSent();
        onClose();
      } catch (cause) {
        if (!wasCancelled(messageOf(cause))) setError(messageOf(cause));
      } finally {
        setOpening(false);
      }
      return;
    }
    if (!worktreeId) return;
    const moveId = MoveId.parse(makeCommandId());
    setSending(moveId);
    setProgress(undefined);
    setError(undefined);
    try {
      const sent = await move.sendFolder({
        moveId,
        worktreeId,
        from: LOCAL_MACHINE_ID,
        to,
        ...(project === NEW_PROJECT ? {} : { projectId: project as ProjectId }),
      });
      if (!sent) return;
      await move.open({ machineId: to, show: { draft: { worktreeId: sent.worktreeId, text: text(), agent } } });
      onSent();
      onClose();
    } catch (cause) {
      if (!wasCancelled(messageOf(cause))) setError(messageOf(cause));
    } finally {
      setSending(undefined);
    }
  };

  const headingRef = useRef<HTMLDivElement>(null);
  const waiting = !failed && !check;
  return (
    <Dialog
      label={`Run on ${label}`}
      title={`Run on ${label}`}
      subtitle={
        mode === "remote"
          ? `Open this chat in a folder already on ${label}, in this window.`
          : "This chat's project goes there, and the chat opens in this window."
      }
      className="move-dialog"
      initialFocusRef={headingRef}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="dialog-body" ref={headingRef} tabIndex={-1}>
        {view && !entry ? <Problem>That machine is no longer added.</Problem> : null}
        {waiting && (!view || entry) ? (
          connected || connecting || !entry || machineStatus(entry).busy ? (
            <p className="move-checking" role="status">
              <span className="spinner" aria-hidden="true" />
              {connected
                ? `Checking the agents, files and space on ${label}`
                : entry?.step
                  ? `${machineStatus(entry).text} on ${label}`
                  : `Connecting to ${label}`}
            </p>
          ) : (
            <Problem>
              <span>{machineStatus(entry).detail ?? `Not connected to ${label}.`}</span>
              <Button size="sm" onClick={() => void connect()}>
                Connect
              </Button>
            </Problem>
          )
        ) : null}
        {failed ? (
          <Problem>
            <span>{failed}</span>
            <Button size="sm" loading={connecting} onClick={connected ? recheck : () => void connect()}>
              Try again
            </Button>
          </Problem>
        ) : null}
        {mode === "send"
          ? check?.problems.map((problem) => (
              <Problem key={problem}>
                <span>{problem}</span>
              </Problem>
            ))
          : null}
        {check && (check.problems.length === 0 || remoteFolders.length > 0) ? (
          <fieldset className="move-fields" disabled={busy}>
            {remoteFolders.length > 0 ? (
              <FormSection label="Folder">
                <Segmented<"send" | "remote">
                  label="Folder"
                  value={mode}
                  options={[
                    { value: "send", label: "Send this folder" },
                    { value: "remote", label: `Use folder on ${label}` },
                  ]}
                  onChange={setMode}
                />
              </FormSection>
            ) : null}
            {mode === "remote" || check.problems.length === 0 ? (
              <AgentSection
                label={label}
                question={{ wanted: plain(wanted), account: check.source.account, ...check }}
                agent={agent}
                known={providers}
                onChange={setAgent}
                onRecheck={recheck}
                onOpenThere={() => {
                  void move.open({ machineId: to, show: { settings: "machines" } });
                  onClose();
                }}
              />
            ) : null}
            {mode === "remote" ? (
              <FormSection label="Project">
                {remoteFolders.length > 1 ? (
                  <Select
                    label="Project"
                    value={remoteWorktree ?? ""}
                    options={remoteFolders.map((folder) => ({
                      value: folder.worktreeId as string,
                      label: `${folder.name} (${folder.branch}), ${folder.path}`,
                    }))}
                    onChange={(value) => setRemoteWorktree(value as WorktreeId)}
                  />
                ) : chosenRemote ? (
                  <p className="form-section-hint">
                    Opens in {chosenRemote.name} ({chosenRemote.branch}) at {chosenRemote.path}.
                  </p>
                ) : null}
                <p className="form-section-hint">
                  Nothing is sent from this computer. What you typed opens in the new chat there.
                </p>
              </FormSection>
            ) : check.problems.length === 0 ? (
              <>
                <ProjectSection
                  label={label}
                  source={check.source.project}
                  target={check.target}
                  value={project}
                  onChange={setProject}
                />
                <FormSection label="What goes">
                  {check.notice ? <p className="form-section-hint">{check.notice}</p> : null}
                  <p className="form-section-hint">
                    Branch {check.source.branch} with{" "}
                    {check.source.changedFiles === 0
                      ? "no changed files"
                      : count(check.source.changedFiles, "changed file")}
                    , and what you typed. Committed and new files go as they are, so check them for secrets.
                  </p>
                  <p className="form-section-hint">
                    {sentence(
                      [
                        ...(check.source.leftOut.length > 0
                          ? [`${count(check.source.leftOut.length, "file")} too big to send`]
                          : []),
                        "sign-ins, keys, files Git ignores and attachments of this message",
                      ].join(", "),
                    )}{" "}
                    stay here. Your folder here does not change.
                  </p>
                </FormSection>
              </>
            ) : null}
          </fieldset>
        ) : null}
        {sending ? <Sending progress={progress} label={label} /> : null}
        {error ? (
          <Problem>
            <span>{error}</span>
          </Problem>
        ) : null}
      </div>
      <div className="dialog-footer">
        <Button
          variant="ghost"
          disabled={opening}
          onClick={() => (sending ? void move.cancelFolder(sending) : onClose())}
        >
          {sending ? "Cancel sending" : "Cancel"}
        </Button>
        <Button variant="primary" loading={busy} disabled={!canSend} onClick={() => void send()}>
          <span>Continue on {label}</span>
        </Button>
      </div>
    </Dialog>
  );
}

/** The login saved here has another id there, or none, so only the match may name one. */
const plain = ({ accountId: _accountId, ...agent }: MoveAgentChoice): MoveAgentChoice => agent;

function Sending({ progress, label }: { progress: FolderProgress | undefined; label: string }) {
  const total = progress?.totalBytes;
  return (
    <div className="move-sending" role="status">
      {progress?.step === "sending" && total ? (
        <>
          <span>
            Sending to {label}, {formatBytes(progress.sentBytes ?? 0)} of {formatBytes(total)}
          </span>
          <progress
            className="move-progress is-wide"
            aria-label={`Sent to ${label}`}
            max={total}
            value={progress.sentBytes ?? 0}
          />
        </>
      ) : (
        <span>{progress?.step === "preparing" ? `Making the worktree on ${label}` : "Packing the project"}</span>
      )}
    </div>
  );
}
