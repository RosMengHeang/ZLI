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
    expect(watches({}, chat())).toBe(false);
    expect(watches({ buddySettings: { ...on.buddySettings, watch: { on: false, muted: [] } } }, chat())).toBe(false);
  });
});

describe("reportText", () => {
  const item = (threadId: string, text: string): ReportItem => ({ itemId: threadId, threadId, kind: "finished", text });
  it("puts a report in plain words, with the rest counted", () => {
    const items = [item("a", "finished. Tests pass."), item("b", "waits for your approval.")];
    const name = (threadId: string) => ({ a: "Login fix", b: "Search" })[threadId] ?? "A chat";
    expect(reportText(items, name)).toBe(
      "- **Login fix** finished. Tests pass.\n- **Search** waits for your approval.",
    );
    expect(reportText(items, name, 38)).toMatch(/\nand 38 more$/u);
    expect(WATCH.items).toBe(12);
  });
});

describe("a deleted chat", () => {
  it("takes its mute along, but leaves its follow-up for ZLI to report", () => {
    const follow = { followId: "f", watch: "quiet", note: "", at: "2026-12-28T09:00:00Z" };
    const state = {
      worktrees: [],
      threads: [],
      terminals: [],
      browserTabs: [],
      attention: [],
      follows: [follow],
      ...on,
    };
    const next = removeSession(state as unknown as RuntimeProjection, [], ["quiet"]);
    expect(next.buddySettings?.watch).toEqual({ on: true, muted: [] });
    expect(next.follows).toEqual([follow]);
  });
});
