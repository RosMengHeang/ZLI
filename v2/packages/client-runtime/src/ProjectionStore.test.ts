import { describe, expect, it } from "vitest";

import { ProjectionStore } from "./ProjectionStore.js";

const id = (suffix: string) => `00000000-0000-4000-8000-0000000000${suffix}`;

function projection() {
  return {
    environment: { environmentId: id("01"), label: "Local", protocolVersion: 1, capabilities: {} },
    projects: [],
    worktrees: [],
    threads: [],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 0,
  };
}

function envelope(sequence: number, event: unknown) {
  return {
    protocolVersion: 1,
    sequence,
    eventId: id(String(sequence + 10).padStart(2, "0")),
    occurredAt: "2026-09-21T00:00:00.000Z",
    event,
  };
}

describe("ProjectionStore", () => {
  it("applies agent renames to threads and terminals", () => {
    const store = new ProjectionStore();
    store.replace({
      ...projection(),
      threads: [
        { threadId: id("21"), worktreeId: id("22"), provider: "codex", status: "idle", capabilities: {}, name: "Old" },
      ],
      terminals: [
        {
          terminalId: id("23"),
          worktreeId: id("22"),
          title: "Codex",
          status: "running",
          lastSequence: 0,
          agent: { provider: "codex" },
        },
      ],
    });
    expect(store.apply(envelope(1, { type: "thread.renamed", threadId: id("21") }))).toBe("applied");
    expect(store.apply(envelope(2, { type: "terminal.renamed", terminalId: id("23"), name: "John" }))).toBe("applied");
    expect(store.current()?.threads[0]).not.toHaveProperty("name");
    expect(store.current()?.terminals[0]?.name).toBe("John");
    expect(store.current()?.lastSequence).toBe(2);
  });
  it("offers a suggested message until it is taken back or a message is sent", () => {
    const store = new ProjectionStore();
    const threadId = id("21");
    store.replace({
      ...projection(),
      threads: [{ threadId, worktreeId: id("22"), provider: "codex", status: "idle", capabilities: {} }],
    });
    const suggestion = { id: "s1", text: "run the tests" };
    const offer = { type: "thread.suggestion.changed", threadId, suggestion };
    store.apply(envelope(1, offer));
    expect(store.current()?.threads[0]?.suggestion).toEqual(suggestion);
    store.apply(envelope(2, { type: "thread.suggestion.changed", threadId }));
    expect(store.current()?.threads[0]).not.toHaveProperty("suggestion");
    store.apply(envelope(3, offer));
    expect(store.apply(envelope(4, { type: "thread.send.requested", threadId, text: "hi" }))).toBe("applied");
    expect(store.current()?.threads[0]).not.toHaveProperty("suggestion");
  });
  it("applies terminal activity, and drops it once the terminal stops", () => {
    const store = new ProjectionStore();
    store.replace({
      ...projection(),
      terminals: [
        {
          terminalId: id("23"),
          worktreeId: id("22"),
          title: "Claude",
          status: "running",
          lastSequence: 0,
          kind: "agent",
          agent: { provider: "claude-code" },
        },
      ],
    });
    expect(
      store.apply(envelope(1, { type: "terminal.activity.changed", terminalId: id("23"), activity: "working" })),
    ).toBe("applied");
    expect(store.current()?.terminals[0]?.activity).toBe("working");
    expect(store.apply(envelope(2, { type: "terminal.status.changed", terminalId: id("23"), status: "exited" }))).toBe(
      "applied",
    );
    expect(store.current()?.terminals[0]).not.toHaveProperty("activity");
  });
  it("applies durable worktree, terminal, and review events without losing sequence", () => {
    const store = new ProjectionStore();
    store.replace(projection());
    expect(
      store.apply(
        envelope(1, {
          type: "worktree.create.requested",
          worktree: { worktreeId: id("11"), projectId: id("12"), path: "C:/repo", branch: "feature", status: "queued" },
          workspaceRoot: "C:/work",
          baseRef: "main",
        }),
      ),
    ).toBe("applied");
    expect(store.apply(envelope(2, { type: "worktree.status.changed", worktreeId: id("11"), status: "ready" }))).toBe(
      "applied",
    );
    expect(
      store.apply(
        envelope(3, {
          type: "review.updated",
          review: {
            worktreeId: id("11"),
            baseRef: "main",
            branch: "feature",
            state: "changes",
            files: [],
            conflictFiles: [],
            updatedAt: "2026-09-21T00:00:00.000Z",
          },
        }),
      ),
    ).toBe("applied");
    expect(store.current()?.worktrees[0]?.status).toBe("ready");
    expect(store.current()?.reviews?.[0]?.state).toBe("changes");
    expect(store.current()?.lastSequence).toBe(3);
    expect(store.apply(envelope(4, { type: "worktree.branch.changed", worktreeId: id("11"), branch: "topic" }))).toBe(
      "applied",
    );
    expect(store.current()?.worktrees[0]).toMatchObject({ branch: "topic", status: "ready" });
  });

  it("applies browser tab updates as they arrive, including device viewports", () => {
    const store = new ProjectionStore();
    store.replace(projection());
    const tab = {
      browserTabId: id("21"),
      profileId: id("02"),
      worktreeId: id("11"),
      url: "http://127.0.0.1:5173/",
      title: "Dev",
      active: true,
      status: "idle",
    };
    expect(store.apply(envelope(1, { type: "browser.updated", tab }))).toBe("applied");
    const viewport = { width: 393, height: 852, deviceScaleFactor: 3, mobile: true };
    expect(store.apply(envelope(2, { type: "browser.updated", tab: { ...tab, viewport } }))).toBe("applied");
    expect(store.current()?.browserTabs).toEqual([{ ...tab, viewport }]);
    expect(store.apply(envelope(3, { type: "browser.closed", browserTabId: tab.browserTabId }))).toBe("applied");
    expect(store.current()?.browserTabs).toEqual([]);
    expect(store.current()?.lastSequence).toBe(3);
  });

  it("tells listeners whether a projection was replaced or advanced by one event", () => {
    const store = new ProjectionStore();
    const changes: unknown[] = [];
    store.subscribe((_projection, change) => changes.push(change));
    store.replace(projection());
    const event = envelope(1, { type: "browser.closed", browserTabId: id("21") });
    store.apply(event);

    expect(changes).toEqual([{ kind: "replace" }, { kind: "event", envelope: event }]);
  });

  it("asks for a fresh projection when it missed an event", () => {
    const store = new ProjectionStore();
    store.replace(projection());
    const event = { type: "diagnostics.bundle.requested", destinationPath: "C:/bundle.zip" } as const;
    expect(store.apply(envelope(2, event))).toBe("gap");
    expect(store.current()?.lastSequence).toBe(0);
    expect(store.apply(envelope(1, event))).toBe("applied");
    expect(store.current()?.lastSequence).toBe(1);
  });

  it("follows a chat turn with an approval without asking for a fresh projection", () => {
    const store = new ProjectionStore();
    const threadId = id("31");
    const statuses: string[] = [];
    store.subscribe((next) => {
      const status = next.threads[0]?.status;
      if (status && statuses.at(-1) !== status) statuses.push(status);
    });
    store.replace({
      ...projection(),
      threads: [{ threadId, worktreeId: id("11"), provider: "codex", status: "idle", capabilities: {} }],
    });
    const request = { requestId: "r1", threadId, kind: "approval", payload: { command: "npm test" } };
    const events = [
      { type: "thread.send.requested", threadId, text: "Run the tests", permissionMode: "supervised" },
      { type: "thread.status.changed", threadId, status: "working", turnId: id("41") },
      { type: "thread.request.requested", request },
      { type: "thread.respond.requested", threadId, requestId: "r1", decision: "accept" },
      { type: "thread.request.resolved", threadId, requestId: "r1" },
      { type: "thread.status.changed", threadId, status: "idle" },
    ];
    events.forEach((event, index) => {
      expect(store.apply(envelope(index + 1, event))).toBe("applied");
      if (event.type === "thread.request.requested") {
        expect(store.current()?.requests).toEqual([request]);
        expect(store.current()?.attention.map((item) => item.id)).toEqual(["thread-request:r1"]);
      }
    });
    expect(statuses).toEqual(["idle", "working", "idle"]);
    expect(store.current()?.threads[0]?.permissionMode).toBe("supervised");
    expect(store.current()?.requests).toEqual([]);
    expect(store.current()?.attention).toEqual([]);
    expect(store.current()?.lastSequence).toBe(events.length);
  });

  it("keeps folding a streamed reply while another chat is busy, and after a reload mid-stream", () => {
    const store = new ProjectionStore();
    const replying = id("31");
    const other = id("32");
    const turnId = id("41");
    const thread = (threadId: string) => ({
      threadId,
      worktreeId: id("11"),
      provider: "codex",
      status: "idle",
      capabilities: {},
    });
    store.replace({ ...projection(), threads: [thread(replying), thread(other)] });
    const chunk = (messageId: string, text: string) => ({
      type: "thread.message.appended",
      message: { messageId, threadId: replying, turnId, role: "assistant", text },
    });
    const events = [
      { type: "thread.status.changed", threadId: replying, status: "working", turnId },
      chunk("a1", "Hello"),
      // The person opens the other chat and sends there while the first reply is still coming in.
      { type: "thread.status.changed", threadId: other, status: "working", turnId: id("42") },
      {
        type: "thread.message.appended",
        message: { messageId: "b1", threadId: other, turnId: id("42"), role: "assistant", text: "Other" },
      },
      chunk("a2", " there"),
    ];
    for (const [index, event] of events.entries()) expect(store.apply(envelope(index + 1, event))).toBe("applied");
    const reply = () => store.current()?.messages?.filter((message) => message.threadId === replying) ?? [];
    expect(reply().map((message) => message.text)).toEqual(["Hello there"]);

    // A reload fetches a fresh projection, then the server replays from its sequence. The event the
    // snapshot already holds comes again and must not double the text.
    const snapshot = store.current();
    if (!snapshot) throw new Error("no projection");
    const reloaded = new ProjectionStore();
    reloaded.replace(structuredClone(snapshot));
    expect(reloaded.apply(envelope(events.length, chunk("a2", " there")))).toBe("duplicate");
    expect(reloaded.apply(envelope(events.length + 1, chunk("a3", "!")))).toBe("applied");
    expect(
      reloaded.apply(
        envelope(events.length + 2, { type: "thread.status.changed", threadId: replying, status: "idle" }),
      ),
    ).toBe("applied");
    const after = reloaded.current();
    expect(after?.messages?.filter((message) => message.threadId === replying).map((message) => message.text)).toEqual([
      "Hello there!",
    ]);
    expect(after?.threads.find((candidate) => candidate.threadId === replying)?.status).toBe("idle");
    expect(after?.messages?.find((message) => message.threadId === other)?.text).toBe("Other");
  });

  it("keeps the message queue in order as messages are queued, moved up, and sent", () => {
    const store = new ProjectionStore();
    const threadId = id("31");
    store.replace({
      ...projection(),
      threads: [{ threadId, worktreeId: id("11"), provider: "codex", status: "working", capabilities: {} }],
    });
    const queued = (queueId: string) => ({ type: "thread.queued", message: { queueId, threadId, text: queueId } });
    const events = [
      queued("q1"),
      queued("q2"),
      { type: "thread.queue.prioritized", threadId, queueId: "q2" },
      { type: "thread.queue.removed", threadId, queueId: "q2" },
    ];
    expect(events.map((event, index) => store.apply(envelope(index + 1, event)))).toEqual(events.map(() => "applied"));
    expect(store.current()?.queuedMessages).toEqual([
      { queueId: "q1", threadId, text: "q1", queuedAt: "2026-09-21T00:00:00.000Z" },
    ]);
  });

  it("keeps one usage record per turn and keeps it after the session is deleted", () => {
    const store = new ProjectionStore();
    const threadId = id("31");
    store.replace({
      ...projection(),
      threads: [{ threadId, worktreeId: id("11"), provider: "codex", status: "working", capabilities: {} }],
    });
    const recorded = (outputTokens: number) => ({
      type: "thread.usage.recorded",
      record: {
        usageId: `${threadId}:t1`,
        threadId,
        turnId: "t1",
        provider: "codex",
        usage: { outputTokens },
      },
    });
    const events = [
      recorded(5),
      recorded(9),
      { type: "session.deleted", sessionId: threadId, terminalIds: [], threadIds: [threadId] },
    ];
    expect(events.map((event, index) => store.apply(envelope(index + 1, event)))).toEqual(events.map(() => "applied"));
    expect(store.current()?.threads).toEqual([]);
    expect(store.current()?.usage).toEqual([
      {
        usageId: `${threadId}:t1`,
        threadId,
        turnId: "t1",
        provider: "codex",
        recordedAt: "2026-09-21T00:00:00.000Z",
        usage: { outputTokens: 9 },
      },
    ]);
  });

  it("projects an agent-to-agent message onto the target thread", () => {
    const store = new ProjectionStore();
    store.replace(projection());
    const threadA = id("31");
    const threadB = id("32");
    expect(
      store.apply(
        envelope(1, {
          type: "thread.a2a.delivered",
          projectId: id("12"),
          message: {
            messageId: "agent-1",
            threadId: threadB,
            role: "agent",
            text: "hello from A",
            sourceThreadId: threadA,
          },
        }),
      ),
    ).toBe("applied");
    expect(store.current()?.messages).toEqual([
      expect.objectContaining({ threadId: threadB, role: "agent", text: "hello from A", sourceThreadId: threadA }),
    ]);
    expect(JSON.stringify(store.current()?.projectContexts)).not.toContain("hello from A");
  });

  it("refreshes shared project context when worktrees and threads in that project change", () => {
    const store = new ProjectionStore();
    const projectA = id("12");
    const projectB = id("13");
    const worktreeA = id("11");
    const worktreeB = id("14");
    const threadA = id("31");
    const threadB = id("32");
    store.replace({
      ...projection(),
      projects: [
        { projectId: projectA, path: "C:/alpha", name: "alpha" },
        { projectId: projectB, path: "C:/beta", name: "beta" },
      ],
    });
    expect(
      store.apply(
        envelope(1, {
          type: "worktree.create.requested",
          worktree: {
            worktreeId: worktreeA,
            projectId: projectA,
            path: "C:/alpha/a",
            branch: "feature-a",
            status: "queued",
          },
          workspaceRoot: "C:/work",
        }),
      ),
    ).toBe("applied");
    expect(store.current()?.projectContexts?.[0]?.worktrees).toEqual([
      { worktreeId: worktreeA, path: "C:/alpha/a", branch: "feature-a", status: "queued" },
    ]);
    expect(store.current()?.projectContexts?.[1]?.worktrees).toEqual([]);

    store.apply(envelope(2, { type: "worktree.status.changed", worktreeId: worktreeA, status: "ready" }));
    expect(store.current()?.projectContexts?.[0]?.worktrees[0]?.status).toBe("ready");

    store.apply(
      envelope(3, {
        type: "thread.start.requested",
        thread: { threadId: threadA, worktreeId: worktreeA, provider: "codex", status: "idle", capabilities: {} },
        cwd: "C:/alpha/a",
      }),
    );
    store.apply(
      envelope(4, {
        type: "worktree.imported",
        worktree: {
          worktreeId: worktreeB,
          projectId: projectB,
          path: "C:/beta/b",
          branch: "feature-b",
          status: "ready",
        },
      }),
    );
    store.apply(
      envelope(5, {
        type: "thread.start.requested",
        thread: {
          threadId: threadB,
          worktreeId: worktreeB,
          provider: "cursor-agent",
          status: "idle",
          capabilities: {},
        },
        cwd: "C:/beta/b",
      }),
    );
    expect(store.current()?.projectContexts?.[0]?.threads).toEqual([
      { threadId: threadA, worktreeId: worktreeA, provider: "codex", status: "idle" },
    ]);
    expect(store.current()?.projectContexts?.[1]?.threads).toEqual([
      { threadId: threadB, worktreeId: worktreeB, provider: "cursor-agent", status: "idle" },
    ]);

    store.apply(envelope(6, { type: "thread.status.changed", threadId: threadA, status: "working" }));
    expect(store.current()?.projectContexts?.[0]?.threads[0]?.status).toBe("working");
    expect(store.current()?.projectContexts?.[1]?.threads[0]?.status).toBe("idle");

    store.apply(
      envelope(7, {
        type: "thread.a2a.delivered",
        projectId: projectA,
        message: {
          messageId: "agent-1",
          threadId: threadB,
          role: "agent",
          text: "SECRET_TRANSCRIPT_TEXT",
          sourceThreadId: threadA,
        },
      }),
    );
    expect(store.current()?.messages?.[0]?.text).toBe("SECRET_TRANSCRIPT_TEXT");
    expect(JSON.stringify(store.current()?.projectContexts)).not.toContain("SECRET_TRANSCRIPT_TEXT");
    expect(store.current()?.projectContexts?.[0]?.threads.map((thread) => thread.threadId)).toEqual([threadA]);
  });
  it("puts a thread's steps in exactly at the event they were read after", () => {
    const thread = id("21");
    const reasoning = (text: string) => ({
      type: "thread.activity.updated",
      activity: {
        activityId: id("31"),
        threadId: thread,
        kind: "reasoning",
        title: "Thinking",
        status: "running",
        text,
      },
    });
    const full = new ProjectionStore();
    const light = new ProjectionStore();
    for (const store of [full, light]) store.replace(projection());
    full.apply(envelope(1, reasoning("one ")));
    full.apply(envelope(2, reasoning("two ")));
    const steps = full.current()?.activities ?? [];
    expect(steps).toHaveLength(1);

    light.apply(envelope(1, { type: "runtime.ready" }));
    light.replaceThreadActivities(thread, 2, steps);
    expect(light.current()?.activities ?? []).toEqual([]);
    light.apply(envelope(2, reasoning("two ")));
    expect(light.current()?.activities).toEqual(steps);
    for (const store of [full, light]) store.apply(envelope(3, reasoning("three")));
    expect(light.current()?.activities).toEqual(full.current()?.activities);

    // Steps older than what the client already has would undo events, so they are dropped.
    light.replaceThreadActivities(thread, 2, []);
    expect(light.current()?.activities).toEqual(full.current()?.activities);
  });
});
