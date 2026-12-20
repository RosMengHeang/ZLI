import { describe, expect, it } from "vitest";

import { activityGroups, chatSettled } from "./activity.js";

describe("chatSettled", () => {
  it("brings a merged chat back when the person writes after the merge", () => {
    const merged = { status: "ready", pullRequestState: "MERGED", unread: false } as const;
    const closedAt = "2026-01-02T00:00:00.000Z";
    expect(chatSettled({ ...merged, closedAt, askedAt: "2026-01-01T00:00:00.000Z" })).toBe(true);
    expect(chatSettled({ ...merged, closedAt, askedAt: "2026-01-03T00:00:00.000Z" })).toBe(false);
    // A message from before ZLI did this leaves the chat where it was.
    const since = "2026-01-04T00:00:00.000Z";
    expect(chatSettled({ ...merged, closedAt, askedAt: "2026-01-03T00:00:00.000Z", since })).toBe(true);
  });

  it("settles a chat whose pull request merged or closed, but not one that only ended", () => {
    expect(chatSettled({ status: "ready", pullRequestState: "MERGED", unread: false })).toBe(true);
    expect(chatSettled({ status: "ended", pullRequestState: "CLOSED", unread: false })).toBe(true);
    expect(chatSettled({ status: "ended", unread: false })).toBe(false);
    expect(chatSettled({ status: "ready", pullRequestState: "OPEN", unread: false })).toBe(false);
    expect(chatSettled({ status: "ready", unread: false })).toBe(false);
  });

  it("keeps a finished chat the person has not read in view", () => {
    expect(chatSettled({ status: "ready", pullRequestState: "MERGED", unread: true })).toBe(false);
  });

  it("follows the person's choice, except while the chat is busy", () => {
    expect(chatSettled({ status: "ready", choice: true, unread: false })).toBe(true);
    expect(chatSettled({ status: "ready", pullRequestState: "MERGED", choice: false, unread: false })).toBe(false);
    expect(chatSettled({ status: "working", choice: true, unread: false })).toBe(false);
    expect(chatSettled({ status: "waiting", pullRequestState: "MERGED", unread: false })).toBe(false);
  });
});

describe("activityGroups", () => {
  it("lists chats newest first, with ones waiting on the person on top and working ones in their own group", () => {
    const now = new Date(2026, 10, 17, 15, 0);
    const at = (days: number, hours = 0) => new Date(2026, 10, 17 - days, 15 - hours, 0).toISOString();
    const chats = [
      { sessionId: "old", status: "ready", updatedAt: at(20) },
      { sessionId: "busy", status: "working", updatedAt: at(3) },
      { sessionId: "today", status: "ready", updatedAt: at(0, 5) },
      { sessionId: "just", status: "ready", updatedAt: new Date(2026, 10, 17, 14, 40).toISOString() },
      { sessionId: "yesterday", status: "ready", updatedAt: at(1) },
      { sessionId: "week", status: "failed", updatedAt: at(4) },
      { sessionId: "pinned", status: "ready", updatedAt: at(30) },
      { sessionId: "asking", status: "waiting", updatedAt: at(2) },
      { sessionId: "pinnedBusy", status: "starting", updatedAt: at(0, 2) },
    ];
    const groups = activityGroups(chats, now, (id) => id.startsWith("pinned"));
    expect(groups.map((group) => [group.label, group.chats.map((chat) => chat.sessionId)])).toEqual([
      ["Needs input", ["asking"]],
      ["Working", ["pinnedBusy", "busy"]],
      ["Pinned", ["pinned"]],
      ["Chats", ["just", "today", "yesterday", "week", "old"]],
    ]);
    expect(activityGroups([], now, () => false)).toEqual([]);
  });

  it("moves settled chats to a group at the bottom, newest first, and keeps pinned ones pinned", () => {
    const now = new Date(2026, 10, 17, 15, 0);
    const at = (days: number) => new Date(2026, 10, 17 - days, 15, 0).toISOString();
    const chats = [
      { sessionId: "merged-old", status: "ready", updatedAt: at(5) },
      { sessionId: "open", status: "ready", updatedAt: at(3) },
      { sessionId: "merged-new", status: "ready", updatedAt: at(1) },
      { sessionId: "merged-pinned", status: "ready", updatedAt: at(2) },
    ];
    const settled = (chat: (typeof chats)[number]) => chat.sessionId.startsWith("merged");
    const groups = activityGroups(chats, now, (id) => id === "merged-pinned", undefined, settled);
    expect(groups.map((group) => [group.key, group.chats.map((chat) => chat.sessionId)])).toEqual([
      ["pinned", ["merged-pinned"]],
      ["chats", ["open"]],
      ["settled", ["merged-new", "merged-old"]],
    ]);
  });

  it("lists working chats by when they started, newest first, however often they update", () => {
    const now = new Date(2026, 10, 17, 15, 0);
    const at = (minutes: number) => new Date(2026, 10, 17, 15, -minutes).toISOString();
    const chats = [
      { sessionId: "first", status: "working", createdAt: at(30), updatedAt: at(0) },
      { sessionId: "newest", status: "starting", createdAt: at(2), updatedAt: at(2) },
      { sessionId: "middle", status: "working", createdAt: at(10), updatedAt: at(5) },
    ];
    const working = activityGroups(chats, now, () => false).find((group) => group.key === "working");
    expect(working?.chats.map((chat) => chat.sessionId)).toEqual(["newest", "middle", "first"]);
  });

  it("groups a chat by what its row shows, so a sub-agent's work moves its parent too", () => {
    const now = new Date(2026, 10, 17, 15, 0);
    const chats = [
      { sessionId: "lead", status: "ready", updatedAt: new Date(2026, 10, 17, 14, 0).toISOString() },
      { sessionId: "asks", status: "ready", updatedAt: new Date(2026, 10, 17, 13, 0).toISOString() },
    ];
    const shown = (chat: (typeof chats)[number]) => (chat.sessionId === "lead" ? "working" : "waiting");
    const groups = activityGroups(
      chats,
      now,
      () => false,
      undefined,
      () => true,
      shown,
    );
    expect(groups.map((group) => [group.key, group.chats.map((chat) => chat.sessionId)])).toEqual([
      ["waiting", ["asks"]],
      ["working", ["lead"]],
    ]);
  });

  it("keeps the open chat where it was opened while it updates, and moves it once the person leaves", () => {
    const now = new Date(2026, 10, 17, 15, 0);
    const chats = [
      { sessionId: "open", status: "working", updatedAt: new Date(2026, 10, 17, 14, 59).toISOString() },
      { sessionId: "other", status: "ready", updatedAt: new Date(2026, 10, 17, 14, 30).toISOString() },
      { sessionId: "older", status: "ready", updatedAt: new Date(2026, 10, 17, 14, 50).toISOString() },
    ];
    const held = { sessionId: "open", status: "ready", updatedAt: new Date(2026, 10, 17, 14, 40).toISOString() };
    const order = (groups: ReturnType<typeof activityGroups<(typeof chats)[number]>>) =>
      groups.flatMap((group) => group.chats.map((chat) => chat.sessionId));
    // A working chat sits in Working either way: only its place within a group is held.
    expect(order(activityGroups(chats, now, () => false, held))).toEqual(["open", "older", "other"]);
    const ready = chats.map((chat) => ({ ...chat, status: "ready" }));
    expect(order(activityGroups(ready, now, () => false, held))).toEqual(["older", "open", "other"]);
    expect(order(activityGroups(ready, now, () => false))).toEqual(["open", "older", "other"]);
  });
});
