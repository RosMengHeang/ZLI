import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type BuddyProjection,
  buddyNoteId,
  CommandId,
  type EnvironmentDescriptor,
  EnvironmentId,
  type ProviderDiscovery,
  type RuntimeCommand,
  waitingMessages,
} from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { Database } from "../db/Database.js";
import { Engine } from "../orchestration/Engine.js";
import { BuddyChatReactor, type BuddyChatReactorOptions } from "./BuddyChatReactor.js";
import { stableId } from "./stableId.js";

const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000003"),
  label: "Buddy conversations",
  protocolVersion: 1,
  capabilities: {},
};
const providers: ProviderDiscovery[] = [
  {
    provider: "claude-code",
    displayName: "Claude Code",
    status: "found",
    path: "claude",
    models: [{ id: "claude-sonnet-5-5", label: "Sonnet" }],
  },
];

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

let counter = 0;

/** Builder and Tester share the group g1; Builder is in g2 too. The agent is played by hand, a turn at a time. */
async function setup(options: Partial<BuddyChatReactorOptions> = {}) {
  const database = new Database({ path: ":memory:" });
  const engine = new Engine({ database, environment });
  const reactor = new BuddyChatReactor(engine, { providers: async () => providers, ...options });
  const folder = mkdtempSync(join(tmpdir(), "zli-buddy-conversations-"));
  cleanup.push(
    () => rmSync(folder, { recursive: true, force: true }),
    () => database.close(),
    () => reactor.stop(),
  );
  const send = async (command: Record<string, unknown>) => {
    counter += 1;
    const receipt = await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(stableId(`conversation-test:${counter}`)),
      command: command as RuntimeCommand,
    });
    expect(receipt.error).toBeUndefined();
    return receipt;
  };
  const project = await send({ type: "project.register", path: folder });
  for (const [buddyId, name] of [
    ["b1", "Builder"],
    ["b2", "Tester"],
  ])
    await send({
      type: "buddy.create",
      buddy: {
        buddyId,
        name,
        color: "sky",
        role: "buddy",
        engine: { mode: "auto" },
        permissionMode: "full-access",
        maxActiveJobs: 2,
        handoffs: [],
      },
    });
  for (const [groupId, buddyIds] of [
    ["g1", ["b1", "b2"]],
    ["g2", ["b1"]],
  ])
    await send({
      type: "buddies.group.create",
      group: { groupId, name: `Group ${groupId}`, buddyIds, leadId: "b1", projectId: project.result?.projectId },
    });
  const settle = async () => {
    for (let round = 0; round < 5; round += 1) await reactor.waitForIdle();
    return engine.projection();
  };
  const threadId = async () =>
    (await settle()).buddies?.find((entry) => entry.buddyId === "b1")?.chatThreadId as string;
  const status = async (value: string, extra: Record<string, unknown> = {}) =>
    send({ type: "thread.status", threadId: await threadId(), status: value, ...extra });
  let turn = 0;
  const say = async (role: "user" | "assistant", text: string, queueId?: string) => {
    if (role === "user") turn += 1;
    await send({
      type: "thread.message",
      message: {
        messageId: `log-${turn}-${role}-${counter}`,
        threadId: await threadId(),
        turnId: `t${turn}`,
        role,
        text,
        ...(queueId ? { queueId } : {}),
      },
    });
  };
  return {
    engine,
    send,
    settle,
    status,
    say,
    threadId,
    alone: (messageId: string, text: string, from?: string) =>
      send({ type: "buddy.chat.send", buddyId: "b1", messageId, text, ...(from ? { from } : {}) }),
    inGroup: (messageId: string, text: string, groupId = "g1") =>
      send({ type: "buddies.team.send", messageId, text, groupId }),
    /** The agent takes the message as its next turn. An idle chat was sent it straight away, without the queue. */
    take: async (text: string) => {
      const id = await threadId();
      const next = (await settle()).queuedMessages?.find((entry) => entry.threadId === id);
      if (next) await send({ type: "thread.queue.remove", threadId: id, queueId: next.queueId });
      expect(next?.text ?? text).toBe(text);
      const sent = (await engine.eventsOfTypes(["thread.send.requested"])).at(-1)?.event as { queueId?: string };
      await say("user", text, next?.queueId ?? sent.queueId);
      await status("working");
      return next;
    },
    /** What Builder said to the person: its words, the message of the group it is tied to, and how. */
    said: async () =>
      ((await settle()).buddyMessages ?? [])
        .filter((message) => message.buddyId === "b1" && message.role === "buddy" && !message.to && !message.from)
        .map((message) => [
          message.text,
          message.team ?? "own chat",
          message.progress ? "progress" : message.unanswered ? "unanswered" : "answer",
        ]),
  };
}

describe("answers stay in the conversation they came from", () => {
  it("keeps a private answer and its job out of a group whose message arrives as it ends", async () => {
    const chat = await setup();
    await chat.alone("m1", "Fix the login form");
    await chat.take("Fix the login form");
    await chat.say("assistant", "On it.\n[[job]]\nFix the login form.\n[[/job]]");
    // Both land before the reactor looks again, so the group's message is not queued yet.
    const threadId = await chat.threadId();
    await Promise.all([
      chat.send({ type: "thread.status", threadId, status: "idle" }),
      chat.inGroup("team-1", "How is the release?"),
    ]);
    expect(await chat.said()).toEqual([["On it.", "own chat", "answer"]]);
    const state = await chat.settle();
    expect(state.tasks?.map((task) => task.origin.groupId)).toEqual([undefined]);
    // The group's message still gets its own turn.
    const builder = state.buddies?.find((entry) => entry.buddyId === "b1") as BuddyProjection;
    expect(waitingMessages(state, builder).map((message) => message.team)).toEqual(["team-1"]);
  });

  it("gives each its own last answer when a group message and a private one wait together", async () => {
    const chat = await setup();
    await chat.inGroup("team-1", "How is the release?");
    await chat.take("How is the release?");
    await chat.alone("m1", "ok");
    await chat.settle();
    await chat.say("assistant", "The release is ready.");
    await chat.take("ok");
    expect(await chat.said()).toEqual([["The release is ready.", "team-1", "answer"]]);
    await chat.say("assistant", "Great.");
    await chat.status("idle");
    expect(await chat.said()).toEqual([
      ["The release is ready.", "team-1", "answer"],
      ["Great.", "own chat", "answer"],
    ]);
  });

  it("does not take a group's question for a private one whose words it contains", async () => {
    const chat = await setup();
    await chat.alone("m1", "ship it");
    await chat.take("ship it");
    await chat.inGroup("team-1", "Should we ship it today?");
    await chat.settle();
    await chat.say("assistant", "Shipping.");
    await chat.take("Should we ship it today?");
    await chat.say("assistant", "Yes, today.");
    await chat.status("idle");
    expect(await chat.said()).toEqual([
      ["Shipping.", "own chat", "answer"],
      ["Yes, today.", "team-1", "answer"],
    ]);
  });

  it("tells two groups apart when they ask one member the same thing", async () => {
    const chat = await setup();
    await chat.inGroup("team-1", "@all Standup", "g1");
    await chat.inGroup("team-2", "@all Standup", "g2");
    await chat.take("@all Standup");
    await chat.say("assistant", "For g1.");
    await chat.take("@all Standup");
    await chat.say("assistant", "For g2.");
    await chat.status("idle");
    expect(await chat.said()).toEqual([
      ["For g1.", "team-1", "answer"],
      ["For g2.", "team-2", "answer"],
    ]);
  });

  it("sends a line said while working to the chat it is for, with another conversation waiting", async () => {
    const chat = await setup();
    await chat.alone("m1", "Open the site");
    await chat.take("Open the site");
    await chat.inGroup("team-1", "How is the release?");
    await chat.say("assistant", "Opening it now.");
    await chat.send({
      type: "thread.activity",
      activity: {
        activityId: "step-1",
        threadId: await chat.threadId(),
        turnId: "t1",
        kind: "tool",
        title: "browser_open",
        status: "running",
        textOffset: "Opening it now.".length,
      },
    });
    await chat.say("assistant", "It is up.");
    expect(await chat.said()).toEqual([["Opening it now.", "own chat", "progress"]]);
  });

  it("says in every conversation that waits when the chat is stopped", async () => {
    let clock = Date.now();
    const chat = await setup({ now: () => new Date(clock), checkEveryMs: 5 });
    await chat.alone("m1", "Explain the repo");
    await chat.take("Explain the repo");
    await chat.inGroup("team-1", "How is the release?");
    await chat.settle();
    clock += 31 * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 30));
    const said = await chat.said();
    expect(said.map(([, where, how]) => [where, how])).toEqual([
      ["own chat", "unanswered"],
      ["team-1", "unanswered"],
    ]);
  });

  it("answers a question card where it was asked, after another conversation took over", async () => {
    const chat = await setup();
    await chat.inGroup("team-1", "Name the release");
    await chat.take("Name the release");
    const threadId = await chat.threadId();
    await chat.send({
      type: "thread.activity",
      activity: {
        activityId: "ask-1",
        threadId,
        turnId: "t1",
        kind: "tool",
        title: "ask_person",
        status: "completed",
        input: [{ key: "question", value: "Which name?" }],
      },
    });
    await chat.say("assistant", "I asked you which one.");
    await chat.status("idle");
    await chat.alone("m1", "hello");
    await chat.take("hello");
    await chat.say("assistant", "Hi!");
    await chat.status("idle");
    // The person picks an answer on the card: it reaches the agent as a message of its own.
    await chat.say("user", "Which name?\nAurora");
    await chat.status("working");
    await chat.say("assistant", "Aurora it is.");
    await chat.status("idle");
    expect(await chat.said()).toEqual([
      ["I asked you which one.", "team-1", "answer"],
      ["Hi!", "own chat", "answer"],
      ["Aurora it is.", "team-1", "answer"],
    ]);
  });

  it("keeps a note to a teammate asked for in a group, and the answer to it, in that group", async () => {
    const chat = await setup();
    await chat.inGroup("team-1", "Ask Tester about the build");
    await chat.take("Ask Tester about the build");
    await chat.say("assistant", 'Asking.\n[[tell buddy="Tester"]]Is the build green?[[/tell]]');
    await chat.status("idle");
    const threadId = (await chat.settle()).buddies?.find((entry) => entry.buddyId === "b2")?.chatThreadId;
    const ask = (await chat.engine.eventsOfTypes(["thread.send.requested", "thread.queued"])).at(-1)?.event as {
      text?: string;
      queueId?: string;
      message?: { text: string; queueId: string };
    };
    const { text, queueId } = ask.message ?? ask;
    const log = (role: string, words: string | undefined, extra: object = {}) =>
      chat.send({
        type: "thread.message",
        message: { messageId: `tester-${role}`, threadId, role, text: words, ...extra },
      });
    if (ask.message) await chat.send({ type: "thread.queue.remove", threadId, queueId });
    await log("user", text, { queueId });
    await log("assistant", "It is.");
    await chat.send({ type: "thread.status", threadId, status: "idle" });
    const notes = (await chat.settle()).buddyMessages?.filter(
      (message) => message.buddyId === "b1" && (message.to || message.from),
    );
    const asked = (await chat.engine.projection()).buddyMessages?.find((message) => message.from === "b1");
    expect(notes?.[0]?.messageId).toBe(buddyNoteId(asked?.messageId ?? ""));
    expect(notes?.map((message) => [message.to ?? message.from, message.text, message.team])).toEqual([
      ["b2", "Is the build green?", "team-1"],
      ["b2", "It is.", "team-1"],
    ]);
  });

  it("says once that a message too old to run was not answered, and starts nothing", async () => {
    const chat = await setup({ now: () => new Date(Date.now() + 40 * 60_000) });
    await chat.alone("m1", "Check the logs");
    await chat.inGroup("team-1", "Name the release");
    await chat.settle();
    expect(await chat.said()).toEqual([
      ["I didn't get to this. Send it again.", "own chat", "unanswered"],
      ["I didn't get to this. Send it again.", "team-1", "unanswered"],
    ]);
    expect((await chat.settle()).threads).toEqual([]);
  });

  it("takes back an open question where it was asked when the buddy's next message starts a fresh chat", async () => {
    const chat = await setup();
    await chat.inGroup("team-1", "Name the release");
    await chat.take("Name the release");
    const threadId = await chat.threadId();
    await chat.send({
      type: "thread.request",
      request: {
        requestId: "zli-ask-1",
        threadId,
        kind: "user-input",
        payload: { questions: [{ id: "answer", question: "Which name?" }] },
      },
    });
    await chat.say("assistant", "I asked you which one.");
    await chat.status("idle");
    await chat.send({ type: "buddy.update", buddyId: "b1", changes: { permissionMode: "supervised" } });
    expect((await chat.settle()).requests).toHaveLength(1);
    await chat.alone("m1", "hello");
    expect((await chat.settle()).requests ?? []).toEqual([]);
    expect(await chat.threadId()).not.toBe(threadId);
    // First, so an answer sent meanwhile cannot wake the old chat beside the new one.
    const order = await chat.engine.eventsOfTypes(["thread.request.resolved", "thread.start.requested"]);
    expect(order.slice(-2).map(({ event }) => event.type)).toEqual([
      "thread.request.resolved",
      "thread.start.requested",
    ]);
    expect(await chat.said()).toEqual([
      ["I asked you which one.", "team-1", "answer"],
      [
        "I started a fresh chat, so I took back my question “Which name?”. Ask me again if you still need it.",
        "team-1",
        "answer",
      ],
    ]);
  });

  it("names only a group's own jobs in its brief", async () => {
    const chat = await setup();
    const projectId = (await chat.settle()).projects[0]?.projectId;
    for (const [taskId, goal, groupId] of [
      ["t1", "Plan the surprise party", undefined],
      ["t2", "Ship the checkout", "g1"],
    ]) {
      const origin = { kind: "buddy", threadId: "gone", ...(groupId ? { groupId } : {}) };
      await chat.send({
        type: "task.assign",
        task: { taskId, buddyId: "b1", projectId, kind: "job", goal, origin },
      });
    }
    await chat.alone("m0", "hi");
    await chat.take("hi");
    await chat.inGroup("team-1", "What are you on?");
    const brief = (await chat.settle()).queuedMessages?.[0]?.context ?? "";
    expect(brief).toContain("Ship the checkout");
    expect(brief).not.toContain("surprise party");
  });

  it("briefs a group's message without the private chat, and says to keep it out", async () => {
    const chat = await setup();
    await chat.alone("m1", "Keep my budget of 900 in mind");
    await chat.take("Keep my budget of 900 in mind");
    await chat.inGroup("team-1", "What is the budget?");
    const brief = (await chat.settle()).queuedMessages?.[0]?.context ?? "";
    expect(brief).toContain("Your answer shows in this group only.");
    expect(brief).not.toContain("budget of 900");
  });
});
