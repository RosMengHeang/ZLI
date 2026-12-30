import {
  EnvironmentId,
  EventId,
  METRO_BAND,
  metroPortFor,
  ProjectId,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeEventEnvelope,
  type RuntimeProjection,
  SessionId,
  TerminalId,
  ThreadId,
  WorktreeId,
} from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { DomainError, decide } from "./decider.js";
import { projectEvent } from "./projector.js";

const worktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000402");
const terminalId = TerminalId.parse("00000000-0000-4000-8000-000000000404");

function projection(worktreePath: string): RuntimeProjection {
  return {
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000401"),
      label: "decider",
      protocolVersion: 1,
      capabilities: {},
    },
    projects: [],
    worktrees: [
      {
        worktreeId,
        projectId: ProjectId.parse("00000000-0000-4000-8000-000000000403"),
        path: worktreePath,
        branch: "main",
        status: "ready",
      },
    ],
    threads: [],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 0,
  };
}

function terminalCreate(cwd: string): Extract<RuntimeCommand, { type: "terminal.create" }> {
  return {
    type: "terminal.create",
    terminalId,
    worktreeId,
    cwd,
    shell: "bash",
    title: "shell",
    cols: 80,
    rows: 24,
  };
}

describe("thread cwd", () => {
  const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000405");

  it("binds the session to the selected worktree path", () => {
    expect(
      decide(projection("/repo/tree"), {
        type: "thread.start",
        threadId,
        worktreeId,
        provider: "claude-code",
        cwd: "/tmp/elsewhere",
      }),
    ).toMatchObject([
      {
        type: "thread.start.requested",
        cwd: "/repo/tree",
        thread: { threadId, worktreeId, provider: "claude-code", status: "starting" },
      },
    ]);
    expect(
      decide(projection("C:/Work/Tree"), {
        type: "thread.start",
        threadId,
        worktreeId,
        provider: "cursor-agent",
        cwd: "C:/Work/Tree",
      }),
    ).toMatchObject([{ type: "thread.start.requested", cwd: "C:/Work/Tree", thread: { provider: "cursor-agent" } }]);
  });
});

describe("a chat for the Primary's judgment", () => {
  const start = {
    type: "thread.start" as const,
    threadId: ThreadId.parse("00000000-0000-4000-8000-000000000406"),
    worktreeId,
    provider: "claude-code",
    cwd: "/repo/tree",
    permissionMode: "read-only" as const,
    unattended: true as const,
    buddyChat: "b1",
    judging: true as const,
  };

  it("starts only on an agent that can run without tools", () => {
    expect(decide(projection("/repo/tree"), start)).toMatchObject([{ thread: { judging: true } }]);
    expect(decide(projection("/repo/tree"), { ...start, provider: "codex" })).toHaveLength(1);
    for (const provider of ["cursor-agent", "droid", "vibe", "gemini", "opencode", "my-own-agent"])
      expect(() => decide(projection("/repo/tree"), { ...start, provider }), provider).toThrow(/without tools/u);
  });

  it("is always a buddy's own, unattended and read-only", () => {
    for (const change of [
      { permissionMode: "full-access" as const },
      { permissionMode: undefined },
      { unattended: undefined },
      { buddyChat: undefined },
      { carries: "an-earlier-session" },
    ])
      expect(() => decide(projection("/repo/tree"), { ...start, ...change } as RuntimeCommand)).toThrow(
        /without tools/u,
      );
  });
});

describe("stopping the chats the Primary was given", () => {
  it("stops the ones at work and takes all of them back", () => {
    const state = projection("/repo/tree");
    const chat = (threadId: string, status: string) => ({ threadId, worktreeId, provider: "codex", status });
    const given = {
      ...state,
      threads: [chat("a", "working"), chat("b", "idle")],
      managed: ["a", "b", "gone"].map((id) => ({ chat: id, at: "2026-12-29T09:00:00Z" })),
    } as unknown as RuntimeProjection;
    expect(decide(given, { type: "buddies.manage.stop" })).toEqual([
      { type: "thread.stop.requested", threadId: "a" },
      { type: "buddies.manage.removed", chat: "a" },
      { type: "buddies.manage.removed", chat: "b" },
      { type: "buddies.manage.removed", chat: "gone" },
    ]);
  });
});

describe("worktree branch", () => {
  it("records a switched or renamed branch and ignores one that did not change", () => {
    const state = projection("/repo/tree");
    const [event] = decide(state, { type: "worktree.branch", worktreeId, branch: "topic" });
    expect(event).toEqual({ type: "worktree.branch.changed", worktreeId, branch: "topic" });
    if (!event) throw new Error("missing event");
    const next = projectEvent(state, {
      protocolVersion: 1,
      sequence: 1,
      eventId: EventId.parse("00000000-0000-4000-8000-000000000416"),
      occurredAt: "2026-10-20T10:00:00.000Z",
      event,
    });
    expect(next.worktrees[0]).toMatchObject({ branch: "topic", status: "ready" });
    expect(decide(next, { type: "worktree.branch", worktreeId, branch: "topic" })).toEqual([]);
  });

  it("rejects an unsafe branch name and an unknown worktree", () => {
    expect(() => decide(projection("/repo/tree"), { type: "worktree.branch", worktreeId, branch: "-x" })).toThrow();
    expect(() =>
      decide(projection("/repo/tree"), {
        type: "worktree.branch",
        worktreeId: WorktreeId.parse("00000000-0000-4000-8000-000000000499"),
        branch: "topic",
      }),
    ).toThrow(DomainError);
  });
});

describe("one live agent per worktree", () => {
  const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000403");
  const occupiedId = worktreeId;
  const freeId = WorktreeId.parse("00000000-0000-4000-8000-000000000406");
  const liveThread = ThreadId.parse("00000000-0000-4000-8000-000000000407");
  const legacyPeer = ThreadId.parse("00000000-0000-4000-8000-000000000408");
  const nextThread = ThreadId.parse("00000000-0000-4000-8000-000000000409");

  function occupiedProjection(status: "idle" | "stopped" | "failed" = "idle"): RuntimeProjection {
    const base = projection("/repo/occupied");
    return {
      ...base,
      projects: [{ projectId, path: "/repo", name: "repo" }],
      worktrees: [
        {
          worktreeId: occupiedId,
          projectId,
          path: "/repo/occupied",
          branch: "occupied",
          status: "ready",
        },
        {
          worktreeId: freeId,
          projectId,
          path: "/repo/free",
          branch: "free",
          status: "ready",
        },
      ],
      threads: [
        {
          threadId: liveThread,
          worktreeId: occupiedId,
          provider: "codex",
          status,
          capabilities: {},
        },
      ],
    };
  }

  function start(target: typeof occupiedId, shareWorktree?: boolean): RuntimeCommand {
    return {
      type: "thread.start",
      threadId: nextThread,
      worktreeId: target,
      provider: "claude-code",
      cwd: "/tmp/ignored",
      ...(shareWorktree ? { shareWorktree: true } : {}),
    };
  }

  it("rejects a new bind onto a live worktree unless sharing is confirmed", () => {
    expect(() => decide(occupiedProjection(), start(occupiedId))).toThrowError(
      expect.objectContaining({ code: "worktree_occupied" }),
    );
    const [decision] = decide(occupiedProjection(), start(occupiedId, true));
    expect(decision).toMatchObject({
      type: "thread.start.requested",
      shareWorktree: true,
      cwd: "/repo/occupied",
      thread: { threadId: nextThread, worktreeId: occupiedId, provider: "claude-code", status: "starting" },
    });
  });

  it("allows a new bind on a free worktree and on a worktree whose agent has stopped or failed", () => {
    expect(decide(occupiedProjection(), start(freeId))[0]).toMatchObject({
      type: "thread.start.requested",
      cwd: "/repo/free",
      thread: { worktreeId: freeId },
    });
    expect(decide(occupiedProjection(), start(freeId))[0]).not.toHaveProperty("shareWorktree");
    expect(decide(occupiedProjection("stopped"), start(occupiedId))[0]).toMatchObject({
      thread: { worktreeId: occupiedId },
    });
    expect(decide(occupiedProjection("failed"), start(occupiedId))[0]).not.toHaveProperty("shareWorktree");
  });

  it("keeps a legacy shared pair and records a confirmed third bind on the project card", () => {
    const legacy = occupiedProjection();
    legacy.threads = [
      ...legacy.threads,
      {
        threadId: legacyPeer,
        worktreeId: occupiedId,
        provider: "cursor-agent",
        status: "working",
        capabilities: {},
      },
    ];
    expect(legacy.threads.map((thread) => thread.worktreeId)).toEqual([occupiedId, occupiedId]);
    expect(() => decide(legacy, start(occupiedId))).toThrow(DomainError);

    const [decision] = decide(legacy, start(occupiedId, true));
    if (!decision) throw new Error("Expected a start decision.");
    const next = projectEvent(legacy, envelope(decision));
    const card = next.projectContexts?.find((context) => context.projectId === projectId);
    expect(card?.threads.map((thread) => thread.worktreeId)).toEqual([occupiedId, occupiedId, occupiedId]);
    expect(card?.threads.map((thread) => thread.threadId)).toEqual([liveThread, legacyPeer, nextThread]);
    expect(legacy.threads).toHaveLength(2);
  });

  it("shows a default bind on the free worktree in shared project context", () => {
    const current = occupiedProjection();
    const [decision] = decide(current, start(freeId));
    if (!decision) throw new Error("Expected a start decision.");
    const card = projectEvent(current, envelope(decision)).projectContexts?.find(
      (context) => context.projectId === projectId,
    );
    expect(card?.threads).toEqual([
      { threadId: liveThread, worktreeId: occupiedId, provider: "codex", status: "idle" },
      { threadId: nextThread, worktreeId: freeId, provider: "claude-code", status: "starting" },
    ]);
  });
});

function envelope(event: RuntimeEvent): RuntimeEventEnvelope {
  return {
    protocolVersion: 1,
    sequence: 1,
    eventId: EventId.parse("00000000-0000-4000-8000-000000000410"),
    occurredAt: "2026-09-23T12:00:00.000Z",
    event,
  };
}

describe("terminal cwd", () => {
  it("pins a terminal to the worktree root and its subdirectories", () => {
    expect(decide(projection("/repo/tree"), terminalCreate("/repo/tree"))).toMatchObject([
      { type: "terminal.create.requested", cwd: "/repo/tree" },
    ]);
    expect(decide(projection("/repo/tree"), terminalCreate("src/pkg"))).toMatchObject([
      { type: "terminal.create.requested", cwd: "/repo/tree/src/pkg" },
    ]);
    expect(decide(projection("C:/Work/Tree"), terminalCreate("src"))).toMatchObject([
      { type: "terminal.create.requested", cwd: "C:\\Work\\Tree\\src" },
    ]);
  });

  it("rejects cwd values that leave the worktree", () => {
    expect(() => decide(projection("/repo/tree"), terminalCreate("/etc/passwd"))).toThrowError(DomainError);
    expect(() => decide(projection("/repo/tree"), terminalCreate("../outside"))).toThrow(DomainError);
    expect(() => decide(projection("/repo/tree"), terminalCreate("/repo/tree-evil"))).toThrowError(
      expect.objectContaining({ code: "terminal_cwd_rejected" }),
    );
    expect(() => decide(projection("C:/Work/Tree"), terminalCreate("C:../Outside"))).toThrowError(
      expect.objectContaining({ code: "terminal_cwd_rejected" }),
    );
  });
});

describe("project archive", () => {
  const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000403");
  const otherProject = ProjectId.parse("00000000-0000-4000-8000-000000000420");
  const otherWorktree = WorktreeId.parse("00000000-0000-4000-8000-000000000421");

  function withProjects(): RuntimeProjection {
    const base = projection("/repo/tree");
    return {
      ...base,
      projects: [
        { projectId, path: "/repo", name: "repo" },
        { projectId: otherProject, path: "/other", name: "other" },
      ],
      worktrees: [
        ...base.worktrees,
        { worktreeId: otherWorktree, projectId: otherProject, path: "/other", branch: "main", status: "ready" },
      ],
    };
  }

  it("forgets the project's worktrees, then the project, and leaves other projects alone", () => {
    expect(decide(withProjects(), { type: "project.archive", projectId })).toEqual([
      { type: "worktree.archived", worktreeId },
      { type: "project.archived", projectId },
    ]);
  });

  it("rejects while an agent, a terminal, or a worktree setup is still running there", () => {
    const base = withProjects();
    const running: RuntimeProjection = {
      ...base,
      terminals: [{ terminalId, worktreeId, title: "shell", status: "running", lastSequence: 0 }],
    };
    const working: RuntimeProjection = {
      ...base,
      threads: [
        {
          threadId: ThreadId.parse("00000000-0000-4000-8000-000000000422"),
          worktreeId,
          provider: "codex",
          status: "idle",
          capabilities: {},
        },
      ],
    };
    const creating: RuntimeProjection = {
      ...base,
      worktrees: base.worktrees.map((worktree) => ({ ...worktree, status: "creating" as const })),
    };
    for (const state of [running, working, creating]) {
      expect(() => decide(state, { type: "project.archive", projectId })).toThrowError(
        expect.objectContaining({ code: "unsupported_command" }),
      );
    }
    const stopped: RuntimeProjection = {
      ...running,
      terminals: [{ terminalId, worktreeId, title: "shell", status: "exited", lastSequence: 0 }],
    };
    expect(decide(stopped, { type: "project.archive", projectId }).at(-1)).toEqual({
      type: "project.archived",
      projectId,
    });
  });
});
describe("session delete", () => {
  const sessionId = SessionId.parse("00000000-0000-4000-8000-000000000410");
  const agentTerminal = TerminalId.parse("00000000-0000-4000-8000-000000000411");
  const drawerShell = TerminalId.parse("00000000-0000-4000-8000-000000000412");
  const otherShell = TerminalId.parse("00000000-0000-4000-8000-000000000416");
  const chatThread = ThreadId.parse("00000000-0000-4000-8000-000000000413");
  const legacyThread = ThreadId.parse("00000000-0000-4000-8000-000000000414");

  function populated(): RuntimeProjection {
    const base = projection("/repo/tree");
    return {
      ...base,
      terminals: [
        {
          terminalId: agentTerminal,
          worktreeId,
          title: "Cursor",
          status: "exited",
          lastSequence: 3,
          kind: "agent",
          agent: { provider: "cursor-agent" },
          sessionId,
        },
        { terminalId: drawerShell, worktreeId, title: "shell", status: "running", lastSequence: 0, sessionId },
        { terminalId: otherShell, worktreeId, title: "shell", status: "running", lastSequence: 0 },
      ],
      threads: [
        { threadId: chatThread, worktreeId, provider: "cursor-agent", status: "idle", capabilities: {}, sessionId },
        { threadId: legacyThread, worktreeId, provider: "codex", status: "stopped", capabilities: {} },
      ],
      messages: [
        { messageId: "m1", threadId: chatThread, role: "user", text: "hi" },
        { messageId: "m2", threadId: legacyThread, role: "user", text: "old" },
      ],
      activities: [{ activityId: "a1", threadId: chatThread, kind: "command", title: "npm test", status: "completed" }],
      requests: [{ requestId: "r1", threadId: chatThread, kind: "approval", payload: {} }],
      attention: [{ id: "thread-request:r1", kind: "approval", title: "Agent approval required" }],
    };
  }

  function apply(state: RuntimeProjection, event: RuntimeEvent): RuntimeProjection {
    const envelope: RuntimeEventEnvelope = {
      protocolVersion: 1,
      sequence: state.lastSequence + 1,
      eventId: EventId.parse("00000000-0000-4000-8000-000000000415"),
      occurredAt: "2026-10-20T10:00:00.000Z",
      event,
    };
    return projectEvent(state, envelope);
  }

  it("removes the session's terminals, threads, and their history, and nothing else", () => {
    const state = populated();
    const decisions = decide(state, { type: "session.delete", sessionId });
    expect(decisions).toEqual([
      { type: "session.deleted", sessionId, terminalIds: [agentTerminal, drawerShell], threadIds: [chatThread] },
    ]);
    const next = apply(state, decisions[0] as RuntimeEvent);
    expect(next.terminals.map((terminal) => terminal.terminalId)).toEqual([otherShell]);
    expect(next.threads.map((thread) => thread.threadId)).toEqual([legacyThread]);
    expect(next.messages?.map((message) => message.messageId)).toEqual(["m2"]);
    expect(next.activities).toEqual([]);
    expect(next.requests).toEqual([]);
    expect(next.attention).toEqual([]);
  });

  it("treats a record from before sessions existed as its own session", () => {
    expect(decide(populated(), { type: "session.delete", sessionId: SessionId.parse(legacyThread) })).toEqual([
      { type: "session.deleted", sessionId: legacyThread, terminalIds: [], threadIds: [legacyThread] },
    ]);
  });

  it("rejects an unknown session", () => {
    expect(() =>
      decide(populated(), {
        type: "session.delete",
        sessionId: SessionId.parse("00000000-0000-4000-8000-000000000499"),
      }),
    ).toThrowError(expect.objectContaining({ code: "session_missing" }));
  });
});

describe("permission mode changes", () => {
  const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000420");

  function withThread(permissionSwitch?: "in-session" | "unsupported"): RuntimeProjection {
    return {
      ...projection("/work/tree"),
      threads: [
        {
          threadId,
          worktreeId,
          provider: "droid",
          status: "idle",
          permissionMode: "full-access",
          capabilities: permissionSwitch ? { permissionSwitch } : {},
        },
      ],
    };
  }

  function send(permissionMode?: "full-access" | "supervised"): RuntimeCommand {
    return { type: "thread.send", threadId, text: "next", ...(permissionMode ? { permissionMode } : {}) };
  }

  it("records a new mode for providers that can switch, and the projection follows it", () => {
    const state = withThread("in-session");
    const events = decide(state, send("supervised"));
    expect(events).toEqual([{ type: "thread.send.requested", threadId, text: "next", permissionMode: "supervised" }]);
    const [first] = events;
    if (!first) throw new Error("expected an event");
    expect(projectEvent(state, envelope(first)).threads[0]?.permissionMode).toBe("supervised");
  });

  it("drops an unchanged mode and rejects a change the provider cannot make", () => {
    expect(decide(withThread("unsupported"), send("full-access"))).toEqual([
      { type: "thread.send.requested", threadId, text: "next" },
    ]);
    // Grok Build's chat saved without a level never ran with full access, so picking it is a change.
    const state = withThread("in-session");
    const threads = state.threads.map(({ permissionMode: _none, ...thread }) => ({
      ...thread,
      provider: "cursor-agent",
    }));
    expect(decide({ ...state, threads }, send("full-access"))).toEqual([
      { type: "thread.send.requested", threadId, text: "next", permissionMode: "full-access" },
    ]);
    expect(() => decide(withThread("unsupported"), send("supervised"))).toThrow(DomainError);
    expect(() => decide(withThread(), send("supervised"))).toThrow(/keeps its permission mode/u);
  });
});

describe("queued messages", () => {
  const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000430");
  const turnId = "00000000-0000-4000-8000-000000000431";

  function withThread(status: "idle" | "working" | "waiting" | "stopped"): RuntimeProjection {
    return {
      ...projection("/work/tree"),
      threads: [{ threadId, worktreeId, provider: "codex", status, activeTurnId: turnId, capabilities: {} }],
    } as RuntimeProjection;
  }

  function next(state: RuntimeProjection, event: RuntimeEvent): RuntimeProjection {
    return projectEvent(state, { ...envelope(event), sequence: state.lastSequence + 1 });
  }

  function apply(state: RuntimeProjection, command: RuntimeCommand): RuntimeProjection {
    return decide(state, command).reduce(next, state);
  }

  const queue = (queueId: string, text = queueId): RuntimeCommand => ({
    type: "thread.queue",
    queueId,
    threadId,
    text,
  });
  const steer = (queueId: string): RuntimeCommand => ({
    type: "thread.queue",
    queueId,
    threadId,
    text: queueId,
    steer: true,
  });

  it("refuses a fork's chat and rules that together would not fit in one send", () => {
    const state = withThread("working");
    const command = {
      ...queue("q1", "hi"),
      context: "r".repeat(60_000),
      forkContext: "c".repeat(150_000),
    } as RuntimeCommand;
    expect(() => decide(state, command)).toThrow("too long");
    expect(() => decide(state, { ...command, context: "r".repeat(40_000) } as RuntimeCommand)).not.toThrow();
  });

  it("sends at once to an idle agent and marks it working so the next message waits", () => {
    const state = withThread("idle");
    expect(decide(state, queue("q1", "first"))).toEqual([
      { type: "thread.send.requested", threadId, text: "first", queueId: "q1" },
    ]);
    const next = apply(state, queue("q1", "first"));
    expect(next.threads[0]?.status).toBe("working");
    expect(decide(next, queue("q2", "second"))).toEqual([
      { type: "thread.queued", message: { queueId: "q2", threadId, text: "second" } },
    ]);
  });

  it("wakes an ended chat so its queued messages go out, without taking a queue slot", () => {
    let state = withThread("working");
    for (let index = 0; index < 20; index += 1) state = apply(state, queue(`q${index}`));
    const ended = {
      ...state,
      threads: state.threads.map((thread) => ({ ...thread, status: "failed" as const, providerSessionId: "s1" })),
    } as RuntimeProjection;
    expect(decide(ended, { type: "thread.wake", threadId })).toEqual([
      { type: "thread.resume.requested", threadId, cwd: "/work/tree" },
    ]);
    // A 21st message is still refused, so nothing the person sends is dropped.
    expect(() => decide(ended, queue("q20"))).toThrow(/up to 20 queued messages/u);
    // A running chat needs no wake.
    expect(decide(state, { type: "thread.wake", threadId })).toEqual([]);
  });

  it("holds messages while the agent works and sends the oldest when it goes idle", () => {
    let state = apply(apply(withThread("working"), queue("q1")), queue("q2"));
    expect(state.queuedMessages?.map((entry) => entry.queueId)).toEqual(["q1", "q2"]);
    expect(decide(state, queue("q1"))).toEqual([]);
    expect(decide(state, { type: "thread.queue.flush", threadId })).toEqual([]);

    state = apply(state, { type: "thread.status", threadId, status: "idle" });
    expect(decide(state, { type: "thread.queue.flush", threadId })).toEqual([
      { type: "thread.queue.removed", threadId, queueId: "q1" },
      { type: "thread.send.requested", threadId, text: "q1", queueId: "q1" },
    ]);
    state = apply(state, { type: "thread.queue.flush", threadId });
    expect(state.queuedMessages?.map((entry) => entry.queueId)).toEqual(["q2"]);
    expect(state.threads[0]?.status).toBe("working");
  });

  it("removes a queued message, and does nothing for one already gone", () => {
    const state = apply(withThread("working"), queue("q1"));
    const removed = apply(state, { type: "thread.queue.remove", threadId, queueId: "q1" });
    expect(removed.queuedMessages).toEqual([]);
    expect(decide(removed, { type: "thread.queue.remove", threadId, queueId: "q1" })).toEqual([]);
  });

  it("steers by moving a message to the front and interrupting the current turn", () => {
    const state = apply(apply(withThread("working"), queue("q1")), queue("q2"));
    const events = decide(state, { type: "thread.steer", threadId, queueId: "q2" });
    expect(events.slice(1)).toEqual([
      { type: "thread.queue.prioritized", threadId, queueId: "q2" },
      { type: "thread.interrupt.requested", threadId, turnId, steer: true },
    ]);
    // The message is marked as steered, so the chat can say so once it is sent.
    expect(events[0]).toMatchObject({ type: "thread.queued", message: { queueId: "q2", steered: true } });
    const steered = apply(state, { type: "thread.steer", threadId, queueId: "q2" });
    expect(steered.queuedMessages?.map((entry) => entry.queueId)).toEqual(["q2", "q1"]);
    expect(steered.queuedMessages?.[0]?.steered).toBe(true);
  });

  it("steers a message sent with steer while the agent works", () => {
    const state = apply(withThread("working"), queue("q1"));
    const events = decide(state, steer("q2"));
    expect(events.map((event) => event.type)).toEqual([
      "thread.queued",
      "thread.queue.prioritized",
      "thread.interrupt.requested",
    ]);
    expect(events[2]).toEqual({ type: "thread.interrupt.requested", threadId, turnId, steer: true });
    const steered = apply(state, steer("q2"));
    expect(steered.queuedMessages?.map((entry) => entry.queueId)).toEqual(["q2", "q1"]);
  });

  it("queues a steer message while the agent waits on an answer", () => {
    const waiting = apply(withThread("waiting"), {
      type: "thread.request",
      request: { requestId: "r1", threadId, kind: "approval", payload: {} },
    });
    expect(decide(waiting, steer("q1")).map((event) => event.type)).toEqual(["thread.queued"]);
  });

  it("sends a steer into the running turn of an agent that takes messages mid-turn", () => {
    const base = withThread("working");
    const native: RuntimeProjection = {
      ...base,
      threads: base.threads.map((entry) => ({ ...entry, capabilities: { steering: "native" as const } })),
    };
    expect(decide(native, steer("q1"))).toEqual([
      { type: "thread.send.requested", threadId, text: "q1", steer: true, steered: true, queueId: "q1" },
    ]);
    const queued = apply(native, queue("q2"));
    expect(decide(queued, { type: "thread.steer", threadId, queueId: "q2" })).toEqual([
      { type: "thread.queue.removed", threadId, queueId: "q2" },
      { type: "thread.send.requested", threadId, text: "q2", steer: true, steered: true, queueId: "q2" },
    ]);
  });

  it("steers an idle agent by sending the message straight away", () => {
    const working = apply(withThread("working"), queue("q1"));
    const idle = apply(working, { type: "thread.status", threadId, status: "idle" });
    expect(decide(idle, { type: "thread.steer", threadId, queueId: "q1" })).toEqual([
      { type: "thread.queue.removed", threadId, queueId: "q1" },
      { type: "thread.send.requested", threadId, text: "q1", queueId: "q1" },
    ]);
  });

  it("will not steer past an open request or a message that is gone", () => {
    const waiting = apply(apply(withThread("waiting"), queue("q1")), {
      type: "thread.request",
      request: { requestId: "r1", threadId, kind: "approval", payload: {} },
    });
    expect(decide(waiting, { type: "thread.queue.flush", threadId })).toEqual([]);
    expect(() => decide(waiting, { type: "thread.steer", threadId, queueId: "q1" })).toThrow(/Answer the agent/u);
    expect(() => decide(waiting, { type: "thread.steer", threadId, queueId: "q9" })).toThrow(/no longer queued/u);
  });

  it("ignores a late waiting status once the request it was for is gone", () => {
    const asked = apply(withThread("working"), {
      type: "thread.request",
      request: { requestId: "r1", threadId, kind: "approval", payload: {} },
    });
    expect(decide(asked, { type: "thread.status", threadId, status: "waiting" })).toEqual([
      { type: "thread.status.changed", threadId, status: "waiting" },
    ]);
    // The agent exits right after asking: the turn ends before the reactor's "waiting" lands.
    const stopped = apply(asked, { type: "thread.status", threadId, status: "stopped" });
    expect(decide(stopped, { type: "thread.status", threadId, status: "waiting" })).toEqual([]);
  });

  it("closes the agent's open requests when its turn or session ends, so queued messages go out", () => {
    const otherThreadId = ThreadId.parse("00000000-0000-4000-8000-000000000433");
    const base = withThread("waiting");
    let waiting: RuntimeProjection = {
      ...base,
      threads: [
        ...base.threads,
        { threadId: otherThreadId, worktreeId, provider: "codex", status: "waiting", capabilities: {} },
      ],
    } as RuntimeProjection;
    waiting = apply(waiting, queue("q1"));
    waiting = apply(waiting, {
      type: "thread.request",
      request: { requestId: "r1", threadId, kind: "approval", payload: {} },
    });
    waiting = apply(waiting, {
      type: "thread.request",
      request: { requestId: "r2", threadId: otherThreadId, kind: "user-input", payload: {} },
    });

    for (const status of ["idle", "stopped", "failed", "starting"] as const) {
      expect(decide(waiting, { type: "thread.status", threadId, status })).toEqual([
        { type: "thread.request.resolved", threadId, requestId: "r1" },
        { type: "thread.status.changed", threadId, status },
      ]);
      const ended = apply(waiting, { type: "thread.status", threadId, status });
      expect(ended.requests?.map((request) => request.requestId)).toEqual(["r2"]);
      expect(ended.attention.map((item) => item.id)).toEqual(["thread-request:r2"]);
      expect(() =>
        decide(ended, { type: "thread.respond", threadId, requestId: "r1", decision: { approved: true } }),
      ).toThrow(/does not exist/u);
    }

    // A request is answered only through its own chat: a peer may name a chat it can use and another one's request.
    for (const answer of [
      { type: "thread.respond", threadId, requestId: "r2", decision: { approved: true } },
      { type: "thread.user-input", threadId, requestId: "r2", answers: {} },
    ] as const)
      expect(() => decide(waiting, answer), answer.type).toThrow(/does not exist/u);

    const idle = apply(waiting, { type: "thread.status", threadId, status: "idle" });
    expect(decide(idle, { type: "thread.queue.flush", threadId })).toEqual([
      { type: "thread.queue.removed", threadId, queueId: "q1" },
      { type: "thread.send.requested", threadId, text: "q1", queueId: "q1" },
    ]);
  });

  it("keeps open requests while the turn is still paused on them", () => {
    const waiting = apply(withThread("waiting"), {
      type: "thread.request",
      request: { requestId: "r1", threadId, kind: "approval", payload: {} },
    });
    for (const status of ["waiting", "working"] as const) {
      expect(decide(waiting, { type: "thread.status", threadId, status })).toEqual([
        { type: "thread.status.changed", threadId, status },
      ]);
    }
  });

  it("knows a chat is compacting from the moment it is sent, without making it recent", () => {
    const state = withThread("idle");
    const before = state.threads[0]?.updatedAt;
    const compacting = apply(state, { type: "thread.send", threadId, text: "/compact" });
    expect(compacting.threads[0]).toMatchObject({ status: "working", compactSent: true });
    expect(compacting.threads[0]?.updatedAt).toBe(before);
    const ready = next(compacting, { type: "thread.status.changed", threadId, status: "idle" });
    expect(ready.threads[0]?.compactSent).toBe(true);
    expect(apply(ready, { type: "thread.send", threadId, text: "Go on" }).threads[0]).not.toHaveProperty("compactSent");
  });

  it("drops an idle compact when the chat moved on after ZLI looked", () => {
    const compact: RuntimeCommand = { ...queue("c1", "/compact"), ifIdleSince: "u1" } as RuntimeCommand;
    const used = (status: "idle" | "working" | "stopped", usageId = "u1"): RuntimeProjection => ({
      ...withThread(status),
      usage: [{ usageId, threadId, turnId: "t1", provider: "codex", usage: { contextTokens: 300_000 } }],
    });
    expect(decide(used("idle"), compact).length).toBeGreaterThan(0);
    expect(decide(used("working"), compact)).toEqual([]);
    expect(decide(used("stopped"), compact)).toEqual([]);
    expect(decide(used("idle", "u2"), compact)).toEqual([]);
    expect(decide({ ...used("idle"), queuedMessages: [{ queueId: "q", threadId, text: "hi" }] }, compact)).toEqual([]);
  });

  it("rejects messages for an ended agent, past the queue limit, or with a mode the agent cannot take", () => {
    expect(() => decide(withThread("stopped"), queue("q1"))).toThrow(/has ended/u);
    let state = withThread("working");
    for (let index = 0; index < 20; index += 1) state = apply(state, queue(`q${index}`));
    expect(() => decide(state, queue("q20"))).toThrow(/up to 20/u);
    expect(() =>
      decide(withThread("working"), {
        type: "thread.queue",
        queueId: "q1",
        threadId,
        text: "x",
        permissionMode: "supervised",
      }),
    ).toThrow(/keeps its permission mode/u);
  });

  it("drops the queue with the session", () => {
    const state = apply(withThread("working"), queue("q1"));
    const sessionId = SessionId.parse("00000000-0000-4000-8000-000000000432");
    const deleted = next(state, { type: "session.deleted", sessionId, terminalIds: [], threadIds: [threadId] });
    expect(deleted.queuedMessages).toEqual([]);
  });
});

describe("shown pages and images", () => {
  const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000450");
  const shownAt = "2026-11-29T10:00:00.000Z";

  function withTurn(open: boolean): RuntimeProjection {
    return {
      ...projection("/work/tree"),
      threads: [{ threadId, worktreeId, provider: "claude-code", status: open ? "working" : "idle", capabilities: {} }],
      turns: [
        { threadId, turnId: "turn-1", startedAt: shownAt, completedAt: shownAt, status: "completed" },
        ...(open ? [{ threadId, turnId: "turn-2", startedAt: shownAt }] : []),
      ],
    } as RuntimeProjection;
  }

  const page = (): RuntimeCommand => ({
    type: "thread.show",
    threadId,
    messageId: "shown-1",
    visual: { kind: "html", title: "Card", html: "<p>hi</p>", shownAt },
  });

  it("adds the page as an assistant message of the running turn, apart from the reply text", () => {
    const events = decide(withTurn(true), page());
    expect(events).toEqual([
      {
        type: "thread.message.appended",
        message: {
          messageId: "shown-1",
          threadId,
          role: "assistant",
          text: "",
          turnId: "turn-2",
          visual: { kind: "html", title: "Card", html: "<p>hi</p>", shownAt },
        },
      },
    ]);
    const state = projectEvent(withTurn(true), envelope(events[0] as RuntimeEvent));
    expect(state.messages?.[0]?.visual?.kind).toBe("html");
  });

  it("puts a page shown between turns at the end of the chat", () => {
    const [event] = decide(withTurn(false), page());
    expect(event?.type === "thread.message.appended" && event.message.turnId).toBeUndefined();
  });

  it("keeps a stored image as the message's attachment and refuses a file on anything else", () => {
    const image = { name: "logo.png", mimeType: "image/png" as const, path: "/data/attachments/x/logo.png" };
    const [event] = decide(withTurn(true), {
      type: "thread.show",
      threadId,
      messageId: "shown-2",
      visual: { kind: "image", caption: "Logo", shownAt },
      image,
    });
    expect(event?.type === "thread.message.appended" && event.message.attachments).toEqual([image]);
    expect(() =>
      decide(withTurn(true), { type: "thread.show", threadId, messageId: "m", visual: { kind: "image", shownAt } }),
    ).toThrow("An image needs its file.");
    expect(() => decide(withTurn(true), { ...page(), image } as RuntimeCommand)).toThrow(
      "Only an image can carry a file.",
    );
    expect(() =>
      decide(withTurn(true), {
        type: "thread.show",
        threadId,
        messageId: "m",
        visual: { kind: "image", shownAt },
        image: { name: "logo.png", mimeType: "image/png", dataBase64: "iVBORw0KGgo=" },
      }),
    ).toThrow("Attachments must be stored before sending.");
  });

  it("rejects a page for an unknown thread", () => {
    expect(() => decide(projection("/work/tree"), page())).toThrow(DomainError);
  });
});

describe("turn usage", () => {
  const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000440");

  function withThread(): RuntimeProjection {
    return {
      ...projection("/work/tree"),
      threads: [{ threadId, worktreeId, provider: "claude-code", status: "working", capabilities: {}, model: "opus" }],
    } as RuntimeProjection;
  }

  function apply(state: RuntimeProjection, command: RuntimeCommand): RuntimeProjection {
    return decide(state, command).reduce(
      (current, event) => projectEvent(current, { ...envelope(event), sequence: current.lastSequence + 1 }),
      state,
    );
  }

  const usage = (outputTokens: number): RuntimeCommand => ({
    type: "thread.usage",
    threadId,
    turnId: "turn-1",
    usage: { inputTokens: 100, outputTokens },
  });

  it("records the thread's provider, project, and model, and replaces the turn's earlier report", () => {
    let state = apply(withThread(), usage(10));
    expect(decide(state, usage(10))).toEqual([]);
    state = apply(state, usage(25));
    expect(state.usage).toEqual([
      {
        usageId: `${threadId}:turn-1`,
        threadId,
        turnId: "turn-1",
        provider: "claude-code",
        projectId: "00000000-0000-4000-8000-000000000403",
        model: "opus",
        recordedAt: "2026-09-23T12:00:00.000Z",
        usage: { inputTokens: 100, outputTokens: 25 },
      },
    ]);
  });

  it("keeps usage after the session is deleted", () => {
    const state = apply(apply(withThread(), usage(10)), {
      type: "session.delete",
      sessionId: SessionId.parse(threadId),
    });
    expect(state.threads).toEqual([]);
    expect(state.usage).toHaveLength(1);
  });

  it("rejects usage for an unknown thread", () => {
    expect(() => decide(projection("/work/tree"), usage(10))).toThrow(DomainError);
  });
});

describe("agent trust", () => {
  const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000404");
  const state: RuntimeProjection = {
    ...projection("/work/app"),
    projects: [{ projectId, path: "/work/app", name: "app" }],
  };

  it("records that the person let agents work in a project, and refuses an unknown project", () => {
    expect(decide(state, { type: "project.agents", projectId, trusted: true })).toEqual([
      { type: "project.agents.changed", projectId, trusted: true },
    ]);
    expect(() =>
      decide(state, {
        type: "project.agents",
        projectId: ProjectId.parse("00000000-0000-4000-8000-000000000405"),
        trusted: true,
      }),
    ).toThrow(DomainError);
  });
});

describe("projects without Git", () => {
  const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000403");
  const plain = (git: boolean | undefined): RuntimeProjection => ({
    ...projection("/work/app"),
    worktrees: [],
    projects: [{ projectId, path: "/work/app", name: "app", ...(git === undefined ? {} : { git }) }],
  });
  const create: RuntimeCommand = {
    type: "worktree.create",
    worktreeId,
    projectId,
    path: "/work/app-worktrees/feature",
    workspaceRoot: "/work/app-worktrees",
    branch: "feature",
  };

  it("records whether the folder is a Git repository", () => {
    expect(decide(plain(undefined), { type: "project.git", projectId, git: false })).toEqual([
      { type: "project.git.changed", projectId, git: false },
    ]);
  });

  it("renames a project", () => {
    expect(decide(plain(undefined), { type: "project.rename", projectId, name: "Shop" })).toEqual([
      { type: "project.renamed", projectId, name: "Shop" },
    ]);
  });

  it("refuses a new worktree for a folder that is not a Git repository", () => {
    expect(() => decide(plain(false), create)).toThrow(/not a Git repository/u);
    expect(decide(plain(undefined), create)[0]?.type).toBe("worktree.create.requested");
  });
});

describe("worktree Metro port", () => {
  const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000406");
  const firstId = WorktreeId.parse("00000000-0000-4000-8000-000000000407");
  const secondId = WorktreeId.parse("00000000-0000-4000-8000-000000000408");
  let sequence = 0;
  const state = (): RuntimeProjection => ({
    ...projection("/work/app"),
    worktrees: [],
    projects: [{ projectId, path: "/work/app", name: "app" }],
  });
  const create = (id: WorktreeId, branch: string): RuntimeCommand => ({
    type: "worktree.create",
    worktreeId: id,
    projectId,
    path: `/work/app-worktrees/${branch}`,
    workspaceRoot: "/work/app-worktrees",
    branch,
  });
  const fold = (current: RuntimeProjection, events: RuntimeEvent[]): RuntimeProjection =>
    events.reduce(
      (folded, event) =>
        projectEvent(folded, {
          protocolVersion: 1,
          sequence: folded.lastSequence + 1,
          eventId: EventId.parse(`00000000-0000-4000-8000-${String(900 + ++sequence).padStart(12, "0")}`),
          occurredAt: "2026-10-28T10:00:00.000Z",
          event,
        }),
      current,
    );

  it("pins each worktree's port at creation, and removal of an older one never moves it", () => {
    let current = state();
    const first = decide(current, create(firstId, "one"))[0];
    if (first?.type !== "worktree.create.requested") throw new Error("expected worktree.create.requested");
    const firstPort = first.worktree.metroPort as number;
    expect(firstPort).toBeGreaterThanOrEqual(METRO_BAND.first);
    expect(firstPort).toBeLessThan(METRO_BAND.first + METRO_BAND.size);
    current = fold(current, [first]);

    const second = decide(current, create(secondId, "two"))[0];
    if (second?.type !== "worktree.create.requested") throw new Error("expected worktree.create.requested");
    const secondPort = second.worktree.metroPort as number;
    expect(secondPort).not.toBe(firstPort);
    current = fold(current, [second]);
    expect(metroPortFor(secondId, current.worktrees)).toBe(secondPort);

    current = fold(current, decide(current, { type: "worktree.removed", worktreeId: firstId }));
    expect(current.worktrees.map((worktree) => worktree.worktreeId)).toEqual([secondId]);
    expect(metroPortFor(secondId, current.worktrees)).toBe(secondPort);
  });

  it("pins a port for an imported worktree but not for the checkout", () => {
    const current = state();
    const imported = decide(current, {
      type: "worktree.import",
      worktreeId: firstId,
      projectId,
      path: "/work/app-worktrees/one",
      branch: "one",
    })[0];
    if (imported?.type !== "worktree.imported") throw new Error("expected worktree.imported");
    expect(imported.worktree.metroPort).toBeGreaterThanOrEqual(METRO_BAND.first);

    const checkout = decide(current, {
      type: "worktree.import",
      worktreeId: secondId,
      projectId,
      path: "/work/app",
      branch: "main",
      kind: "checkout",
    })[0];
    if (checkout?.type !== "worktree.imported") throw new Error("expected worktree.imported");
    expect(checkout.worktree.metroPort).toBeUndefined();
    expect(metroPortFor(secondId, [checkout.worktree])).toBe(8081);
  });
});

describe("worktree folder", () => {
  const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000409");
  const movedId = WorktreeId.parse("00000000-0000-4000-8000-000000000410");
  const newId = WorktreeId.parse("00000000-0000-4000-8000-000000000411");
  const withWorktrees = (...worktrees: RuntimeProjection["worktrees"]): RuntimeProjection => ({
    ...projection("/work/app"),
    worktrees,
    projects: [{ projectId, path: "/work/app", name: "app" }],
  });
  const createMain: RuntimeCommand = {
    type: "worktree.create",
    worktreeId: newId,
    projectId,
    path: "D:\\work\\app-worktrees/main",
    workspaceRoot: "D:\\work\\app-worktrees",
    branch: "main",
    checkoutExistingBranch: true,
  };
  const pathOf = (state: RuntimeProjection) => {
    const event = decide(state, createMain)[0];
    if (event?.type !== "worktree.create.requested") throw new Error("expected worktree.create.requested");
    return event.worktree.path;
  };

  it("picks a free folder when the branch's folder already holds a worktree on another branch", () => {
    const moved = {
      worktreeId: movedId,
      projectId,
      path: "D:/work/app-worktrees/main",
      branch: "fix/other",
      status: "ready" as const,
    };
    expect(pathOf(withWorktrees(moved))).toBe("D:\\work\\app-worktrees/main-2");
    const taken2 = { ...moved, worktreeId: worktreeId, path: "D:\\work\\app-worktrees\\MAIN-2" };
    expect(pathOf(withWorktrees(moved, taken2))).toBe("D:\\work\\app-worktrees/main-3");
  });

  it("reuses the folder of a worktree whose creation failed, since no folder was made", () => {
    const failed = {
      worktreeId: movedId,
      projectId,
      path: "D:\\work\\app-worktrees/main",
      branch: "main",
      status: "failed" as const,
    };
    expect(pathOf(withWorktrees(failed))).toBe("D:\\work\\app-worktrees/main");
  });
});

describe("agent names", () => {
  const otherWorktree = WorktreeId.parse("00000000-0000-4000-8000-000000000431");
  const firstThread = ThreadId.parse("00000000-0000-4000-8000-000000000432");
  const secondThread = ThreadId.parse("00000000-0000-4000-8000-000000000433");
  const agentTerminal = TerminalId.parse("00000000-0000-4000-8000-000000000434");
  let sequence = 0;
  const fold = (state: RuntimeProjection, events: RuntimeEvent[]) =>
    events.reduce(
      (current, event) =>
        projectEvent(current, {
          protocolVersion: 1,
          sequence: current.lastSequence + 1,
          eventId: EventId.parse(`00000000-0000-4000-8000-${String(500 + ++sequence).padStart(12, "0")}`),
          occurredAt: "2026-10-28T10:00:00.000Z",
          event,
        }),
      state,
    );
  const twoProjects = (): RuntimeProjection => {
    const base = projection("/repo/tree");
    return {
      ...base,
      worktrees: [
        ...base.worktrees,
        {
          worktreeId: otherWorktree,
          projectId: ProjectId.parse("00000000-0000-4000-8000-000000000435"),
          path: "/other",
          branch: "main",
          status: "ready",
        },
      ],
    };
  };
  const start = (
    threadId: ThreadId,
    name: string,
    onWorktree = worktreeId,
  ): Extract<RuntimeCommand, { type: "thread.start" }> => ({
    type: "thread.start",
    threadId,
    worktreeId: onWorktree,
    provider: "codex",
    cwd: "/repo/tree",
    shareWorktree: true,
    name,
  });

  it("names agents at start and keeps names unique within a project only", () => {
    let state = fold(twoProjects(), decide(twoProjects(), start(firstThread, "Bob")));
    expect(state.threads[0]).toMatchObject({ threadId: firstThread, name: "Bob" });
    expect(() => decide(state, start(secondThread, "bob"))).toThrow(
      "Another agent in this project is already called bob. Pick a different name.",
    );
    expect(() =>
      decide(state, {
        ...terminalCreate("/repo/tree"),
        terminalId: agentTerminal,
        agent: { provider: "codex" },
        name: " BOB ",
      }),
    ).toThrow(DomainError);
    state = fold(state, decide(state, start(secondThread, "Bob", otherWorktree)));
    expect(state.threads.map((thread) => thread.name)).toEqual(["Bob", "Bob"]);
  });

  it("frees a name once its agent stops", () => {
    let state = fold(twoProjects(), decide(twoProjects(), start(firstThread, "Bob")));
    state = fold(state, [{ type: "thread.status.changed", threadId: firstThread, status: "stopped" }]);
    expect(decide(state, start(secondThread, "Bob"))).toMatchObject([{ thread: { name: "Bob" } }]);
  });

  it("resumes a stopped agent without its name when another agent took it", () => {
    let state = fold(twoProjects(), decide(twoProjects(), start(firstThread, "Bob")));
    state = fold(state, [
      { type: "thread.provider-session.recorded", threadId: firstThread, providerSessionId: "session-1" },
      { type: "thread.status.changed", threadId: firstThread, status: "stopped" },
    ]);
    const queue: RuntimeCommand = { type: "thread.queue", queueId: "q1", threadId: firstThread, text: "back" };
    expect(decide(state, queue).map((event) => event.type)).toEqual(["thread.queued", "thread.resume.requested"]);
    state = fold(state, decide(state, start(secondThread, "bob")));
    state = fold(state, decide(state, queue));
    expect(state.threads.map((thread) => thread.name)).toEqual([undefined, "bob"]);
  });

  it("records the model an agent switched to on its own, and clears it when it switches back", () => {
    let state = fold(twoProjects(), decide(twoProjects(), start(firstThread, "Bob")));
    const served = (servedModel?: string): RuntimeCommand => ({
      type: "thread.served-model",
      threadId: firstThread,
      ...(servedModel ? { servedModel } : {}),
    });
    expect(decide(state, served())).toEqual([]);
    state = fold(state, decide(state, served("glm-5.3")));
    expect(state.threads[0]?.servedModel).toBe("glm-5.3");
    expect(decide(state, served("glm-5.3"))).toEqual([]);
    state = fold(state, decide(state, served()));
    expect(state.threads[0]).not.toHaveProperty("servedModel");
  });

  it("keeps a usage limit stop until the agent runs again, with auto-resume the person set", () => {
    let state = fold(twoProjects(), decide(twoProjects(), start(firstThread, "Bob")));
    const resetsAt = "2026-10-28T15:00:00.000Z";
    const limitResume: RuntimeCommand = { type: "thread.limit.resume", threadId: firstThread, autoResume: true };
    expect(decide(state, limitResume)).toEqual([]);
    state = fold(state, [
      { type: "thread.provider-session.recorded", threadId: firstThread, providerSessionId: "session-1" },
      ...decide(state, {
        type: "thread.status",
        threadId: firstThread,
        status: "failed",
        errorMessage: "You've hit your limit",
        usageLimit: { resetsAt },
      }),
    ]);
    state = fold(state, decide(state, limitResume));
    expect(state.threads[0]?.usageLimit).toEqual({ resetsAt, autoResume: true });
    expect(decide(state, limitResume)).toEqual([]);
    // ZLI restarting marks the chat stopped; the limit and the person's choice stay.
    state = fold(state, [{ type: "thread.status.changed", threadId: firstThread, status: "stopped" }]);
    expect(state.threads[0]?.usageLimit).toEqual({ resetsAt, autoResume: true });
    state = fold(state, decide(state, { type: "thread.queue", queueId: "q1", threadId: firstThread, text: "go" }));
    expect(state.threads[0]?.usageLimit).toBeUndefined();
  });

  it("renames and clears the name of a chat or terminal agent", () => {
    let state = fold(twoProjects(), decide(twoProjects(), start(firstThread, "Bob")));
    state = fold(
      state,
      decide(state, { ...terminalCreate("/repo/tree"), terminalId: agentTerminal, agent: { provider: "claude-code" } }),
    );
    expect(() => decide(state, { type: "terminal.rename", terminalId: agentTerminal, name: "Bob" })).toThrow(
      "already called Bob",
    );
    state = fold(state, decide(state, { type: "terminal.rename", terminalId: agentTerminal, name: "John" }));
    state = fold(state, decide(state, { type: "thread.rename", threadId: firstThread, name: "bob" }));
    expect(state.threads[0]?.name).toBe("bob");
    expect(state.terminals[0]).toMatchObject({ name: "John", updatedAt: "2026-10-28T10:00:00.000Z" });
    state = fold(state, decide(state, { type: "thread.rename", threadId: firstThread, name: null }));
    expect(state.threads[0]).not.toHaveProperty("name");
  });

  it("accepts one handoff of an ended native task on its account, with at most its owner's permissions", () => {
    let state = fold(twoProjects(), decide(twoProjects(), start(firstThread, "Lead")));
    state.activities = [
      {
        threadId: firstThread,
        activityId: "task",
        kind: "tool",
        title: "Task",
        subAgent: "Review",
        originPromptId: "prompt",
        status: "failed",
        detail: "Partial work",
      },
    ];
    const request = {
      ...start(secondThread, "Retry"),
      startedBy: firstThread,
      nativeTaskId: "task",
      permissionMode: "read-only" as const,
    };
    const queuedText = (permissionMode: "read-only" | "full-access") =>
      decide(state, { ...request, permissionMode }).flatMap((event) =>
        event.type === "thread.queued" ? [event.message.text] : [],
      )[0];
    expect(queuedText("full-access")).toContain("Finish the interrupted task");
    expect(queuedText("read-only")).toContain("without changing files");
    const limited = {
      ...state,
      threads: state.threads.map((thread) => ({ ...thread, permissionMode: "supervised" as const })),
    };
    expect(() => decide(limited, { ...request, permissionMode: "full-access" })).toThrow("cannot be continued");
    const running = {
      ...state,
      activities: state.activities.map((step) => ({ ...step, status: "running" as const })),
    };
    expect(() => decide(running, request)).toThrow("cannot be continued");
    const ended = { ...running, threads: running.threads.map((thread) => ({ ...thread, status: "stopped" as const })) };
    expect(decide(ended, request)[0]?.type).toBe("thread.start.requested");
    expect(() => decide(state, { ...request, accountId: "other" })).toThrow("cannot be continued");
    state = fold(state, decide(state, request));
    expect(state.threads[1]).toMatchObject({
      nativeTaskId: "task",
      originPromptId: "prompt",
      permissionMode: "read-only",
    });
    expect(state.queuedMessages?.[0]?.context).toContain("Partial work");
    const another = { ...request, threadId: ThreadId.parse("00000000-0000-4000-8000-000000000499"), name: "Other" };
    expect(() => decide(state, another)).toThrow("already has a ZLI agent");
    const failed = fold(state, [{ type: "thread.status.changed", threadId: secondThread, status: "failed" }]);
    expect(decide(failed, another)[0]?.type).toBe("thread.start.requested");
    const ran = fold(failed, [
      { type: "thread.provider-session.recorded", threadId: secondThread, providerSessionId: "session" },
    ]);
    expect(() => decide(ran, another)).toThrow("already has a ZLI agent");
  });
  it("saves one child report without resuming a limited parent or starting another turn", () => {
    let state = fold(twoProjects(), decide(twoProjects(), start(firstThread, "Lead")));
    state = fold(state, decide(state, { ...start(secondThread, "Child"), startedBy: firstThread }));
    state = fold(
      state,
      decide(state, { type: "thread.status", threadId: firstThread, status: "failed", usageLimit: {} }),
    );
    const report = {
      type: "thread.queue" as const,
      queueId: "report",
      threadId: firstThread,
      fromThreadId: secondThread,
      text: "Review complete",
    };
    const events = decide(state, report);
    expect(events.map((e) => e.type)).toEqual(["thread.a2a.delivered"]);
    state = fold(state, events);
    expect(state.threads[0]?.usageLimit).toEqual({});
    expect(decide(state, { ...report, queueId: "retry" })).toEqual([]);
  });
  it("links a sub-agent to the agent in the same project that started it", () => {
    let state = fold(twoProjects(), decide(twoProjects(), start(firstThread, "Bob")));
    state.messages = [{ threadId: firstThread, messageId: "origin", role: "user", text: "Start a task" }];
    state = fold(state, decide(state, { ...start(secondThread, "John"), startedBy: firstThread }));
    expect(state.threads[1]).toMatchObject({ name: "John", startedBy: firstThread, originPromptId: "origin" });
    const activity = {
      threadId: firstThread,
      activityId: "task",
      title: "Review",
      subAgent: "Review",
      kind: "tool" as const,
      status: "running" as const,
    };
    state = fold(state, decide(state, { type: "thread.activity", activity }));
    state.messages = [
      ...(state.messages ?? []),
      { threadId: firstThread, messageId: "later", role: "user", text: "Next" },
    ];
    state = fold(state, decide(state, { type: "thread.activity", activity: { ...activity, status: "completed" } }));
    expect(state.activities?.[0]).toMatchObject({ originPromptId: "origin", status: "completed" });
    state = fold(
      state,
      decide(state, {
        ...terminalCreate("/repo/tree"),
        terminalId: agentTerminal,
        agent: { provider: "codex" },
        startedBy: secondThread,
      }),
    );
    expect(state.terminals[0]?.startedBy).toBe(secondThread);
    expect(() =>
      decide(state, { ...start(ThreadId.parse("00000000-0000-4000-8000-000000000436"), "Ann"), startedBy: "nobody" }),
    ).toThrow("The agent that started this one does not exist: nobody");
    expect(() =>
      decide(state, {
        ...start(ThreadId.parse("00000000-0000-4000-8000-000000000437"), "Ann", otherWorktree),
        startedBy: firstThread,
      }),
    ).toThrow("A sub-agent has to start in the same project as the agent that started it.");
    expect(() => decide(state, { ...terminalCreate("/repo/tree"), startedBy: firstThread })).toThrow(
      "Only agent terminals can be sub-agents.",
    );
  });

  it("lets an agent join a chat in the same project, and refuses one from another project", () => {
    let state = fold(twoProjects(), decide(twoProjects(), start(firstThread, "Bob")));
    state = fold(state, decide(state, { ...start(secondThread, "Owl"), joins: firstThread }));
    expect(state.threads[1]).toMatchObject({ name: "Owl", joins: firstThread });
    expect(() =>
      decide(state, {
        ...start(ThreadId.parse("00000000-0000-4000-8000-000000000438"), "Ann"),
        joins: ThreadId.parse("00000000-0000-4000-8000-000000000440"),
      }),
    ).toThrow("The chat to join does not exist: 00000000-0000-4000-8000-000000000440");
    expect(() =>
      decide(state, {
        ...start(ThreadId.parse("00000000-0000-4000-8000-000000000439"), "Ann", otherWorktree),
        joins: firstThread,
      }),
    ).toThrow("An agent can only join a chat in the same project.");
  });

  it("only names agent terminals", () => {
    const state = fold(projection("/repo/tree"), decide(projection("/repo/tree"), terminalCreate("/repo/tree")));
    expect(() => decide(state, { type: "terminal.rename", terminalId, name: "Bob" })).toThrow(
      "Only agent terminals take a name.",
    );
    expect(() => decide(projection("/repo/tree"), { ...terminalCreate("/repo/tree"), name: "Bob" })).toThrow(
      "Only agent terminals take a name.",
    );
  });
});
