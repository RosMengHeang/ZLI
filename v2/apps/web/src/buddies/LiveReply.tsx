import { buddyTurns, messageGroups, waitingMessages } from "@zli-v2/client-runtime";
import {
  type BuddyProjection,
  isGroupSumUp,
  type RuntimeProjection,
  type ThreadActivityProjection,
  type ThreadMessageProjection,
} from "@zli-v2/contracts";
import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";

import { Markdown } from "../chat/Markdown.js";
import { useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { entriesForThread } from "../runtime/runtimeStore.js";
import { BuddyAvatar } from "../teammates/BuddyAvatar.js";
import { lookOf } from "../teammates/pixelBuddies.js";
import { friendlySteps } from "./stepLabel.js";
import "./LiveReply.css";

/** The words the buddy has said so far, and the step it is on when no words came after that step. */
export type Live = { text: string; step: string };

const NOTHING: Live = { text: "", step: "" };
const sameLive = (left: Live, right: Live) => left.text === right.text && left.step === right.step;

/** What ZLI reads out of a reply: the same markers the runtime takes out before the person sees the answer. */
const MARKER =
  /\[\[(focus|forget)\]\][\s\S]*?\[\[\/\1\]\]|\[\[(goal|job|remember|tell)[^\]]*\]\][\s\S]*?\[\[\/\2\]\]/gu;
/** A marker with its end still to come. */
const OPEN_MARKER = /\[\[(?:(?:focus|forget)(?:\]|$)|goal|job|remember|tell)[\s\S]*$/u;
const MARKER_NAMES = ["focus", "forget", "goal", "job", "remember", "tell"];

function finishedWords(text: string): string {
  return text
    .replace(MARKER, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** The words of a reply still being written. A marker is held back from its first bracket on, so it never flashes. */
export function wordsSoFar(text: string): string {
  const open = text.replace(MARKER, "").replace(OPEN_MARKER, "");
  const start = /\[(?:\[([a-z]*))?$/u.exec(open);
  const name = start?.[1] ?? "";
  const arriving = start && MARKER_NAMES.some((marker) => marker.startsWith(name));
  return finishedWords(arriving ? open.slice(0, start.index) : open);
}

/** The turn a buddy is on in one conversation, and the lines it already sent from there. */
type LiveTurn = { began: number; lines: ReadonlySet<string> };

function liveTurn(state: RuntimeProjection, buddy: BuddyProjection, groupId?: string): LiveTurn | undefined {
  const turns = buddyTurns(state, buddy);
  const turn = turns.at(-1);
  const message = turn?.message;
  if (!turn || !message || message.from) return undefined;
  if (messageGroups(state)(message) !== groupId || (!groupId && isGroupSumUp(message))) return undefined;
  if (!waitingMessages(state, buddy, { turns }).includes(message)) return undefined;
  const lines = (state.buddyMessages ?? []).flatMap((said) =>
    said.buddyId === buddy.buddyId && said.progress && said.team === message.team ? [said.text] : [],
  );
  return { began: Date.parse(turn.ask.createdAt ?? ""), lines: new Set(lines) };
}

/** Whether a message in the thread starts a turn, as buddyTurns reads it. */
const startsTurn = (message: ThreadMessageProjection) =>
  message.role === "user" || (message.role === "agent" && message.prompted === true);

/**
 * Reads what a buddy is saying right now in one conversation: a group's, or its own chat with the person. Its one
 * hidden thread serves them all, so words meant for another conversation, or for a teammate, show nothing here.
 * Every word of every chat asks again, so which message the turn is for is worked out only when a turn or a buddy's
 * message changed.
 */
export function liveReader(): (state: RuntimeProjection, buddy: BuddyProjection, groupId?: string) => Live {
  let known: { from: readonly unknown[]; turn: LiveTurn | undefined } | undefined;
  return (state, buddy, groupId) => {
    const messages = entriesForThread(state.messages, buddy.chatThreadId ?? "");
    const start = messages.findLastIndex(startsTurn);
    const from = [
      messages[start],
      state.buddyMessages,
      state.buddyGroups,
      state.queuedMessages,
      buddy.buddyId,
      buddy.chatThreadId,
      groupId,
    ];
    if (!known || from.some((part, index) => part !== known?.from[index]))
      known = { from, turn: liveTurn(state, buddy, groupId) };
    if (!known.turn) return NOTHING;
    const steps = entriesForThread(state.activities, buddy.chatThreadId ?? "");
    return wordsOf(known.turn, messages.slice(start + 1), steps);
  };
}

function wordsOf(
  { began, lines }: LiveTurn,
  replies: readonly ThreadMessageProjection[],
  all: readonly ThreadActivityProjection[],
): Live {
  // Steps come in order, so this looks back only as far as the turn goes.
  const steps = all.slice(all.findLastIndex((step) => Date.parse(step.startedAt ?? "") < began) + 1);
  const answer = replies.findLast((reply) => reply.role === "assistant" && reply.text.trim());
  const raw = answer?.text ?? "";
  // Cut where a step began, as the runtime cuts it: what came before a step was sent as its own line already.
  const offsets = steps.flatMap((step) =>
    answer?.turnId && step.turnId === answer.turnId && step.textOffset ? [step.textOffset] : [],
  );
  const bounds = [0, ...new Set(offsets.filter((offset) => offset < raw.length).sort((a, b) => a - b)), raw.length];
  const unsent = bounds
    .slice(0, -1)
    .map((start, index) => raw.slice(start, bounds[index + 1]).trim())
    .filter((piece) => piece && !lines.has(finishedWords(piece)));
  const speaking = answer !== undefined && Math.max(0, ...offsets) < raw.trimEnd().length;
  return { text: wordsSoFar(unsent.join("\n\n")), step: speaking ? "" : (friendlySteps(steps).at(-1)?.label ?? "") };
}

/** Keeps the chat on its newest words while they grow, until the person scrolls up to read. */
function useFollow(own: RefObject<HTMLElement | null>, live: Live): void {
  const atEnd = useRef(true);
  const chat = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const element = own.current?.closest<HTMLElement>(".buddy-chat-log") ?? null;
    chat.current = element;
    if (!element) return undefined;
    const look = (added: number) => {
      atEnd.current = element.scrollHeight - added - element.scrollTop - element.clientHeight < 48;
    };
    // This row has just been added, so its own height does not count as having scrolled up.
    look(own.current?.offsetHeight ?? 0);
    const onScroll = () => look(0);
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, [own]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the words or the step change the height.
  useLayoutEffect(() => {
    if (chat.current && atEnd.current) chat.current.scrollTop = chat.current.scrollHeight;
  }, [live]);
}

/**
 * The answer as it is written. It reads the words from the runtime by itself, so a new word draws this row and not
 * the chat around it, and it is laid out like the finished answer that takes its place. Screen readers hear who is
 * answering once, then the finished answer.
 */
export function LiveReply({
  buddy,
  projection,
  groupId,
  asking = false,
}: {
  buddy: BuddyProjection;
  projection: RuntimeProjection;
  /** The group this chat is, or nothing for the buddy's own chat. */
  groupId?: string;
  /** It waits on the person, with its question shown under this. */
  asking?: boolean;
}) {
  const [read] = useState(liveReader);
  const select = useCallback(
    (latest: RuntimeProjection | undefined) => read(latest ?? projection, buddy, groupId),
    [read, projection, buddy, groupId],
  );
  const live = useRuntimeSelector(select, sameLive);
  const own = useRef<HTMLDivElement>(null);
  useFollow(own, live);
  const words = live.text ? <Markdown text={live.text} /> : null;
  const face = (size: number) => (
    <BuddyAvatar buddy={buddy.color} look={lookOf(buddy)} image={buddy.image} size={size} mood="thinking" />
  );
  const now =
    asking || (words && !live.step) ? null : (
      <div className="live-reply-now" aria-hidden="true">
        {groupId || words ? null : face(18)}
        {/* In a group its name is just above. */}
        <span className="live-reply-step">{live.step || (groupId ? "Answering" : `${buddy.name} is answering`)}</span>
        <span className="buddy-typing">
          <span />
          <span />
          <span />
        </span>
      </div>
    );
  const status = (
    <span className="sr-only" role="status">
      {buddy.name} is answering
    </span>
  );
  if (groupId)
    return (
      <div className="team-chat-line is-buddy" ref={own}>
        {face(28)}
        <div className="team-chat-body">
          <span className="team-chat-name">{buddy.name}</span>
          {status}
          {words ? (
            <div className="team-chat-text" aria-live="off">
              {words}
            </div>
          ) : null}
          {now}
        </div>
      </div>
    );
  return (
    <div className={`live-reply${words ? " has-words" : ""}`} ref={own}>
      {asking ? null : status}
      {words ? (
        <div className="buddy-chat-say is-bubble" aria-live="off">
          {words}
        </div>
      ) : null}
      {now}
    </div>
  );
}
