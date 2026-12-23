import { useEffect, useMemo, useRef, useState } from "react";

import { Markdown } from "../chat/Markdown.js";
import { makeCommandId } from "../runtime/commandId.js";
import { useProjection, useRuntime, useThreadSteps } from "../runtime/RuntimeProvider.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Field } from "../ui/Field.js";
import { Segmented } from "../ui/Segmented.js";
import type { RunGroup, RunVerdict } from "./bestOf.js";
import { fileMatrix, partsToBring } from "./compareRuns.js";
import { RunRow } from "./RunBoard.js";
import { FileMatrix, RunDiffs } from "./RunFiles.js";
import { plural } from "./RunNumbers.js";
import { RunPreviews } from "./RunPreviews.js";
import { RunTrackLegend, useNow } from "./RunTrack.js";
import { runLeads, runSpan, sharedAxis } from "./raceTrack.js";
import { checkTerminalCommand, readTerminal, useCheckStates } from "./runChecks.js";
import {
  detectRunCommand,
  namesPort,
  type PreviewState,
  portTaken,
  previewState,
  previewTerminalCommand,
  type RunCommandKind,
  savedRunCommand,
  saveRunCommand,
} from "./runPreview.js";
import { type RunView, runViews } from "./runView.js";
import type { AgentSession } from "./sessions.js";
import { type AskReviewer, useRunReview } from "./useRunReview.js";
import "./compare.css";

/** Files from other runs to copy into the kept run before the others are deleted. */
export type KeepParts = { from: AgentSession; paths: string[] }[];

type View = "code" | "answers" | "previews";

const viewLabel: Record<View, string> = { code: "Files changed", answers: "Answers", previews: "Previews" };

/** Asking for a command: to run it in these runs right away, or only to change the saved one. */
type CommandRequest = { kind: RunCommandKind; initial: string; runs?: readonly RunView[] };

/**
 * The runs of one best-of group: a row of numbers each, then the code or the answers side by side. It opens while
 * runs still work, and follows them live. One run can be kept as it is, or with files brought in from the others.
 */
export function CompareRunsDialog({
  group,
  sessions,
  onViewDiff,
  onOpenChat,
  onStop,
  onKeep,
  onKeepParts,
  onOpenPreview,
  onAskReviewer,
  onReviewerDone,
  onVerdict,
  onClose,
}: {
  group: RunGroup;
  sessions: readonly AgentSession[];
  onViewDiff(session: AgentSession): void;
  onOpenChat(session: AgentSession): void;
  onStop(session: AgentSession): void;
  onKeep(session: AgentSession): void;
  onKeepParts(session: AgentSession, parts: KeepParts): void;
  onOpenPreview(session: AgentSession, url: string): void;
  /** Starts a read-only agent on a question. Absent when the chat the runs came from is gone. */
  onAskReviewer?: AskReviewer | undefined;
  /** The reviewer's chat is no longer needed. */
  onReviewerDone(threadId: string): void;
  onVerdict(verdict: RunVerdict): void;
  onClose(): void;
}) {
  // The shell projection skips chat-only updates; activities and usage here must be current.
  const projection = useProjection();
  const { bridge, dispatch } = useRuntime();
  useThreadSteps(
    sessions.flatMap((session) =>
      session.thread && group.sessionIds.includes(session.sessionId) ? [session.thread.threadId] : [],
    ),
  );
  const closeRef = useRef<HTMLButtonElement>(null);
  const runs = useMemo(() => (projection ? runViews(projection, group, sessions) : []), [projection, group, sessions]);
  const rows = useMemo(() => fileMatrix(runs.map((run) => run.files)), [runs]);
  const leads = useMemo(() => runLeads(runs), [runs]);
  const [chosenView, setView] = useState<View>();
  const [chosenPath, setPath] = useState<string>();
  const [parts, setParts] = useState<{ keptIndex: number; picks: Map<string, number> }>();
  const [hideAgents, setHideAgents] = useState(false);
  const [outputOf, setOutputOf] = useState<number>();
  const [previewTerminals, setPreviewTerminals] = useState<ReadonlyMap<number, string>>(new Map());
  const [previewErrors, setPreviewErrors] = useState<ReadonlyMap<number, string>>(new Map());
  const [checkError, setCheckError] = useState<string>();
  const [askCommand, setAskCommand] = useState<CommandRequest>();
  const [chosenCommands, setCommands] = useState<Partial<Record<RunCommandKind, string>>>({});

  const working = runs.some((run) => run.state === "running");
  const now = useNow(working);
  const spans = runs.map((run) => (projection ? runSpan(projection, run.threadId, run.state, now) : undefined));
  const axis = sharedAxis(spans);
  const checks = useCheckStates(
    projection,
    runs.map((run) => run.worktree?.worktreeId),
    dispatch,
  );

  const projectId = runs.find((run) => run.worktree)?.worktree?.projectId;
  const commandFor = (kind: RunCommandKind) =>
    chosenCommands[kind] ?? (projectId ? savedRunCommand(kind, projectId) : undefined);
  const saveCommand = (kind: RunCommandKind, text: string) => {
    if (projectId) saveRunCommand(kind, projectId, text);
    setCommands((current) => ({ ...current, [kind]: text }));
  };

  // A command starts once at a time in a run: a second click during the lookup or the start is ignored, so two
  // installs never race in one worktree.
  const starting = useRef(new Set<string>());
  /** Preview terminals ZLI gave no port, by id. */
  const onUsualPort = useRef(new Set<string>());
  const [startingKeys, setStartingKeys] = useState<ReadonlySet<string>>(new Set());
  const markStarting = (key: string, on: boolean) => {
    if (on) starting.current.add(key);
    else starting.current.delete(key);
    setStartingKeys(new Set(starting.current));
  };

  /** The command to run, or nothing when the person has to name it first; asking then carries on with `targets`. */
  const resolveCommand = async (kind: RunCommandKind, targets: readonly RunView[], chosen?: string) => {
    const from = targets[0]?.worktree?.worktreeId;
    const text = chosen ?? commandFor(kind) ?? (from ? await detectRunCommand(kind, dispatch, from) : undefined);
    if (text) saveCommand(kind, text);
    else setAskCommand({ kind, initial: "", runs: targets });
    return text;
  };

  const createTerminal = async (command: ReturnType<typeof previewTerminalCommand>): Promise<string> => {
    const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
    if (!response) throw new Error("The runtime is not connected.");
    if (!response.accepted) throw new Error(response.error.message);
    return command.terminalId;
  };

  const previews = runs.map(
    (run): PreviewState =>
      projection
        ? previewState(
            projection.devServers,
            projection.terminals,
            run.worktree?.worktreeId,
            previewTerminals.get(run.index),
          )
        : { kind: "idle" },
  );

  /**
   * A port for each preview about to start, where two apps could want the same one. The only app running keeps the
   * project's usual port, since a project may have more than one server reading PORT.
   */
  const previewPorts = async (count: number, text: string, freePort: boolean): Promise<(number | undefined)[]> => {
    const taken =
      freePort ||
      (projection?.devServers ?? []).length > 0 ||
      previews.some((preview) => preview.kind === "starting") ||
      namesPort(text);
    const needed = taken ? count : count - 1;
    const ports = needed > 0 ? ((await bridge?.previews?.freePorts(needed)) ?? []) : [];
    return taken ? ports : [undefined, ...ports];
  };

  const startPreviews = async (targets: readonly RunView[], chosen?: string, freePort = false) => {
    const key = (run: RunView) => `preview ${run.index}`;
    const ready = targets.filter((run) => run.worktree?.status === "ready" && !starting.current.has(key(run)));
    if (ready.length === 0) return;
    for (const run of ready) {
      markStarting(key(run), true);
      setPreviewErrors((current) => without(current, run.index));
    }
    const fail = (run: RunView, cause: unknown) => {
      const message = cause instanceof Error ? cause.message : "The preview could not start.";
      setPreviewErrors((current) => new Map(current).set(run.index, message));
    };
    try {
      const text = await resolveCommand("preview", ready, chosen);
      if (!text) return;
      const ports = await previewPorts(ready.length, text, freePort);
      if (namesPort(text) && ports.some((port) => port === undefined)) {
        throw new Error("ZLI could not find a free port for {port} in the preview command.");
      }
      await Promise.all(
        ready.map(async (run, position) => {
          if (!run.worktree) return;
          try {
            const title = `Preview, run ${run.index}`;
            const terminalId = await createTerminal(previewTerminalCommand(text, run.worktree, title, ports[position]));
            if (ports[position] === undefined) onUsualPort.current.add(terminalId);
            setPreviewTerminals((current) => new Map(current).set(run.index, terminalId));
          } catch (cause) {
            fail(run, cause);
          }
        }),
      );
    } catch (cause) {
      for (const run of ready) fail(run, cause);
    } finally {
      for (const run of ready) markStarting(key(run), false);
    }
  };

  // Something outside ZLI can hold the project's usual port, so a preview that stops over it moves to a free one.
  const moveIfPortTaken = useRef((_index: number, _terminalId: string) => {});
  moveIfPortTaken.current = (index, terminalId) => {
    const run = runs.find((entry) => entry.index === index);
    if (!run || !bridge?.previews || !onUsualPort.current.delete(terminalId)) return;
    void readTerminal(dispatch, terminalId).then(
      (output) => {
        if (portTaken(output)) void startPreviews([run], undefined, true);
      },
      () => undefined,
    );
  };
  const stopped = runs.flatMap((run, position) => {
    const terminalId = previewTerminals.get(run.index);
    return terminalId && previews[position]?.kind === "failed" ? [`${run.index} ${terminalId}`] : [];
  });
  const stoppedKey = stopped.join(",");
  useEffect(() => {
    for (const entry of stoppedKey.split(",").filter(Boolean)) {
      const [index, terminalId = ""] = entry.split(" ");
      moveIfPortTaken.current(Number(index), terminalId);
    }
  }, [stoppedKey]);

  const checkOf = (run: RunView) => checks.get(run.worktree?.worktreeId ?? "") ?? { kind: "idle" as const };
  const checkable = runs.filter(
    (run) => run.state !== "running" && run.worktree?.status === "ready" && checkOf(run).kind !== "running",
  );
  const startChecks = async (targets: readonly RunView[], chosen?: string) => {
    if (targets.length === 0 || starting.current.has("check")) return;
    markStarting("check", true);
    setCheckError(undefined);
    setOutputOf(undefined);
    try {
      const text = await resolveCommand("check", targets, chosen);
      if (!text) return;
      await Promise.all(
        targets.map((run) => run.worktree && createTerminal(checkTerminalCommand(text, run.worktree, run.index))),
      );
    } catch (cause) {
      setCheckError(cause instanceof Error ? cause.message : "The check could not start.");
    } finally {
      markStarting("check", false);
    }
  };

  const review = useRunReview({
    projection,
    dispatch,
    prompt: group.prompt,
    runs,
    checks,
    onAsk: onAskReviewer,
    onDone: onReviewerDone,
    onVerdict,
  });

  const keptRun = parts ? runs[parts.keptIndex - 1] : undefined;
  const bring = parts ? partsToBring(parts.picks, parts.keptIndex) : [];
  const bringCount = bring.reduce((sum, entry) => sum + entry.paths.length, 0);
  const pick = (path: string, runIndex: number) =>
    setParts((current) => current && { ...current, picks: new Map(current.picks).set(path, runIndex) });

  const view: View = parts ? "code" : (chosenView ?? (rows.length > 0 ? "code" : "answers"));
  // A file several runs changed is where they can be compared, so the first one opens.
  const path =
    chosenPath && rows.some((row) => row.path === chosenPath)
      ? chosenPath
      : (rows.find((row) => row.touchedBy > 1) ?? rows[0])?.path;
  const reviewable = rows.length > 0 || runs.some((run) => run.reply);
  const saved = (["check", "preview"] as const).flatMap((kind) => {
    const text = commandFor(kind);
    return text ? [{ kind, text }] : [];
  });

  return (
    <Dialog
      label="Compare runs"
      className="runs-compare-dialog"
      size="lg"
      title={`Compare ${group.sessionIds.length} runs`}
      subtitle={group.prompt.trim().split(/\r?\n/u)[0]}
      initialFocusRef={closeRef}
      onClose={onClose}
    >
      <div className={`dialog-body runs-compare-body${view === "previews" ? " is-previews" : ""}`}>
        <section className="runs-compare-section" aria-label="Results" hidden={view === "previews"}>
          <div className="runs-compare-bar">
            <RunTrackLegend />
            <Button size="sm" variant="ghost" aria-pressed={hideAgents} onClick={() => setHideAgents(!hideAgents)}>
              {hideAgents ? "Show agents" : "Hide agents"}
            </Button>
            <Button
              size="sm"
              icon="check"
              loading={startingKeys.has("check")}
              disabled={checkable.length === 0 || parts !== undefined}
              tooltip="Run one command, such as your tests, in every finished run"
              onClick={() => void startChecks(checkable)}
            >
              Run the same check
            </Button>
            {review.state.kind === "asking" ? (
              <Button size="sm" icon="x" onClick={review.cancel}>
                Stop the reviewer
              </Button>
            ) : (
              <Button
                size="sm"
                icon="eye"
                disabled={!onAskReviewer || working || !reviewable || parts !== undefined}
                tooltip={
                  onAskReviewer
                    ? "A separate agent reads every run without knowing who made it, and says which to keep"
                    : "The chat these runs came from is gone"
                }
                onClick={review.ask}
              >
                Ask a blind reviewer
              </Button>
            )}
          </div>
          <ol className="runs-board" aria-label="Runs">
            {runs.map((run, position) => (
              <RunRow
                key={run.sessionId}
                run={run}
                span={spans[position]}
                axis={axis}
                activities={projection?.activities}
                leads={leads}
                check={checkOf(run)}
                outputShown={outputOf === run.index}
                preview={previews[position] ?? { kind: "idle" }}
                previewError={previewErrors.get(run.index)}
                previewStarting={startingKeys.has(`preview ${run.index}`)}
                partsMode={parts !== undefined}
                picked={group.verdict?.pickedSessionId === run.sessionId}
                hideAgent={hideAgents}
                onToggleOutput={() => setOutputOf(outputOf === run.index ? undefined : run.index)}
                onPreview={() => void startPreviews([run])}
                onOpenPreview={(url) => run.session && onOpenPreview(run.session, url)}
                onViewDiff={() => run.session && onViewDiff(run.session)}
                onOpenChat={() => run.session && onOpenChat(run.session)}
                onStop={() => run.session && onStop(run.session)}
                onKeep={() => run.session && onKeep(run.session)}
                onKeepParts={() => setParts({ keptIndex: run.index, picks: new Map() })}
              />
            ))}
          </ol>
          {checkError ? (
            <p className="runs-compare-error" role="alert">
              {checkError}
            </p>
          ) : null}
        </section>

        {view === "previews" ? null : review.state.kind === "asking" ? (
          <p className="runs-compare-hint" role="status">
            The reviewer is reading the runs. Closing this window stops it.
          </p>
        ) : review.state.kind === "error" ? (
          <p className="runs-compare-error" role="alert">
            {review.state.message}
          </p>
        ) : group.verdict ? (
          <section className="runs-verdict" aria-label="What the reviewer said">
            <h3 className="runs-compare-heading">What the reviewer said</h3>
            <Markdown text={group.verdict.text} />
          </section>
        ) : null}

        <section className="runs-compare-section" aria-label={viewLabel[view]}>
          <div className="runs-compare-view">
            {parts ? null : (
              <Segmented<View>
                label="Compare"
                value={view}
                options={[
                  { value: "code", label: "Code" },
                  { value: "answers", label: "Answers" },
                  { value: "previews", label: "Previews" },
                ]}
                onChange={setView}
              />
            )}
            {parts && keptRun ? (
              <p className="runs-compare-hint">
                Keeping run {keptRun.index}. For each file, pick the run whose version to keep.
              </p>
            ) : null}
          </div>
          {view === "previews" ? (
            <RunPreviews
              bridge={bridge?.previews}
              runs={runs}
              previews={previews}
              terminals={previewTerminals}
              dispatch={dispatch}
              errors={previewErrors}
              starting={new Set(runs.flatMap((run) => (startingKeys.has(`preview ${run.index}`) ? [run.index] : [])))}
              hideAgents={hideAgents}
              onStart={(targets) => void startPreviews(targets)}
              onOpen={(run, url) => run.session && onOpenPreview(run.session, url)}
              onKeep={(run) => run.session && onKeep(run.session)}
            />
          ) : view === "answers" ? (
            <ol className="runs-answers" aria-label="Answers">
              {runs.map((run) => (
                <li key={run.sessionId} aria-label={`Run ${run.index}'s answer`}>
                  <h4 className="runs-diff-title">Run {run.index}</h4>
                  {run.reply ? (
                    <Markdown text={run.reply} />
                  ) : (
                    <p className="runs-compare-empty">{run.state === "running" ? "No reply yet." : "No reply."}</p>
                  )}
                </li>
              ))}
            </ol>
          ) : rows.length === 0 ? (
            <p className="runs-compare-empty">No run has changed any files yet.</p>
          ) : (
            <>
              <FileMatrix
                runs={runs}
                rows={rows}
                selected={path}
                parts={parts}
                hideAgents={hideAgents}
                onSelect={setPath}
                onPick={pick}
              />
              {path ? <RunDiffs key={path} runs={runs} path={path} hideAgents={hideAgents} /> : null}
            </>
          )}
        </section>
      </div>
      <div className="dialog-footer runs-compare-footer">
        {parts && keptRun ? (
          <>
            <span className="runs-compare-note">
              {bringCount === 0
                ? `Run ${keptRun.index} stays as it is.`
                : `${plural(bringCount, "file")} from other runs go into run ${keptRun.index}.`}{" "}
              The other runs are deleted after you confirm.
            </span>
            <Button onClick={() => setParts(undefined)}>Cancel</Button>
            <Button
              variant="primary"
              icon="check"
              disabled={!keptRun.session}
              onClick={() => {
                const kept = keptRun.session;
                if (!kept) return;
                onKeepParts(
                  kept,
                  bring.flatMap(({ runIndex, paths }) => {
                    const from = runs[runIndex - 1]?.session;
                    return from ? [{ from, paths }] : [];
                  }),
                );
              }}
            >
              Keep run {keptRun.index}
            </Button>
          </>
        ) : (
          <>
            <span className="runs-compare-note">
              {saved.length === 0
                ? "Keeping one deletes the other runs, with their worktrees and branches."
                : saved.map(({ kind, text }) => (
                    <span key={kind}>
                      {kind === "check" ? "Check" : "Preview"} runs <code>{text}</code>.{" "}
                      <button
                        type="button"
                        className="runs-compare-link"
                        aria-label={`Change the ${kind} command`}
                        onClick={() => setAskCommand({ kind, initial: text })}
                      >
                        Change
                      </button>
                    </span>
                  ))}
            </span>
            <Button ref={closeRef} onClick={onClose}>
              Close
            </Button>
          </>
        )}
      </div>
      {askCommand ? (
        <RunCommandDialog
          kind={askCommand.kind}
          initial={askCommand.initial}
          starts={askCommand.runs !== undefined}
          onCancel={() => setAskCommand(undefined)}
          onSubmit={(text) => {
            const { kind, runs: targets } = askCommand;
            setAskCommand(undefined);
            if (!targets) saveCommand(kind, text);
            else if (kind === "check") void startChecks(targets, text);
            else void startPreviews(targets, text);
          }}
        />
      ) : null}
    </Dialog>
  );
}

function without<T>(map: ReadonlyMap<number, T>, key: number): ReadonlyMap<number, T> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

const commandCopy: Record<
  RunCommandKind,
  { label: string; title: string; subtitle: string; hint: string; placeholder: string; start: string }
> = {
  preview: {
    label: "Preview command",
    title: "How does this project start?",
    subtitle: "ZLI runs this in each run's worktree and opens the address it prints. It is saved for this project.",
    hint: "Start with the install step, since a new worktree has no packages yet. If your runs clash on one port, write {port} where the port goes.",
    placeholder: "npm install && npm run dev",
    start: "Start preview",
  },
  check: {
    label: "Check command",
    title: "How do you check this project?",
    subtitle: "ZLI runs this in every run's worktree and shows which ones pass. It is saved for this project.",
    hint: "Start with the install step, since a new worktree has no packages yet.",
    placeholder: "npm install && npm test",
    start: "Run check",
  },
};

function RunCommandDialog({
  kind,
  initial,
  starts,
  onCancel,
  onSubmit,
}: {
  kind: RunCommandKind;
  initial: string;
  /** Submitting also runs the command, instead of only saving it. */
  starts: boolean;
  onCancel(): void;
  onSubmit(command: string): void;
}) {
  const copy = commandCopy[kind];
  const [value, setValue] = useState(initial);
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog
      label={copy.label}
      size="sm"
      title={copy.title}
      subtitle={copy.subtitle}
      initialFocusRef={inputRef}
      stacked
      onClose={onCancel}
    >
      <form
        className="dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (value.trim()) onSubmit(value.trim());
        }}
      >
        <div className="dialog-body">
          <Field label="Command" hint={copy.hint}>
            <input
              ref={inputRef}
              className="input"
              value={value}
              placeholder={copy.placeholder}
              spellCheck={false}
              onChange={(event) => setValue(event.target.value)}
            />
          </Field>
        </div>
        <div className="dialog-footer">
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={!value.trim()}>
            {starts ? copy.start : "Save"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
