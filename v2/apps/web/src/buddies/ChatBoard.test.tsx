// @vitest-environment jsdom

import type { BuddyProjection, RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cleanupRuntimeRenders, renderWithRuntime } from "../review/testRuntime.js";
import { buddyStatus } from "./BuddiesPane.js";
import { BuddyChat } from "./BuddyChat.js";
import { ChatBoard } from "./ChatBoard.js";
import { HandChatDialog } from "./HandChatDialog.js";
import { SidebarBuddies } from "./SidebarBuddies.js";
import { buttonNamed, typeInput } from "./testDom.js";

afterEach(async () => {
  await cleanupRuntimeRenders();
});

const now = () => new Date().toISOString();
const buddy = (buddyId: string, name: string, role: string) =>
  ({
    buddyId,
    name,
    color: "jade",
    role,
    order: 0,
    engine: { mode: "auto" },
    permissionMode: "full-access",
    handoffs: [],
    memory: [],
    pendingMemory: [],
    createdAt: now(),
    updatedAt: now(),
  }) as unknown as BuddyProjection;
const pip = buddy("p", "Pip", "primary");
const rex = buddy("r", "Rex", "buddy");
const chat = (threadId: string, name: string, extra: object = {}) => ({
  threadId,
  worktreeId: "w1",
  provider: "codex",
  status: "idle",
  name,
  updatedAt: now(),
  ...extra,
});
const asks = (threadId: string, question: string) => ({
  requestId: `r-${threadId}`,
  threadId,
  kind: "user-input",
  payload: { questions: [{ id: "q", question, options: [{ label: "Keep" }, { label: "Drop" }] }] },
});
const ended = (threadId: string) => ({
  threadId,
  turnId: `${threadId}-1`,
  startedAt: now(),
  completedAt: now(),
  status: "completed",
});
const watch = { on: true, since: "2026-12-28T09:00:00.000Z", muted: [], offered: true };
const state = (extra: object = {}) =>
  ({
    projects: [{ projectId: "p1", path: "/work/web", name: "web" }],
    worktrees: [{ worktreeId: "w1", projectId: "p1", path: "/work/web", branch: "main" }],
    threads: [chat("a", "Search"), chat("b", "Login fix", { status: "working" }), chat("c", "Docs")],
    requests: [asks("a", "Keep old results?")],
    turns: [ended("c")],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    buddies: [pip, rex],
    buddyMessages: [],
    buddySettings: { paused: false, quality: "balanced", watch },
    ...extra,
  }) as unknown as RuntimeProjection;
const runner = () => vi.fn(async (_command: Record<string, unknown>) => true);
const click = (name: string, scope?: ParentNode) => act(async () => buttonNamed(name, scope).click());
const has = (name: string) => [...document.querySelectorAll("button")].some((entry) => entry.textContent === name);

describe("ChatBoard", () => {
  const show = async (projection: RuntimeProjection) => {
    const run = runner();
    const open = vi.fn();
    await renderWithRuntime(<ChatBoard primary={pip} projection={projection} run={run} onOpenChat={open} />);
    return { run, open, text: () => document.body.textContent ?? "", container: document.body };
  };

  it("lists the chats under what they need, and opens one", async () => {
    const { container, open } = await show(state());
    expect([...container.querySelectorAll("h3")].map((entry) => entry.textContent)).toEqual([
      "Needs you 1",
      "Working 1",
      "Done 1",
    ]);
    expect(container.textContent).toContain("Keep old results?");
    await act(async () => container.querySelector<HTMLElement>(".chat-board-open")?.click());
    expect(open).toHaveBeenCalledWith("a");
  });

  it("gives a chat to the Primary and takes it back", async () => {
    const first = await show(state());
    await click("Give to Pip", first.container.querySelectorAll("li")[1]);
    expect(first.run).toHaveBeenCalledWith({ type: "buddies.manage.set", threadId: "b" });
    expect(has("Stop all")).toBe(false);
    await cleanupRuntimeRenders();
    const second = await show(state({ managed: [{ chat: "b", at: now() }] }));
    expect(second.text()).toContain("With Pip");
    await click("Take back");
    expect(second.run).toHaveBeenCalledWith({ type: "buddies.manage.remove", threadId: "b" });
    await click("Stop all");
    expect(second.run).toHaveBeenCalledWith({ type: "buddies.manage.stop" });
  });

  it("shows five done chats until asked for the rest", async () => {
    const ids = ["1", "2", "3", "4", "5", "6", "7"];
    const threads = ids.map((id) => chat(id, `Chat ${id}`));
    const { container } = await show(state({ threads, requests: [], turns: ids.map(ended) }));
    expect(container.querySelectorAll("li")).toHaveLength(5);
    await click("Show 2 more");
    expect(container.querySelectorAll("li")).toHaveLength(7);
  });

  it("says what will show here when there is nothing", async () => {
    const { text } = await show(state({ threads: [], requests: [], turns: [] }));
    expect(text()).toContain("No chats at work.");
  });
});

describe("requests in the Primary's chat", () => {
  const show = async (projection: RuntimeProjection, who = pip) => {
    const run = runner();
    const open = vi.fn();
    await renderWithRuntime(
      <BuddyChat buddy={who} projection={projection} run={run} onOpenThread={open} renderReply={() => null} />,
    );
    return { run, open, container: document.body };
  };

  it("names the chat, answers it and opens it", async () => {
    const requests = [asks("a", "Keep old results?"), asks("c", "Which tone?")];
    const { container, run, open } = await show(state({ requests }));
    const dock = container.querySelector(".buddy-chat-dock") as HTMLElement;
    expect(dock.textContent).toContain("Keep old results?");
    expect(dock.textContent).toContain("1 of 2");
    await click("Search", dock);
    expect(open).toHaveBeenCalledWith("a");
    await act(async () => dock.querySelector<HTMLInputElement>("input[type=radio]")?.click());
    await act(async () => dock.querySelector<HTMLButtonElement>("button[type=submit]")?.click());
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ type: "thread.user-input", threadId: "a", requestId: "r-a", answers: { q: "Keep" } }),
    );
  });

  it("shows the Primary's advice, and no second line about it in the reports", async () => {
    const line = {
      itemId: "i",
      threadId: "a",
      title: "Search",
      kind: "question",
      text: "asks: Keep old results? I'd keep them.",
      advice: "I'd keep them.",
      requestId: "r-a",
    };
    const message = (items: object[]) => ({
      messageId: "m",
      buddyId: "p",
      role: "buddy",
      text: "x",
      at: now(),
      report: { items },
    });
    const open = await show(state({ buddyMessages: [message([line])] }));
    expect(open.container.querySelector(".buddy-chat-dock")?.textContent).toContain("Pip: I'd keep them.");
    expect(open.container.querySelector(".buddy-report")).toBeNull();
    await cleanupRuntimeRenders();
    const settled = await show(
      state({ requests: [], buddyMessages: [message([{ ...line, settled: "You answered" }])] }),
    );
    expect(settled.container.querySelector(".buddy-report")?.textContent).toContain("You answered");
  });

  it("stays out of another buddy's chat", async () => {
    const { container } = await show(state(), rex);
    expect(container.querySelector(".buddy-chat-dock")?.textContent).not.toContain("Keep old results?");
  });

  it("offers to take a chat back where the Primary says it has it", async () => {
    const line = {
      itemId: "i",
      threadId: "b",
      title: "Login fix",
      kind: "finished",
      text: "is with me now.",
      given: true,
    };
    const buddyMessages = [
      { messageId: "m", buddyId: "p", role: "buddy", text: "x", at: now(), report: { items: [line] } },
    ];
    const { run } = await show(state({ buddyMessages, managed: [{ chat: "b", at: now() }] }));
    await click("Take back");
    expect(run).toHaveBeenCalledWith({ type: "buddies.manage.remove", threadId: "b" });
    await cleanupRuntimeRenders();
    await show(state({ buddyMessages }));
    expect(has("Take back")).toBe(false);
  });
});

describe("where the Primary shows elsewhere", () => {
  it("needs the person when one of the chats it looks after does", async () => {
    expect(buddyStatus(pip, state()).label).toBe("Needs you");
    expect(buddyStatus(rex, state()).label).toBe("Idle");
    await renderWithRuntime(<SidebarBuddies projection={state()} onOpen={() => {}} />);
    expect(document.querySelector(".is-needs")?.textContent).toBe("1");
  });

  it("gives the chat over from the hand-over dialog, with the note as the goal", async () => {
    const sent = vi.fn();
    const commands = await renderWithRuntime(
      <HandChatDialog
        projection={state()}
        chat={{ id: "b", title: "Login fix", project: "web" }}
        onClose={() => {}}
        onSent={sent}
      />,
    );
    await typeInput(document.querySelector("textarea") as HTMLTextAreaElement, "Get it ready for review");
    await click("Hand it over");
    expect(commands).toContainEqual(
      expect.objectContaining({ type: "buddies.manage.set", threadId: "b", goal: "Get it ready for review" }),
    );
    expect(sent).toHaveBeenCalledWith("p");
  });
});
