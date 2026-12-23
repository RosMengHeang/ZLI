import type { ThreadActivityProjection, ThreadMessageProjection } from "@zli-v2/contracts";
import { shallowArrayEqual } from "../runtime/runtimeStore.js";
import { buildTimeline, type TimelineItem } from "../sessions/sessions.js";

/** The entries between two prompts, placed on their own because nothing in them reaches past either prompt. */
type Segment = {
  messages: readonly ThreadMessageProjection[];
  activities: readonly ThreadActivityProjection[];
  items: readonly TimelineItem[];
};

/**
 * Builds one thread's timeline while the chat streams, giving exactly what `buildTimeline` gives. The timeline is
 * cut at the prompts and each part is built on its own and kept, so a streamed word or a new step works out only
 * the turn it lands in, and older steps that arrive or leave only the turns they belong to.
 */
export function createLiveTimeline() {
  let known = new Map<object, Segment>();
  let last: readonly TimelineItem[] = [];
  return (
    messages: readonly ThreadMessageProjection[],
    activities: readonly ThreadActivityProjection[],
  ): readonly TimelineItem[] => {
    const next = new Map<object, Segment>();
    const items: TimelineItem[] = [];
    for (const cut of cuts(messages, activities)) {
      const said = messages.slice(cut.message, cut.messageEnd);
      const done = activities.slice(cut.activity, cut.activityEnd);
      const key = said[0] ?? done[0];
      if (!key) continue;
      const before = known.get(key);
      const segment =
        before && shallowArrayEqual(before.messages, said) && shallowArrayEqual(before.activities, done)
          ? before
          : { messages: said, activities: done, items: buildTimeline(said, done, before?.items ?? last) };
      next.set(key, segment);
      for (const item of segment.items) items.push(item);
    }
    known = next;
    last = items;
    return items;
  };
}

type Cut = { message: number; messageEnd: number; activity: number; activityEnd: number };

/**
 * Where the timeline can be cut. Stretch 0 comes before the first prompt and stretch n starts at the nth. A step
 * belongs to the stretch it started in; stretches stay together while one turn has entries in both. Without a time
 * on every prompt and step their places depend on the whole chat, so it stays in one piece.
 */
function cuts(messages: readonly ThreadMessageProjection[], activities: readonly ThreadActivityProjection[]): Cut[] {
  const whole = [{ message: 0, messageEnd: messages.length, activity: 0, activityEnd: activities.length }];
  const promptAt: number[] = [];
  const promptTimes: number[] = [];
  /** The first and last stretch with an entry of each turn, and the last with a reply. */
  const turns = new Map<string, { from: number; to: number; reply: number }>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index] as ThreadMessageProjection;
    if (message.role === "user" || (message.role === "agent" && message.prompted === true)) {
      const time = timeOf(message, message.createdAt);
      if (!(time >= (promptTimes.at(-1) ?? Number.NEGATIVE_INFINITY))) return whole;
      promptAt.push(index);
      promptTimes.push(time);
    } else if (message.role === "assistant" && message.turnId) {
      const stretch = promptAt.length;
      const turn = turns.get(message.turnId);
      if (turn) turn.to = turn.reply = stretch;
      else turns.set(message.turnId, { from: stretch, to: stretch, reply: stretch });
    }
  }
  if (promptAt.length === 0) return whole;

  /** joined[n] counts the reasons stretches n-1 and n stay together, kept as steps up and down. */
  const joined = new Array<number>(promptAt.length + 2).fill(0);
  const join = (from: number, to: number) => {
    if (to <= from) return;
    joined[from + 1] = (joined[from + 1] as number) + 1;
    joined[to + 1] = (joined[to + 1] as number) - 1;
  };
  const activityAt = new Array<number>(promptAt.length + 1).fill(activities.length);
  let newest = 0;
  for (let index = 0; index < activities.length; index += 1) {
    const step = activities[index] as ThreadActivityProjection;
    const time = timeOf(step, step.startedAt);
    if (Number.isNaN(time)) return whole;
    let stretch = newest;
    while (stretch < promptTimes.length && (promptTimes[stretch] as number) < time) stretch += 1;
    while (stretch > 0 && (promptTimes[stretch - 1] as number) >= time) stretch -= 1;
    // A step listed after ones from a later stretch keeps them all together, so each part is one run of steps.
    if (stretch < newest) join(stretch, newest);
    else for (; newest < stretch; newest += 1) activityAt[newest + 1] = index;
    const turnId = step.turnId ?? "";
    const turn = turns.get(turnId);
    if (!turn) {
      turns.set(turnId, { from: stretch, to: stretch, reply: -1 });
      continue;
    }
    turn.from = Math.min(turn.from, stretch);
    turn.to = Math.max(turn.to, stretch);
    // Started after the prompt that follows its turn's last reply, a step can wait until the end of the chat.
    if (turn.reply >= 0 && stretch > turn.reply) join(turn.reply, promptAt.length);
  }
  for (const turn of turns.values()) join(turn.from, turn.to);

  const found: Cut[] = [];
  let reasons = 0;
  let start = { message: 0, activity: 0 };
  for (let stretch = 1; stretch <= promptAt.length; stretch += 1) {
    reasons += joined[stretch] as number;
    if (reasons > 0) continue;
    const at = { message: promptAt[stretch - 1] as number, activity: activityAt[stretch] as number };
    found.push({ ...start, messageEnd: at.message, activityEnd: at.activity });
    start = at;
  }
  found.push({ ...start, messageEnd: messages.length, activityEnd: activities.length });
  return found;
}

const times = new WeakMap<object, number>();

/** Read once per entry: a long chat asks for thousands of them on every update. */
function timeOf(entry: object, iso: string | undefined): number {
  let time = times.get(entry);
  if (time === undefined) {
    time = iso ? Date.parse(iso) : Number.NaN;
    times.set(entry, time);
  }
  return time;
}
