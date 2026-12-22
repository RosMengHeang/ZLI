import type { ThreadActivityProjection, ThreadMessageProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { buildTimeline } from "../sessions/sessions.js";
import { createLiveTimeline } from "./liveTimeline.js";

/** A repeatable run of numbers from 0 to 1, so a failing chat can be built again from its seed. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

const at = (second: number) => new Date(1_790_000_000_000 + second * 1_000).toISOString();

/** Replays a random chat one event at a time: prompts, steers, streamed text, steps, late steps, untimed entries. */
function replay(seed: number, check: (messages: ThreadMessageProjection[], steps: ThreadActivityProjection[]) => void) {
  const next = random(seed);
  const timed = next() > 0.15;
  let messages: ThreadMessageProjection[] = [];
  let steps: ThreadActivityProjection[] = [];
  let turn = 0;
  let clock = 0;
  for (let event = 0; event < 60; event += 1) {
    clock += Math.floor(next() * 3);
    const roll = next();
    const createdAt = timed || next() > 0.3 ? { createdAt: at(clock) } : {};
    const turnId = `t${next() > 0.93 && turn > 0 ? turn - 1 : turn}`;
    const last = messages.at(-1);
    if (roll < 0.15) {
      // Now and then the message joins the running turn instead of starting the next one.
      if (next() > 0.3) turn += 1;
      messages = [...messages, { messageId: `u${event}`, role: "user", text: "go", ...createdAt } as never];
    } else if (roll < 0.2) {
      messages = [...messages, { messageId: `s${event}`, role: "system", text: "note", ...createdAt } as never];
    } else if (roll < 0.55) {
      messages =
        last?.role === "assistant" && last.turnId === turnId
          ? [...messages.slice(0, -1), { ...last, text: `${last.text} more words` }]
          : [...messages, { messageId: `a${event}`, role: "assistant", turnId, text: "words", ...createdAt } as never];
    } else if (roll < 0.62 && steps.length > 0) {
      const index = Math.floor(next() * steps.length);
      steps = steps.map((step, place) => (place === index ? { ...step, status: "completed" } : step));
    } else if (roll < 0.66) {
      const visual = { shownAt: at(clock) };
      messages = [
        ...messages,
        { messageId: `v${event}`, role: "assistant", turnId, text: "", visual, ...createdAt } as never,
      ];
    } else if (roll < 0.68) {
      messages = messages.slice(1);
    } else {
      const started = next() > 0.95 ? clock - 6 : clock;
      steps = [
        ...steps,
        {
          activityId: `w${event}`,
          turnId,
          kind: next() > 0.6 ? "file-edit" : "command",
          files: [`f${event % 4}.ts`],
          title: "step",
          status: "running",
          ...(next() > 0.5 ? { textOffset: Math.floor(next() * 30) } : {}),
          ...(timed || next() > 0.3 ? { startedAt: at(started) } : {}),
        } as never,
      ];
    }
    check(messages, steps);
  }
}

describe("createLiveTimeline", () => {
  it("gives what a whole build gives at every event of many chats", () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const live = createLiveTimeline();
      replay(seed, (messages, steps) => {
        expect(live(messages, steps), `seed ${seed}`).toEqual(buildTimeline(messages, steps));
      });
    }
  });

  it("cuts a chat with times into its turns, so most of it is not built again", () => {
    const live = createLiveTimeline();
    let kept = 0;
    let rows = 0;
    let before: readonly unknown[] = [];
    replay(3, (messages, steps) => {
      const after = live(messages, steps);
      const known = new Set(before);
      kept += after.filter((item) => known.has(item)).length;
      rows += after.length;
      before = after;
    });
    expect(kept / rows).toBeGreaterThan(0.8);
  });

  it("keeps the rows of finished turns the same objects while the latest reply streams", () => {
    const live = createLiveTimeline();
    const chat = [
      { messageId: "u1", role: "user", text: "one", createdAt: at(1) },
      { messageId: "a1", role: "assistant", turnId: "t1", text: "done", createdAt: at(3) },
      { messageId: "u2", role: "user", text: "two", createdAt: at(5) },
      { messageId: "a2", role: "assistant", turnId: "t2", text: "wor", createdAt: at(7) },
    ] as unknown as ThreadMessageProjection[];
    const steps = [
      { activityId: "w1", turnId: "t1", kind: "command", title: "run", status: "completed", startedAt: at(2) },
    ] as unknown as ThreadActivityProjection[];
    const before = live(chat, steps);
    const after = live([...chat.slice(0, 3), { ...(chat[3] as ThreadMessageProjection), text: "working" }], steps);
    expect(after.slice(0, 4).every((item, index) => item === before[index])).toBe(true);
    expect(after[4]).not.toBe(before[4]);
  });

  it("keeps every message row the same object when the older steps arrive after the chat is shown", () => {
    const live = createLiveTimeline();
    const chat = Array.from({ length: 40 }, (_, index) => ({
      messageId: `m${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      ...(index % 2 === 0 ? {} : { turnId: `t${index}` }),
      text: "words",
      createdAt: at(index * 10),
    })) as unknown as ThreadMessageProjection[];
    const steps = Array.from({ length: 20 }, (_, index) => ({
      activityId: `w${index}`,
      turnId: `t${index * 2 + 1}`,
      kind: "command",
      title: "run",
      status: "completed",
      startedAt: at(index * 20 + 5),
    })) as unknown as ThreadActivityProjection[];
    const parked = live(chat, steps.slice(-1));
    const loaded = live(chat, steps);
    expect(loaded).toEqual(buildTimeline(chat, steps));
    expect(parked.every((item) => loaded.includes(item))).toBe(true);
  });
});
