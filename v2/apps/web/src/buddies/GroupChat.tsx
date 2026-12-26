import {
  conversationRequests,
  helpersWaiting,
  jobGroup,
  messageGroups,
  runningMessage,
  waitingMessages,
} from "@zli-v2/client-runtime";
import {
  type BuddyGroup,
  type BuddyMessage,
  type BuddyProjection,
  buddyQueueId,
  type GoalProjection,
  groupMembers,
  groupTargets,
  isTeam,
  needsYou,
  type RuntimeProjection,
  type TaskProjection,
  type TeamState,
} from "@zli-v2/contracts";
import { type CSSProperties, type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { fileName, splitAttachedFiles, withAttachedFiles } from "../chat/attachedFiles.js";
import { Markdown } from "../chat/Markdown.js";
import { insertAtCaret, usePastedSecrets } from "../chat/PastedSecrets.js";
import { useDockHeight } from "../chat/useDockHeight.js";
import { getBridge } from "../runtime/bridge.js";
import { makeCommandId } from "../runtime/commandId.js";
import { BuddyAvatar } from "../teammates/BuddyAvatar.js";
import { lookOf } from "../teammates/pixelBuddies.js";
import { IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { buddyStatus, statusMood } from "./BuddiesPane.js";
import { BuddyRequests } from "./BuddyRequests.js";
import { LiveReply } from "./LiveReply.js";
import { type MentionOption, useMentionPicker } from "./MentionPicker.js";
import { teamPageId, teamStatus } from "./TeamView.js";
import type { Run } from "./useRun.js";
import "./buddyChat.css";

type Work = GoalProjection & { team: TeamState };

export type GroupChatLine =
  | { kind: "you"; key: string; text: string; at: string; to: BuddyProjection[] }
  | {
      kind: "buddy";
      key: string;
      text: string;
      at: string;
      buddy: BuddyProjection | undefined;
      /** The teammate it was sent to. */
      to?: string | undefined;
      unanswered: boolean;
    }
  | { kind: "job"; key: string; at: string; task: TaskProjection }
  | { kind: "work"; key: string; at: string; work: Work };

/** Work started in the group, newest first. */
export function groupWork(projection: RuntimeProjection, groupId: string): Work[] {
  return (projection.goals ?? [])
    .filter((goal): goal is Work => isTeam(goal) && goal.groupId === groupId)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/** The jobs a group shows itself: its own ones, and any of its teams' that waits on the person. */
function groupJobs(projection: RuntimeProjection, groupId: string): TaskProjection[] {
  const asking = new Set(needsYou(projection).map((task) => task.taskId));
  return (projection.tasks ?? []).filter(
    (task) => (!task.origin.goalId || asking.has(task.taskId)) && jobGroup(projection, task) === groupId,
  );
}

/**
 * A group's chat as one thread. Each buddy keeps its own copy of the person's message, so the copies show as one
 * line, followed by each buddy's answer under its own name. Work started there shows where it began.
 */
export function groupChatLines(projection: RuntimeProjection, groupId: string): GroupChatLine[] {
  const byId = new Map((projection.buddies ?? []).map((buddy) => [buddy.buddyId, buddy]));
  const lines: GroupChatLine[] = [];
  const asked = new Map<string, Extract<GroupChatLine, { kind: "you" }>>();
  for (const message of projection.buddyMessages ?? []) {
    if (!message.team) continue;
    const buddy = byId.get(message.buddyId);
    if (message.role === "you") {
      if (message.group !== groupId) continue;
      const line = asked.get(message.team);
      if (line) {
        if (buddy) line.to.push(buddy);
        continue;
      }
      const next = {
        kind: "you" as const,
        key: message.team,
        text: message.text,
        at: message.at,
        to: buddy ? [buddy] : [],
      };
      asked.set(message.team, next);
      lines.push(next);
    } else if (asked.has(message.team)) {
      lines.push({
        kind: "buddy",
        key: message.messageId,
        text: message.text,
        at: message.at,
        // A teammate's answer brought back here is that teammate's.
        buddy: message.from ? byId.get(message.from) : buddy,
        ...(message.to ? { to: byId.get(message.to)?.name ?? "a teammate" } : {}),
        unanswered: message.unanswered === true,
      });
    }
  }
  const work = groupWork(projection, groupId).map(
    (entry): GroupChatLine => ({ kind: "work", key: `work:${entry.goalId}`, at: entry.createdAt, work: entry }),
  );
  const jobs = groupJobs(projection, groupId).map(
    (task): GroupChatLine => ({ kind: "job", key: `job:${task.taskId}`, at: task.createdAt, task }),
  );
  // Messages keep the order they came in; each piece of work goes after the last line that came before it.
  const merged = [...lines];
  for (const line of [...work, ...jobs].sort((left, right) => left.at.localeCompare(right.at))) {
    const after = merged.findLastIndex((entry) => entry.at <= line.at);
    merged.splice(after + 1, 0, line);
  }
  return merged;
}

/** A buddy's messages from this group that it still has to answer, the request to sum an @all message up included. */
function waitingHere(projection: RuntimeProjection, buddy: BuddyProjection, groupId: string): BuddyMessage[] {
  const groupOf = messageGroups(projection);
  return waitingMessages(projection, buddy).filter((message) => groupOf(message) === groupId);
}

/** Members still working on a message sent in the group. */
export function groupChatWaiting(projection: RuntimeProjection, group: BuddyGroup): BuddyProjection[] {
  return groupMembers(projection, group).filter((buddy) => waitingHere(projection, buddy, group.groupId).length > 0);
}

export function GroupChat({
  projection,
  group,
  run,
  onSelect,
  renderJob,
}: {
  projection: RuntimeProjection;
  group: BuddyGroup;
  run: Run;
  /** The card of a job started here: how it goes, its question, its result. */
  renderJob(task: TaskProjection): ReactNode;
  /** Opens a page of the Buddies view: a piece of work started here. */
  onSelect(pageId: string): void;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  // Set before the first await, so a second Enter or click in the same moment cannot send the draft again.
  const sendingNow = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Files go as their paths at the end of the message, as in a buddy's chat; each buddy it reaches opens them.
  const [files, setFiles] = useState<string[]>([]);
  const picker = useRef<HTMLInputElement>(null);
  const attach = (list: FileList | null) => {
    const bridge = getBridge();
    const paths = [...(list ?? [])].flatMap((file) => {
      const path = bridge?.pathForFile?.(file);
      return path ? [path] : [];
    });
    setFiles((current) => [...current, ...paths.filter((path) => !current.includes(path))]);
  };
  const members = groupMembers(projection, group);
  const lead = members.find((buddy) => buddy.buddyId === group.leadId) ?? members[0];
  const options: MentionOption[] = [
    ...members.map((buddy) => ({
      name: buddy.name,
      buddy: buddy.color,
      provider: "",
      detail: buddy.buddyId === lead?.buddyId ? "Lead" : (buddy.title ?? "Buddy"),
    })),
    // Asking everyone needs at least two to ask.
    ...(members.length > 1 && lead
      ? [{ name: "all", buddy: lead.color, provider: "", detail: "Every member answers, then the lead sums up" }]
      : []),
  ];
  const pastedSecrets = usePastedSecrets({
    projectId: undefined,
    box: textareaRef,
    onText: (pasted) => setDraft((current) => insertAtCaret(textareaRef.current, current, pasted)),
  });
  const mention = useMentionPicker({ draft, setDraft, textareaRef, options });
  const lines = groupChatLines(projection, group.groupId);
  const waiting = groupChatWaiting(projection, group);
  // Whatever a buddy asks because of a message here, and nothing it asks from its own chat or another group.
  const requests = conversationRequests(projection, { groupId: group.groupId });
  const goesTo = draft.trim() ? groupTargets(projection, group, draft) : [];
  // The box floats over the end of the chat like a buddy's, and the chat keeps to its newest line.
  const view = useRef<HTMLDivElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  useDockHeight(view, dock, log);
  const count = lines.length + waiting.length + requests.length;
  useEffect(() => {
    const element = log.current;
    if (element && count >= 0) element.scrollTop = element.scrollHeight;
  }, [count]);

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    const sent = draft;
    const typed = sent.trim();
    const attached = files;
    if ((!typed && attached.length === 0) || sendingNow.current) return;
    const text = withAttachedFiles(attached, typed || "Look at these files.");
    sendingNow.current = true;
    setSending(true);
    try {
      // Text typed while it was sending stays: only the part that was sent is cleared.
      if (await run({ type: "buddies.team.send", messageId: makeCommandId(), text, groupId: group.groupId })) {
        setDraft((current) => (current.startsWith(sent) ? current.slice(sent.length).trimStart() : current));
        setFiles((current) => current.filter((path) => !attached.includes(path)));
      }
    } finally {
      sendingNow.current = false;
      setSending(false);
    }
  };

  return (
    <div className="buddy-chat team-chat" ref={view}>
      <div className="buddy-chat-log" role="log" aria-label={`${group.name} chat`} ref={log}>
        <div className="buddy-chat-column">
          {members.length > 0 ? (
            <GroupPulse projection={projection} group={group} members={members} onSelect={onSelect} />
          ) : null}
          {lines.length === 0 ? (
            <div className="buddy-chat-empty">
              <h3>{group.name}</h3>
              <p>
                {lead
                  ? `Say what you need. ${lead.name} leads: it answers, or plans the work and hands parts to the group. Type @ and a name to ask one member.`
                  : "Add a buddy to this group in its details first."}
              </p>
            </div>
          ) : null}
          {lines.map((line) =>
            line.kind === "you" ? (
              <div key={line.key} className="team-chat-line is-you">
                <YouLine text={line.text} />
                {line.to.length > 0 ? (
                  <span className="team-chat-to">To {line.to.map((buddy) => buddy.name).join(", ")}</span>
                ) : null}
              </div>
            ) : line.kind === "work" ? (
              <button
                key={line.key}
                type="button"
                className={`group-work-card is-${line.work.status}`}
                onClick={() => onSelect(teamPageId(line.work.goalId))}
              >
                <span className="group-work-icon" aria-hidden="true">
                  <Icon name="board" size={15} />
                </span>
                <span className="group-work-text">
                  <span className="group-work-title">{line.work.text}</span>
                  <span className="group-work-line">
                    {teamStatus(line.work)}
                    {line.work.team.plan.length > 0
                      ? ` · ${line.work.team.plan.length} task${line.work.team.plan.length === 1 ? "" : "s"}`
                      : ""}
                  </span>
                </span>
                <Icon name="chevronRight" size={14} className="group-work-go" />
              </button>
            ) : line.kind === "job" ? (
              <div key={line.key} className="buddy-chat-card">
                {renderJob(line.task)}
              </div>
            ) : (
              <div key={line.key} className={`team-chat-line is-buddy${line.unanswered ? " is-unanswered" : ""}`}>
                {line.buddy ? (
                  <BuddyAvatar
                    buddy={line.buddy.color}
                    look={lookOf(line.buddy)}
                    image={line.buddy.image}
                    size={28}
                    name={line.buddy.name}
                  />
                ) : null}
                <div className="team-chat-body">
                  <span className="team-chat-name">
                    {line.buddy?.name ?? "A removed buddy"}
                    {line.to ? ` to ${line.to}` : ""}
                  </span>
                  <div className="team-chat-text">
                    <Markdown text={line.text} />
                  </div>
                </div>
              </div>
            ),
          )}
          {waiting.map((buddy) => (
            <LiveReply key={buddy.buddyId} buddy={buddy} projection={projection} groupId={group.groupId} />
          ))}
          <BuddyRequests projection={projection} requests={requests} run={run} />
          {helpersWaiting(projection, group.groupId).map((helper) => (
            <button
              key={helper.buddyId}
              type="button"
              className="group-work-card is-needs_you"
              onClick={() => onSelect(helper.buddyId)}
            >
              <span className="group-work-icon" aria-hidden="true">
                <Icon name="message" size={15} />
              </span>
              <span className="group-work-text">
                <span className="group-work-title">{helper.name} is waiting for you</span>
              </span>
              <Icon name="chevronRight" size={14} className="group-work-go" />
            </button>
          ))}
          <div className="buddy-chat-end" />
        </div>
      </div>
      <div className="buddy-chat-dock" ref={dock}>
        {group.paused ? (
          <p className="group-chat-to" aria-live="polite">
            Paused. Resume the group in its settings to send.
          </p>
        ) : goesTo.length > 0 ? (
          <p className="group-chat-to" aria-live="polite">
            Goes to {goesTo.map((buddy) => buddy.name).join(", ")}
          </p>
        ) : null}
        <form
          className="buddy-chat-composer prompt-anchor"
          // The send button wears the lead's color, as a buddy's box wears its own.
          style={{ "--buddy": "var(--zli-accent)", "--buddy-ink": "var(--zli-accent-ink)" } as CSSProperties}
          onSubmit={send}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes("Files")) event.preventDefault();
          }}
          onDrop={(event) => {
            event.preventDefault();
            attach(event.dataTransfer.files);
          }}
        >
          {mention.list}
          {files.length > 0 ? (
            <ul className="buddy-chat-files" aria-label="Attachments">
              {files.map((path) => (
                <li key={path} title={path}>
                  <Icon name="file" size={12} />
                  <span>{fileName(path)}</span>
                  <IconButton
                    label={`Remove ${fileName(path)}`}
                    icon="x"
                    size="xs"
                    onClick={() => setFiles((current) => current.filter((entry) => entry !== path))}
                  />
                </li>
              ))}
            </ul>
          ) : null}
          {pastedSecrets.notice}
          <div className="buddy-chat-row">
            <IconButton
              label="Attach files"
              tooltip="Attach files. You can also drop them here"
              icon="plus"
              className="buddy-chat-attach"
              disabled={members.length === 0}
              onClick={() => picker.current?.click()}
            />
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                attach(event.target.files);
                event.target.value = "";
              }}
            />
            <textarea
              ref={textareaRef}
              onPaste={pastedSecrets.hold}
              className="buddy-chat-input"
              aria-label={`Message ${group.name}`}
              placeholder={`Message ${group.name}, @ a member, or @all`}
              rows={1}
              maxLength={4_000}
              value={draft}
              disabled={members.length === 0 || group.paused === true}
              onChange={(event) => {
                setDraft(event.currentTarget.value);
                mention.trackCaret(event);
              }}
              onSelect={mention.trackCaret}
              onKeyDown={(event) => {
                if (mention.onKeyDown(event)) return;
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) void send(event);
              }}
              {...mention.inputProps}
            />
            {waiting.length > 0 && !draft.trim() && files.length === 0 ? (
              <button
                className="send-button is-stop"
                type="button"
                aria-label={`Stop ${group.name}`}
                data-tooltip="Stop"
                onClick={() => {
                  void (async () => {
                    for (const member of waiting) {
                      const own = waitingHere(projection, member, group.groupId);
                      const threadId = member.chatThreadId;
                      if (threadId) {
                        // Each by its own id: this page can be behind on what is queued, and one that is not queued
                        // is ignored.
                        for (const message of own)
                          await run({
                            type: "thread.queue.remove",
                            threadId,
                            queueId: buddyQueueId(message.messageId),
                          });
                        // Busy with its own chat or another group, it goes on: only this group's turn is cut short.
                        const running = runningMessage(projection, member);
                        const thread =
                          running && !own.includes(running)
                            ? undefined
                            : projection.threads.find((entry) => entry.threadId === threadId);
                        if (
                          thread &&
                          (thread.status === "working" || thread.status === "waiting" || thread.status === "starting")
                        )
                          await run({ type: "thread.interrupt", threadId });
                      }
                      // Tied to each group message it was answering, so it shows here and the member stops waiting.
                      for (const team of new Set(own.flatMap((message) => message.team ?? [])))
                        await run({
                          type: "buddy.chat.reply",
                          buddyId: member.buddyId,
                          messageId: makeCommandId(),
                          text: "Stopped.",
                          team,
                        });
                    }
                  })();
                }}
              >
                <Icon name="stop" size={14} />
              </button>
            ) : (
              <button
                className="send-button"
                type="submit"
                aria-label="Send"
                data-tooltip="Send"
                data-shortcut="Enter"
                disabled={(!draft.trim() && files.length === 0) || sending}
              >
                <Icon name="arrowUp" size={15} />
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}

/**
 * What a member is on right now: the job waiting on the person first, then the one it works on, then the next. Work
 * started somewhere else is not named here.
 */
function memberNow(
  projection: RuntimeProjection,
  groupId: string,
  buddy: BuddyProjection,
): { line: string; tone: string } {
  const own = (projection.tasks ?? []).filter((task) => task.buddyId === buddy.buddyId);
  const latest = (...states: TaskProjection["status"][]) => own.filter((task) => states.includes(task.status)).at(-1);
  const goal = (task: TaskProjection) =>
    jobGroup(projection, task) === groupId ? (task.goal.split("\n")[0] ?? "") : "Other work";
  const waiting = latest("needs_you");
  if (waiting) return { line: goal(waiting), tone: "is-warn" };
  const busy = latest("working", "preparing");
  if (busy) return { line: goal(busy), tone: "is-working" };
  const status = buddyStatus(buddy, projection);
  if (status.tone === "is-warn") return { line: status.label, tone: "is-warn" };
  if (status.tone === "is-working") return { line: "Answering in chat", tone: "is-working" };
  const next = latest("queued");
  if (next) return { line: `Next: ${goal(next)}`, tone: "" };
  return { line: "Free", tone: "is-idle" };
}

/** One row per member, pinned over the chat: who is on what right now. A click opens that member's chat. */
function GroupPulse({
  projection,
  group,
  members,
  onSelect,
}: {
  projection: RuntimeProjection;
  group: BuddyGroup;
  members: readonly BuddyProjection[];
  onSelect(pageId: string): void;
}) {
  return (
    <ul className="group-pulse" aria-label="What each member is on">
      {members.map((buddy) => {
        const now = memberNow(projection, group.groupId, buddy);
        return (
          <li key={buddy.buddyId}>
            <button
              type="button"
              className={`group-pulse-row ${now.tone}`}
              title={`${buddy.name}: ${now.line}`}
              onClick={() => onSelect(buddy.buddyId)}
            >
              <BuddyAvatar
                buddy={buddy.color}
                look={lookOf(buddy)}
                image={buddy.image}
                size={16}
                mood={statusMood(buddyStatus(buddy, projection))}
              />
              <span className="group-pulse-name">{buddy.name}</span>
              <span className="group-pulse-line">{now.line}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** What you sent: the words in a bubble, and the files you attached under it. */
function YouLine({ text }: { text: string }) {
  const { text: body, paths } = splitAttachedFiles(text);
  return (
    <>
      {body ? <div className="buddy-chat-you">{body}</div> : null}
      {paths.length > 0 ? (
        <ul className="buddy-chat-files is-sent" aria-label="Attached files">
          {paths.map((path) => (
            <li key={path} title={path}>
              <Icon name="file" size={12} />
              <span>{fileName(path)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
