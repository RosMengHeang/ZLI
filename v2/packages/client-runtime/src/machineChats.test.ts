import { MachineChat, type RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { machineChats } from "./machineChats.js";

const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const thread = (number: number, patch: object = {}) => ({
  threadId: id(number),
  worktreeId: "tree",
  provider: "codex",
  status: "idle",
  updatedAt: `2026-12-24T00:00:${String(number).padStart(2, "0")}.000Z`,
  ...patch,
});
const said = (number: number, text: string, role = "user") => ({
  messageId: `m${number}${text.length}`,
  threadId: id(number),
  role,
  text,
});
const list = (threads: object[], extra: object = {}) =>
  machineChats({
    threads,
    messages: [],
    worktrees: [{ worktreeId: "tree", projectId: "app", branch: "main" }],
    projects: [{ projectId: "app", name: "App" }],
    ...extra,
  } as unknown as RuntimeProjection);

describe("machineChats", () => {
  it("lists chats newest first, with where each one works", () => {
    const chats = list([thread(1), thread(2, { name: "Fix login", status: "working" })]);
    expect(chats.map((chat) => chat.threadId)).toEqual([id(2), id(1)]);
    expect(chats[0]).toMatchObject({ title: "Fix login", status: "working", project: "App", branch: "main" });
    for (const chat of chats) expect(MachineChat.safeParse(chat).success).toBe(true);
  });

  it("leaves out every chat of a buddy's own, not only the one it is on", () => {
    const buddies = [{ buddyId: "b", name: "Pip", chatThreadId: id(1), home: { worktreeId: "home", path: "/h" } }];
    const threads = [
      thread(1),
      thread(2, { buddyChat: "b", unattended: true }),
      thread(3, { unattended: true, worktreeId: "home" }),
      thread(4),
    ];
    expect(list(threads, { buddies }).map((chat) => chat.threadId)).toEqual([id(4)]);
  });

  it("names a chat after what the person wrote first when nobody named it", () => {
    const messages = [said(1, "<zli-context>rules"), said(1, "\nFix the login\nplease"), said(2, "x".repeat(100))];
    const titles = list([thread(1), thread(2), thread(3)], { messages }).map((chat) => chat.title);
    expect(titles[0]).toBe("New chat");
    expect(titles[1]).toHaveLength(72);
    expect(titles[2]).toBe("Fix the login");
  });

  it("says which chat and checkout it is, and when the person last wrote in it", () => {
    const at = (minute: number) => `2026-12-24T01:0${minute}:00.000Z`;
    const chats = list(
      [
        thread(1, { sessionId: "s", createdAt: at(0) }),
        thread(2, { sessionId: "s", continues: id(1), createdAt: at(1) }),
        thread(3, { worktreeId: "folder" }),
      ],
      {
        worktrees: [
          { worktreeId: "tree", projectId: "app", branch: "fix", path: "/app-fix" },
          { worktreeId: "folder", projectId: "app", branch: "main", path: "/app" },
        ],
        projects: [{ projectId: "app", name: "App", path: "/app" }],
        messages: [
          { ...said(2, "Fix it"), createdAt: at(2) },
          { ...said(2, "<zli-context>rules"), createdAt: at(3) },
          { ...said(2, "Fixed", "assistant"), createdAt: at(4) },
        ],
      },
    );
    expect(chats.find((chat) => chat.threadId === id(2))).toMatchObject({
      chatId: "s",
      worktreeId: "tree",
      checkout: false,
      createdAt: at(0),
      askedAt: at(2),
    });
    expect(chats.find((chat) => chat.threadId === id(3))).toMatchObject({ chatId: id(3), checkout: true });
  });

  it("leaves out what is not a chat of its own there", () => {
    const chats = list(
      [
        thread(1),
        thread(2, { forkOf: id(1) }),
        thread(3, { joins: id(1) }),
        thread(4, { startedBy: id(1) }),
        thread(5, { move: { moveId: id(9), state: "departed", machineId: "local", machineLabel: "Desk" } }),
        thread(6),
      ],
      { buddies: [{ chatThreadId: id(6) }] },
    );
    expect(chats.map((chat) => chat.threadId)).toEqual([id(1)]);
  });

  it("shows a chat that was restarted once", () => {
    const chats = list([
      thread(1, { sessionId: "s", status: "stopped" }),
      thread(2, { sessionId: "s", continues: id(1) }),
    ]);
    expect(chats.map((chat) => chat.threadId)).toEqual([id(2)]);
  });
});
