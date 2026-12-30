import type { PermissionMode, ThreadActivityProjection, ThreadMessageProjection } from "@zli-v2/contracts";
import { type FormEvent, Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { FileLinks } from "../files/FileIndex.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { buildTimeline, type TimelineItem } from "../sessions/sessions.js";
import { Button } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { StopButton } from "../ui/StopButton.js";
import { stepState } from "../ui/WorkingMatrix.js";
import { AssistantMessage, UserMessage, WorkingStatus } from "./ChatMessages.js";
import { ChatWork, TurnFold } from "./ChatRows.js";
import { forgetDelivery } from "./delivery.js";
import { readDraft, useDraftText, writeDraft } from "./drafts.js";
import { liveStepLabel } from "./liveStatus.js";
import { PasteGuard } from "./PastedSecrets.js";
import { isActive, type SubAgentItem } from "./SubAgents.js";
import {
  type SentToSubAgent,
  type SubAgentSend,
  subAgentDraftKey,
  undelivered,
  withSentMessages,
} from "./subAgentMessages.js";
import { useSubAgentTranscript } from "./subAgentTranscript.js";
import { groupTurns, workedFor } from "./turns.js";
import { useDockHeight } from "./useDockHeight.js";

/** The main chat as this page needs to know it: a message to the sub-agent goes through it. */
export type NativeTaskHost = {
  busy: boolean;
  /** The main chat waits for the person's answer, so nothing it was asked to pass on moves. */
  waiting: boolean;
};

const PASS_ON_GRACE_MS = 5_000;

/**
 * The page of a sub-agent the agent CLI started by itself: its conversation, drawn like any chat, and a message
 * box when its main agent can pass messages on. Without a transcript it shows the task and the report.
 */
export function NativeTaskView({
  item,
  host,
  projectId,
  sent,
  requests,
  links,
  connected,
  onOpenDiff,
  onSend,
  onOpenMain,
  onStop,
  access,
  onRecover,
}: {
  item: SubAgentItem;
  host: NativeTaskHost;
  /** What the person wrote to this sub-agent, as the main chat keeps it. */
  sent: readonly SentToSubAgent[];
  /** Where a key pasted into the message box can be saved. */
  projectId?: string | undefined;
  /** What this sub-agent asks the person, answered here as in the main chat. */
  requests?: ReactNode;
  links: FileLinks | undefined;
  connected: boolean;
  onOpenDiff(path?: string): void;
  /** Asks the main agent to pass a message on. Sending the same words again after no answer never sends them twice. */
  onSend?: ((text: string, agentId: string) => Promise<SubAgentSend>) | undefined;
  onOpenMain(): void;
  /** Ends this sub-agent alone. */
  onStop?: (() => Promise<unknown>) | undefined;
  /** What the main agent may do, which is the most an agent that continues the task may do. */
  access: PermissionMode;
  /** Starts a ZLI agent on the same task. Resolves with what went wrong, if anything. */
  onRecover?: ((permissionMode: PermissionMode) => Promise<string | undefined>) | undefined;
}) {
  const { dispatch } = useRuntime();
  const active = isActive(item.status);
  // Claude does not wake a sub-agent that was stopped, so a message to it would go nowhere.
  const over = item.status === "stopped" && item.provider === "claude-code";
  const [justSent, setJustSent] = useState<SentToSubAgent>();
  const transcript = useSubAgentTranscript(dispatch, {
    threadId: item.ownerId ?? "",
    activityId: item.id,
    live: active || host.busy,
  });

  const { waiting, passed } = useMemo(
    () =>
      // Without the conversation there is no telling what reached the sub-agent.
      !transcript
        ? { waiting: [], passed: [] }
        : transcript.messagesHidden
          ? { waiting: sent.filter((message) => message.queued), passed: [] }
          : undelivered(sent, transcript.messages, { hostIdle: !host.busy, cut: transcript.cut }),
    [transcript, sent, host.busy],
  );
  const notes = useMemo(() => new Map(passed.map(({ message, note }) => [message.id, note])), [passed]);
  const messages = useMemo(
    (): readonly ThreadMessageProjection[] =>
      !transcript
        ? withoutTranscript(item)
        : transcript.messagesHidden
          ? withSentMessages([...withoutTranscript(item).slice(0, 1), ...transcript.messages], sent)
          : passed.length > 0
            ? withSentMessages(
                transcript.messages,
                passed.map(({ message }) => message),
              )
            : transcript.messages,
    [transcript, item, sent, passed],
  );
  const activities = useMemo((): readonly ThreadActivityProjection[] => {
    const steps = transcript?.activities ?? [];
    // A sub-agent that ended in the middle of a step never reports that step's end.
    return active ? steps : steps.map((step) => (step.status === "running" ? { ...step, status: "failed" } : step));
  }, [transcript, active]);
  const previous = useRef<readonly TimelineItem[]>([]);
  const timeline = useMemo(() => buildTimeline(messages, activities, previous.current), [messages, activities]);
  previous.current = timeline;
  const turns = useMemo(() => groupTurns(timeline, !active), [timeline, active]);
  const times = useMemo(() => turnTimes(messages, activities), [messages, activities]);
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(() => new Set());
  const toggleFold = useCallback(
    (key: string) =>
      setOpenFolds((current) => {
        const next = new Set(current);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [],
  );

  // The chat records a sent message a moment later.
  if (justSent && sent.some((message) => message.id === justSent.id)) setJustSent(undefined);
  const onTheWay = transcript && justSent ? [...waiting, justSent] : waiting;
  const hostTookIt = onTheWay.length > 0 && onTheWay.every((message) => !message.queued);
  // A working sub-agent reads a message only between steps, and a finished one takes a moment to wake up.
  const overdue = onTheWay.length > 0 && hostTookIt && !host.busy && !active;
  const [missed, setMissed] = useState(false);
  useEffect(() => {
    if (!overdue) return;
    const timer = setTimeout(() => setMissed(true), PASS_ON_GRACE_MS);
    return () => {
      clearTimeout(timer);
      setMissed(false);
    };
  }, [overdue]);

  const viewRef = useRef<HTMLElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  useDockHeight(viewRef, dockRef, logRef);
  const stickToBottom = useRef(true);
  const [away, setAway] = useState(false);
  useEffect(() => {
    const log = logRef.current;
    if (log && stickToBottom.current) log.scrollTop = log.scrollHeight;
  });

  const step = active ? activities.findLast((activity) => activity.status === "running") : undefined;
  const newest = [...messages, ...activities].reduce(
    (latest, entry) => {
      const at = "messageId" in entry ? entry.createdAt : (entry.completedAt ?? entry.startedAt);
      return at && (!latest || Date.parse(at) > Date.parse(latest)) ? at : latest;
    },
    undefined as string | undefined,
  );
  const lastPrompt = messages.findLast((message) => message.role === "user")?.createdAt;
  // It had given its last answer, so it works again only since the message that woke it.
  const last = timeline.at(-1);
  const answered = last?.kind === "message" && last.message.role === "assistant";
  const wokenAt = answered && onTheWay[0] ? new Date(onTheWay[0].at).toISOString() : undefined;
  const agentId = transcript?.agentId;
  const reason = transcript && item.status === "failed" ? failureReason(item.report) : undefined;
  // An API error ends the conversation in its own words, and Claude's report quotes it.
  const reasonShown = last?.kind === "message" && reason?.includes(last.message.text.trim());

  const renderItem = (index: number) => {
    const entry = timeline[index];
    if (!entry) return null;
    if (entry.kind === "work")
      return <ChatWork key={`work-${entry.key}`} item={entry} showChangedFiles onOpenDiff={onOpenDiff} links={links} />;
    const { message } = entry;
    const key = entry.key ?? message.messageId;
    if (message.role === "user") {
      const note = notes.get(message.messageId);
      return (
        <Fragment key={key}>
          <UserMessage message={message} links={links} />
          {note ? <p className="native-task-sending">{note}</p> : null}
        </Fragment>
      );
    }
    if (message.role === "system")
      return (
        <p key={key} className="chat-system">
          {message.text}
        </p>
      );
    return (
      <AssistantMessage
        key={key}
        message={message}
        links={links}
        reply={active && index >= turns.latestStart ? undefined : turns.replies.get(index)}
      />
    );
  };
  // A closed fold keeps the props it was last drawn with, so they must not hold on to that draw's whole chat.
  const latestRenderItem = useRef(renderItem);
  latestRenderItem.current = renderItem;
  const renderFolded = useCallback((index: number) => latestRenderItem.current(index), []);

  return (
    <section className="native-task" aria-label={item.name} ref={viewRef}>
      <div className="chat-stage">
        <div
          className="chat-log"
          role="log"
          aria-label={`${item.name} conversation`}
          ref={logRef}
          onScroll={(event) => {
            const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
            stickToBottom.current = scrollHeight - scrollTop - clientHeight < 48;
            setAway(!stickToBottom.current);
          }}
        >
          <div className="chat-column">
            {transcript?.cut ? <p className="chat-system">Earlier steps of this long run are not shown.</p> : null}
            {turns.rows.map((row) =>
              row.kind === "item" ? (
                <Fragment key={`row-${row.index}`}>{renderItem(row.index)}</Fragment>
              ) : (
                <TurnFold
                  key={row.key}
                  foldKey={row.key}
                  activities={row.activities}
                  time={times.get(row.activities[0]?.turnId ?? "")}
                  open={openFolds.has(row.key)}
                  onToggle={toggleFold}
                  indexes={row.indexes}
                  renderItem={renderFolded}
                />
              ),
            )}
            {onTheWay.map((message) => (
              <UserMessage
                key={message.id}
                message={{
                  messageId: message.id,
                  threadId: messages[0]?.threadId ?? (item.ownerId as ThreadMessageProjection["threadId"]),
                  role: "user",
                  text: message.text,
                }}
                links={links}
              />
            ))}
            {onTheWay.length > 0 ? (
              <p className="native-task-sending" role="status">
                {over
                  ? "It was stopped before it got this"
                  : missed
                    ? "The main agent has not passed this on. Its chat says why."
                    : hostTookIt && !host.busy && active
                      ? "The sub-agent should get it after its current step"
                      : "On its way through the main chat"}
              </p>
            ) : null}
            {active ? (
              <WorkingStatus
                label={
                  item.status === "waiting"
                    ? "Waiting for your answer"
                    : step
                      ? liveStepLabel(step)
                      : transcript || item.detail === "Working"
                        ? "Thinking"
                        : item.detail
                }
                live={!step}
                state={step ? stepState(step.kind) : undefined}
                since={wokenAt ?? lastPrompt ?? new Date(item.startedAt).toISOString()}
                lastOutputAt={wokenAt ?? newest}
                connected={connected}
              />
            ) : item.status === "failed" || item.status === "stopped" ? (
              <EndedNote item={item} reason={reasonShown ? undefined : reason} access={access} onRecover={onRecover} />
            ) : null}
          </div>
        </div>
      </div>
      <div className="chat-dock" ref={dockRef}>
        <div className="chat-column">
          {away ? (
            <button
              type="button"
              className="chat-jump"
              aria-label="Jump to latest"
              data-tooltip="Jump to latest"
              onClick={() => {
                stickToBottom.current = true;
                logRef.current?.scrollTo({ top: logRef.current.scrollHeight, behavior: "smooth" });
              }}
            >
              <Icon name="chevronDown" size={15} />
            </button>
          ) : null}
          {requests ? (
            requests
          ) : host.waiting ? (
            <div className="chat-note is-limit" role="status">
              <span className="chat-note-text">The main chat is waiting for your answer.</span>
              <button type="button" onClick={onOpenMain}>
                Answer in the main chat
              </button>
            </div>
          ) : null}
          {onSend && agentId && !over ? (
            <TaskComposer
              name={item.name}
              draftKey={subAgentDraftKey(item.id)}
              projectId={projectId}
              sent={sent}
              stop={onStop ? <StopTask name={item.name} onStop={onStop} /> : null}
              onSend={async (text) => {
                const at = Date.now();
                stickToBottom.current = true;
                const outcome = await onSend(text, agentId);
                if (outcome.state === "sent") setJustSent({ id: outcome.id, text, at, queued: true });
                return outcome;
              }}
            />
          ) : onStop ? (
            <div className="native-task-stop">
              <StopTask name={item.name} onStop={onStop} />
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function StopTask({ name, onStop }: { name: string; onStop(): Promise<unknown> }) {
  const [stopping, setStopping] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      {failed ? (
        <span className="native-task-stop-failed" role="alert">
          It could not be stopped. Try again.
        </span>
      ) : null}
      <StopButton
        label={`Stop ${name}`}
        tooltip="Stop this sub-agent"
        size="md"
        stopping={stopping}
        onClick={async () => {
          setStopping(true);
          setFailed(false);
          const stopped = await onStop().catch(() => false);
          setStopping(false);
          setFailed(!stopped);
        }}
      />
    </>
  );
}

function TaskComposer({
  name,
  draftKey,
  sent,
  stop,
  onSend,
  projectId,
}: {
  name: string;
  draftKey: string;
  sent: readonly SentToSubAgent[];
  stop: ReactNode;
  onSend(text: string): Promise<SubAgentSend>;
  projectId: string | undefined;
}) {
  const [draft, setDraft] = useState(() => readDraft(draftKey));
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  /** A send nobody answered: the main chat may have it, and says so once it lists it. */
  const [unsure, setUnsure] = useState<{ id: string; stored: string }>();
  const change = (text: string) => {
    setDraft(text);
    writeDraft(draftKey, text);
    // Words the person deleted are given up, so writing them again later is a new message.
    if (!text.trim()) forgetDelivery(draftKey);
  };
  const landed = (stored: string) => {
    // The page may have been closed and opened during the send, with other words in the box by now.
    if (readDraft(draftKey) === stored) writeDraft(draftKey, "");
  };
  // A send can end after the page was closed and opened again, which empties the box here.
  const saved = useDraftText(draftKey);
  useEffect(() => {
    if (!saved) setDraft("");
  }, [saved]);
  const arrived = unsure !== undefined && sent.some((message) => message.id === unsure.id);
  useEffect(() => {
    if (!arrived || !unsure) return;
    forgetDelivery(draftKey);
    if (readDraft(draftKey) === unsure.stored) writeDraft(draftKey, "");
    setUnsure(undefined);
  }, [arrived, unsure, draftKey]);
  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    const stored = readDraft(draftKey);
    setSending(true);
    setFailed(false);
    setUnsure(undefined);
    const outcome = await onSend(text).catch(() => undefined);
    setSending(false);
    if (outcome?.state === "sent") landed(stored);
    else if (outcome?.state === "unknown") setUnsure({ id: outcome.id, stored });
    else setFailed(true);
  };
  return (
    <div className="composer-shell">
      <div className="composer-well">
        <form className="composer" onSubmit={(event) => void submit(event)}>
          <PasteGuard projectId={projectId} value={draft} onChange={change}>
            <textarea
              rows={2}
              value={draft}
              readOnly={sending}
              aria-label={`Message ${name}`}
              placeholder={`Message ${name}`}
              onChange={(event) => change(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
                event.preventDefault();
                void submit();
              }}
            />
          </PasteGuard>
          <div className="composer-footer">
            <span className="native-task-route">The main agent passes your message on</span>
            <span className="composer-spacer" />
            {stop}
            <button
              className="send-button"
              type="submit"
              aria-label={`Send to ${name}`}
              data-tooltip="Send"
              data-shortcut="Enter"
              aria-keyshortcuts="Enter"
              disabled={!draft.trim() || sending}
            >
              <Icon name="arrowUp" size={15} />
            </button>
          </div>
          {failed || unsure ? (
            <p className="composer-error" role="alert">
              <Icon name="alert" size={12} />
              {failed
                ? "The message was not sent. Try again."
                : "ZLI could not confirm that the message was sent. Sending it again will not send it twice."}
            </p>
          ) : null}
        </form>
      </div>
    </div>
  );
}

/** Why it failed, without Claude's `Agent "<name>" failed:` in front, which the page says already. */
const failureReason = (report: string | undefined) =>
  report?.replace(/^Agent ".*?" failed:\s*/su, "").trim() || undefined;

function EndedNote({
  item,
  reason,
  access,
  onRecover,
}: {
  item: SubAgentItem;
  reason: string | undefined;
  access: PermissionMode;
  onRecover?: ((permissionMode: PermissionMode) => Promise<string | undefined>) | undefined;
}) {
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const start = async (permissionMode: PermissionMode) => {
    setPending(true);
    const failure = await onRecover?.(permissionMode);
    if (!failure) return;
    setError(failure);
    setPending(false);
  };
  return (
    <div className="native-task-ended">
      <p className="chat-system" role="status">
        {item.status === "stopped" ? `${item.name} was stopped.` : `${item.name} failed.`}
      </p>
      {reason ? <p>{reason}</p> : null}
      {onRecover && !confirm ? (
        <Button size="sm" onClick={() => setConfirm(true)}>
          Continue as ZLI agent
        </Button>
      ) : null}
      {onRecover && confirm ? (
        <>
          <p>
            A new {item.agent} chat ({item.accountLabel ?? (item.accountId ? "same saved account" : "default account")})
            takes over in this worktree, with the task and what is known of the work so far.{" "}
            {access === "read-only"
              ? "The main chat is read only, so it can only review."
              : "It can finish the job with the main chat's permissions, or only review it."}
          </p>
          <div className="native-task-actions">
            {access !== "read-only" ? (
              <Button variant="primary" size="sm" disabled={pending} onClick={() => void start(access)}>
                Finish the job
              </Button>
            ) : null}
            <Button size="sm" disabled={pending} onClick={() => void start("read-only")}>
              Review only
            </Button>
            <Button variant="ghost" size="sm" disabled={pending} onClick={() => setConfirm(false)}>
              Cancel
            </Button>
          </div>
          {error ? <p role="alert">{error}</p> : null}
        </>
      ) : null}
    </div>
  );
}

/** What the main chat alone knows about a sub-agent: the task it gave and the report it got. */
function withoutTranscript(item: SubAgentItem): ThreadMessageProjection[] {
  const threadId = item.ownerId as ThreadMessageProjection["threadId"];
  const report = item.report === "Stopped" ? undefined : item.report;
  return [
    { messageId: `${item.id}:task`, threadId, role: "user", text: item.prompt || item.name },
    ...(report ? [{ messageId: `${item.id}:report`, threadId, role: "assistant" as const, text: report }] : []),
  ];
}

/** "Worked for 1m 05s" by turn, from the first to the last thing that happened in it. */
function turnTimes(
  messages: readonly ThreadMessageProjection[],
  activities: readonly ThreadActivityProjection[],
): Map<string, string> {
  const spans = new Map<string, { startedAt: string; completedAt: string }>();
  const add = (turnId: string | undefined, at: string | undefined) => {
    if (!turnId || !at) return;
    const span = spans.get(turnId);
    if (!span) spans.set(turnId, { startedAt: at, completedAt: at });
    else if (Date.parse(at) < Date.parse(span.startedAt)) span.startedAt = at;
    else if (Date.parse(at) > Date.parse(span.completedAt)) span.completedAt = at;
  };
  for (const message of messages) add(message.turnId, message.createdAt);
  for (const activity of activities) {
    add(activity.turnId, activity.startedAt);
    add(activity.turnId, activity.completedAt);
  }
  const threadId = messages[0]?.threadId;
  const times = new Map<string, string>();
  if (!threadId) return times;
  for (const [turnId, span] of spans) {
    const label = workedFor({ threadId, turnId, ...span });
    if (label) times.set(turnId, label);
  }
  return times;
}
