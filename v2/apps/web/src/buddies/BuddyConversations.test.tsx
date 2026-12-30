// @vitest-environment jsdom

import {
  type BuddyGroup,
  type BuddyMessage,
  type BuddyProjection,
  buddyNoteId,
  buddyQueueId,
  type RuntimeProjection,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import "../review/testRuntime.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { buddyStatus } from "./BuddiesPane.js";
import { BuddyChat, buddyTranscript } from "./BuddyChat.js";
import { GroupChat, groupChatLines, groupChatWaiting } from "./GroupChat.js";
import { groupStatus } from "./Groups.js";
import { buttonNamed } from "./testDom.js";

const at = (minute: number) => new Date(Date.parse("2026-12-20T09:00:00.000Z") + minute * 60_000).toISOString();
const buddy = (buddyId: string, name: string): BuddyProjection =>
  ({
    buddyId,
    name,
    color: "jade",
    role: "buddy",
    order: 0,
    engine: { mode: "auto" },
    permissionMode: "supervised",
    maxActiveJobs: 2,
    handoffs: [],
    memory: [],
    pendingMemory: [],
    chatThreadId: `t-${buddyId}`,
    createdAt: at(0),
    updatedAt: at(0),
  }) as unknown as BuddyProjection;
const pip = buddy("pip", "Pip");
const group = (groupId: string): BuddyGroup =>
  ({ groupId, name: groupId, buddyIds: ["pip"], leadId: "pip", createdAt: at(0), updatedAt: at(0) }) as BuddyGroup;

const own: BuddyMessage = { messageId: "own", buddyId: "pip", role: "you", text: "Fix the login", at: at(1) };
const inGroup: BuddyMessage = { ...own, messageId: "g", text: "Release?", at: at(2), team: "team-1", group: "g1" };
const said = (messageId: string, minute: number, extra: Partial<BuddyMessage>): BuddyMessage => ({
  messageId,
  buddyId: "pip",
  role: "buddy",
  text: messageId,
  at: at(minute),
  ...extra,
});

/** Pip's chat is on the last of these messages, and asks to run a command. */
function state(asked: BuddyMessage[], extra: Partial<RuntimeProjection> = {}): RuntimeProjection {
  return {
    projects: [],
    worktrees: [],
    threads: [{ threadId: "t-pip", worktreeId: "w", provider: "codex", status: "waiting", capabilities: {} }],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    buddies: [pip],
    buddyGroups: [group("g1"), group("g2")],
    buddyMessages: asked,
    messages: asked.map((message, index) => ({
      messageId: `log-${index}`,
      threadId: "t-pip",
      role: "user",
      text: message.text,
      createdAt: at(index + 3),
    })),
    requests: [{ requestId: "r1", threadId: "t-pip", kind: "approval", payload: { command: "npm publish" } }],
    ...extra,
  } as unknown as RuntimeProjection;
}

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

type Place = "own" | "g1" | "g2";
const page = (
  projection: RuntimeProjection,
  where: Place,
  run: (command: Record<string, unknown>) => Promise<boolean>,
) => (
  <RuntimeProvider bridge={undefined}>
    {where === "own" ? (
      <BuddyChat
        buddy={pip}
        projection={projection}
        run={run}
        onOpenThread={() => undefined}
        renderReply={() => null}
      />
    ) : (
      <GroupChat
        projection={projection}
        group={group(where)}
        run={run}
        onSelect={() => undefined}
        renderJob={(task) => <p>{`Job card: ${task.goal}`}</p>}
      />
    )}
  </RuntimeProvider>
);

/** Opens a chat as a fresh page, and counts the requests it shows. */
async function show(projection: RuntimeProjection, where: Place) {
  act(() => root?.unmount());
  const container = document.createElement("div");
  document.body.replaceChildren(container);
  root = createRoot(container);
  const run = vi.fn(async (_command: Record<string, unknown>) => true);
  await act(async () => root?.render(page(projection, where, run)));
  return { run, asks: document.querySelectorAll(".chat-request").length };
}

describe("a buddy's conversations", () => {
  it("shows a request only where it came from", async () => {
    const places = ["own", "g1", "g2"] as const;
    const shownIn = async (projection: RuntimeProjection) => {
      const found: string[] = [];
      for (const place of places) if ((await show(projection, place)).asks > 0) found.push(place);
      return found;
    };
    expect(await shownIn(state([inGroup, { ...own, at: at(3) }]))).toEqual(["own"]);
    expect(await shownIn(state([own, inGroup]))).toEqual(["g1"]);
    // Nothing in the chat says what it is answering: the buddy's own chat has it.
    expect(await shownIn(state([own, inGroup], { messages: [] }))).toEqual(["own"]);
  });

  it("marks the buddy or the group that holds the open request, and nobody else", () => {
    const marks = (projection: RuntimeProjection) => [
      buddyStatus(pip, projection).label,
      groupStatus(projection, group("g1")).label,
      groupStatus(projection, group("g2")).label,
    ];
    expect(marks(state([own]))).toEqual(["Needs you", "Idle", "Idle"]);
    expect(marks(state([own, inGroup]))).toEqual(["Idle", "Needs you", "Idle"]);
    expect(marks(state([own], { requests: [] }))).toEqual(["Idle", "Idle", "Idle"]);
  });

  it("offers full access for the buddy that asked", async () => {
    const { run } = await show(state([own, inGroup]), "g1");
    await act(async () => buttonNamed("More ways to approve").click());
    await act(async () => buttonNamed("Give full access").click());
    expect(run).toHaveBeenCalledWith({
      type: "buddy.update",
      buddyId: "pip",
      changes: { permissionMode: "full-access" },
    });
    expect(document.querySelector('.chat-request [role="status"]')?.textContent).toContain("Answer sent");
  });

  it("says on the card whether the answer got through, in the buddy's chat and in a group", async () => {
    const answer = () =>
      act(async () => document.querySelector<HTMLButtonElement>(".chat-request button.btn-primary")?.click());
    for (const [place, asked] of [
      ["own", [own]],
      ["g1", [own, inGroup]],
    ] as const) {
      const requests = [{ requestId: `r-${place}`, threadId: "t-pip", kind: "approval", payload: { command: "ls" } }];
      const projection = state([...asked], { requests } as unknown as Partial<RuntimeProjection>);
      const { run } = await show(projection, place);
      run.mockResolvedValueOnce(false);
      await answer();
      expect(document.querySelector('.chat-request [role="alert"]')?.textContent).toContain("didn't reach Pip");
      await answer();
      expect(document.querySelector('.chat-request [role="status"]')?.textContent).toContain("Answer sent");
    }
  });

  it("does not ask again after an answer, when the page is opened again before the request closes", async () => {
    const projection = state([own], {
      requests: [{ requestId: "r-once", threadId: "t-pip", kind: "approval", payload: { command: "ls" } }],
    } as unknown as Partial<RuntimeProjection>);
    const { run } = await show(projection, "own");
    await act(async () => document.querySelector<HTMLButtonElement>(".chat-request button.btn-primary")?.click());
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ type: "thread.respond", requestId: "r-once" }));
    expect((await show(projection, "own")).asks).toBe(0);
  });

  it("keeps what was said in a group out of the buddy's own chat, lines along the way included", async () => {
    const projection = state(
      [own, inGroup, said("On it privately", 4, {}), said("Checking", 5, { team: "team-1", progress: true })],
      { requests: [], messages: [] },
    );
    await show(projection, "own");
    const log = document.querySelector('[role="log"]')?.textContent ?? "";
    expect(log).toContain("On it privately");
    expect(log).not.toContain("Release?");
    expect(log).not.toContain("Checking");
    expect(groupChatLines(projection, "g1").map((line) => line.key)).toEqual(["team-1", "Checking"]);
    expect(groupChatLines(projection, "g2")).toEqual([]);
  });

  it("keeps a group's lines out of the buddy's own chat once the group or its question is gone", async () => {
    const answer = said("Shipped it", 5, { team: "team-1" });
    const texts = (projection: RuntimeProjection) =>
      buddyTranscript(pip, projection).flatMap((item) => ("text" in item ? [item.text] : []));
    expect(texts(state([own, inGroup, answer], { requests: [], buddyGroups: [] }))).toEqual(["Fix the login"]);
    // Only the newest messages are kept, so an answer can outlive what it answers.
    expect(texts(state([answer, own], { requests: [] }))).toEqual(["Fix the login"]);
  });

  it("keeps help a buddy gave to a group out of its own chat", async () => {
    const asked = { ...own, messageId: "help", from: "rex", text: "Is it green?", helps: "g1", at: at(4) };
    const projection = state([own, asked, said("It is green.", 5, { helps: "g1" })], {
      buddies: [pip, buddy("rex", "Rex")],
      requests: [],
    });
    await show(projection, "own");
    const log = document.querySelector('[role="log"]')?.textContent ?? "";
    expect(log).toContain("Fix the login");
    expect(log).not.toContain("green");
  });

  it("waits in a group only for that group, and stops only its own message there", async () => {
    const projection = state([own, inGroup], { requests: [] });
    const busyAlone = {
      ...projection,
      messages: projection.messages?.slice(0, 1),
      queuedMessages: [{ queueId: "buddy-chat:g", threadId: "t-pip", text: "Release?" }],
    } as unknown as RuntimeProjection;
    expect(groupChatWaiting(busyAlone, group("g1")).map((entry) => entry.name)).toEqual(["Pip"]);
    expect(groupChatWaiting(busyAlone, group("g2"))).toEqual([]);
    const { run } = await show(busyAlone, "g1");
    await act(async () => buttonNamed("Stop g1").click());
    // Pip is on a private message, so its turn goes on.
    expect(run.mock.calls.map(([command]) => command.type)).toEqual(["thread.queue.remove", "buddy.chat.reply"]);
  });

  it("shows a job's question where the job was started, and only says elsewhere where that is", async () => {
    const job = {
      taskId: "j1",
      buddyId: "pip",
      projectId: "p1",
      kind: "job",
      goal: "Name the release",
      status: "needs_you",
      questions: [{ questionId: "q1", text: "Which name?", askedAt: at(5) }],
      revisions: [],
      reviews: [],
      createdAt: at(4),
      updatedAt: at(5),
    };
    const started = (groupId?: string) =>
      state([], {
        requests: [],
        tasks: [{ ...job, origin: { kind: "buddy", threadId: "t-pip", ...(groupId ? { groupId } : {}) } }],
      } as unknown as Partial<RuntimeProjection>);
    const text = async (projection: RuntimeProjection, place: Place) => {
      await show(projection, place);
      return document.querySelector('[role="log"]')?.textContent ?? "";
    };
    expect(await text(started("g1"), "g1")).toContain("Job card: Name the release");
    expect(await text(started("g1"), "g2")).not.toContain("Name the release");
    expect(await text(started("g1"), "own")).toContain("Waiting for you in g1: Name the release");
    // One that asks nothing is only in its group.
    const running = started("g1");
    for (const task of running.tasks ?? []) task.status = "working";
    expect(await text(running, "own")).not.toContain("Name the release");
    expect(await text(started(), "g1")).not.toContain("Name the release");
    const marks = (projection: RuntimeProjection) => [
      buddyStatus(pip, projection).label,
      groupStatus(projection, group("g1")).label,
      groupStatus(projection, group("g2")).label,
    ];
    expect(marks(started("g1"))).toEqual(["Needs you in g1", "Needs you", "Idle"]);
    expect(marks(started())).toEqual(["Needs you", "Idle", "Idle"]);
  });

  it("shows a note to a teammate asked for in a group, and the answer to it, in that group only", () => {
    const rex = buddy("rex", "Rex");
    const note = said("Is the build green?", 4, { to: "rex", team: "team-1" });
    const projection = state([own, inGroup, note, said("It is.", 5, { from: "rex", team: "team-1" })], {
      buddies: [pip, rex],
      requests: [],
    });
    const lines = groupChatLines(projection, "g1").flatMap((line) =>
      line.kind === "buddy" ? [[line.buddy?.name, line.to, line.text]] : [],
    );
    expect(lines).toEqual([
      ["Pip", "Rex", "Is the build green?"],
      ["Rex", undefined, "It is."],
    ]);
    expect(buddyTranscript(pip, projection).map((item) => item.kind)).not.toContain("teammate");
  });

  it("says in the group that a teammate it asked waits for the person", async () => {
    const rex = { ...buddy("rex", "Rex"), chatThreadId: "t-rex" };
    const help = { messageId: "help", buddyId: "rex", role: "you", from: "pip", text: "Is it green?", at: at(4) };
    const note = { ...said("Is it green?", 4, { to: "rex", team: "team-1" }), messageId: buddyNoteId("help") };
    const projection = state([own, inGroup, note, help as never], {
      buddies: [pip, rex],
      messages: [{ messageId: "u", threadId: "t-rex", role: "user", text: "x", queueId: buddyQueueId("help") }],
      requests: [{ requestId: "r2", threadId: "t-rex", kind: "approval", payload: { command: "npm test" } }],
    } as unknown as Partial<RuntimeProjection>);
    const text = async (place: Place) => {
      await show(projection, place);
      return document.querySelector('[role="log"]')?.textContent;
    };
    expect(await text("g1")).toContain("Rex is waiting for you");
    expect(await text("g2")).not.toContain("Rex is waiting for you");
  });

  it("does not take the keyboard from where the person types when a request arrives", async () => {
    await show(state([own], { requests: [] }), "own");
    const box = document.querySelector("textarea");
    box?.focus();
    await act(async () => root?.render(page(state([own]), "own", async () => true)));
    expect(document.querySelector(".chat-request")).not.toBeNull();
    expect(document.activeElement).toBe(box);
  });
});
