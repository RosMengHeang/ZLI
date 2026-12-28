import { describe, expect, it } from "vitest";

import { type RuntimeProjection, removeSession } from "./projections.js";
import type { ThreadProjection } from "./provider.js";
import { type ReportItem, reportText, WATCH, watches } from "./watch.js";

const chat = (extra: object = {}) =>
  ({ threadId: "t1", worktreeId: "w1", status: "idle", ...extra }) as ThreadProjection;
const on = { buddySettings: { paused: false, quality: "balanced" as const, watch: { on: true, muted: ["quiet"] } } };

describe("watches", () => {
  it("covers the person's own chats and nothing a buddy, another chat or another machine looks after", () => {
    expect(watches(on, chat())).toBe(true);
    for (const extra of [
      { unattended: true },
      { buddyChat: "b1" },
      { forBuddy: true },
      { startedBy: "t0" },
      { joins: "t0" },
      { forkOf: "t0" },
      { move: { state: "gone" } },
      { threadId: "quiet" },
    ])
      expect(watches(on, chat(extra)), JSON.stringify(extra)).toBe(false);
    // The same chat after a switch to another model.
    expect(watches(on, chat({ threadId: "t9", sessionId: "quiet" }))).toBe(false);
    expect(watches({}, chat())).toBe(false);
    expect(watches({ buddySettings: { ...on.buddySettings, watch: { on: false, muted: [] } } }, chat())).toBe(false);
  });
});

describe("reportText", () => {
  const item = (title: string, text: string): ReportItem => ({
    itemId: title,
    threadId: "t",
    title,
    kind: "finished",
    text,
  });
  it("puts a report in plain words, with the rest counted", () => {
    const items = [item("Login fix", "finished. Tests pass."), item("Search", "waits for your approval.")];
    expect(reportText(items)).toBe("- **Login fix** finished. Tests pass.\n- **Search** waits for your approval.");
    expect(reportText(items, 38)).toMatch(/\nand 38 more$/u);
    expect(WATCH.items).toBe(12);
  });

  it("carries what was done and the note, for phones without report cards", () => {
    const answered = { ...item("Search", "asks: Keep?"), settled: 'I answered "Keep".' };
    expect(reportText([answered], 0, "That is all.")).toBe(
      '- **Search** asks: Keep? I answered "Keep".\n\nThat is all.',
    );
  });
});

describe("a deleted chat", () => {
  it("takes its mute along, but leaves its follow-up for ZLI to report", () => {
    const follow = { followId: "f", watch: "quiet", note: "", at: "2026-12-28T09:00:00Z" };
    const state = {
      worktrees: [],
      threads: [{ threadId: "t9", worktreeId: "w1", sessionId: "quiet" }],
      terminals: [],
      browserTabs: [],
      attention: [],
      follows: [follow],
      ...on,
    };
    const next = removeSession(state as unknown as RuntimeProjection, [], ["t9"]);
    expect(next.buddySettings?.watch).toEqual({ on: true, muted: [] });
    expect(next.follows).toEqual([follow]);
  });
});
