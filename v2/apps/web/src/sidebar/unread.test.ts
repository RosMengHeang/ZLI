import { describe, expect, it } from "vitest";

import type { SessionStatus } from "../sessions/sessions.js";
import { nextUnread } from "./unread.js";

const session = (sessionId: string, status: SessionStatus) => ({ sessionId, status });
const before = (entries: Record<string, SessionStatus>) => new Map(Object.entries(entries));

describe("nextUnread", () => {
  it("marks a chat whose turn ended, or failed, while another chat was open", () => {
    const unread = nextUnread(
      new Set(),
      before({ a: "working", b: "waiting", c: "working", d: "starting" }),
      [session("a", "ready"), session("b", "failed"), session("c", "ready"), session("d", "failed")],
      "c",
    );
    expect([...unread]).toEqual(["a", "b", "d"]);
  });

  it("leaves a chat alone when it only started, was stopped, or is seen for the first time", () => {
    const unread = nextUnread(
      new Set(),
      before({ a: "starting", b: "working" }),
      [session("a", "ready"), session("b", "ended"), session("c", "ready")],
      undefined,
    );
    expect(unread.size).toBe(0);
  });

  it("neither marks a chat that only compacted nor clears the mark its reply left", () => {
    const compacting = (sessionId: string, status: SessionStatus) => ({
      ...session(sessionId, status),
      compacted: true as const,
    });
    expect([...nextUnread(new Set(), before({ a: "working" }), [compacting("a", "ready")], undefined)]).toEqual([]);
    const marked = new Set(["a"]);
    expect(nextUnread(marked, before({ a: "ready" }), [compacting("a", "working")], undefined)).toBe(marked);
    expect(nextUnread(marked, before({ a: "working" }), [compacting("a", "ready")], undefined)).toBe(marked);
  });

  it("keeps the mark through the moment a compaction works before its message shows", () => {
    const marked = new Set(["a"]);
    expect(nextUnread(marked, before({ a: "ready" }), [session("a", "working")], undefined)).toBe(marked);
    const compacting = { ...session("a", "working"), compacted: true as const };
    expect(nextUnread(marked, before({ a: "working" }), [compacting], undefined)).toBe(marked);
  });

  it("keeps a mark until the chat is opened, deleted, or set to work again", () => {
    const marked = new Set(["a", "b", "c", "gone"]);
    const unread = nextUnread(
      marked,
      before({ a: "ready", b: "ready", c: "working" }),
      [session("a", "ready"), session("b", "ready"), session("c", "working")],
      "b",
    );
    expect([...unread]).toEqual(["a"]);
  });

  it("returns the same set when nothing changed", () => {
    const marked = new Set(["a"]);
    expect(nextUnread(marked, before({ a: "ready" }), [session("a", "ready")], undefined)).toBe(marked);
  });
});
