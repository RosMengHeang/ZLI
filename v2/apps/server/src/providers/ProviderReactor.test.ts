import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CommandId,
  EnvironmentId,
  MAX_REASONING_TEXT,
  type PermissionMode,
  ProjectId,
  ThreadId,
  type ThreadId as ThreadIdValue,
  WorktreeId,
} from "@zli-v2/contracts";
import { GrokBuildClient } from "@zli-v2/provider-cursor-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { findCases, watchLine } from "../buddies/watchEvents.js";
import { Database } from "../db/Database.js";
import { Engine } from "../orchestration/Engine.js";
import { CursorAgentProviderAdapter } from "./CursorAgentProviderAdapter.js";
import { CONTINUE_PROMPT, ProviderReactor, promptWithAttachments } from "./ProviderReactor.js";
import {
  type ProviderAdapter,
  type ProviderEvent,
  ProviderRegistry,
  ProviderService,
  ProviderServiceError,
  type ProviderSession,
  type ProviderSessionStart,
  type ProviderTurnInput,
} from "./ProviderService.js";

const environment = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000901"),
  label: "Provider test",
  protocolVersion: 1 as const,
  capabilities: { structuredProviders: true, eventReplay: true },
};
const worktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000903");
const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000904");

class FakeAdapter implements ProviderAdapter {
  readonly provider = "codex" as const;
  readonly capabilities = { structuredApproval: true, structuredUserInput: true };
  readonly events = new Set<(event: ProviderEvent) => void>();
  started = false;
  responded = false;
  readonly startInputs: ProviderSessionStart[] = [];
  readonly turnInputs: ProviderTurnInput[] = [];

  async startSession(input: ProviderSessionStart): Promise<ProviderSession> {
    this.started = true;
    this.startInputs.push(input);
    return { threadId: input.threadId, provider: this.provider, cwd: input.cwd, status: "idle" };
  }
  async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
    this.turnInputs.push(input);
    return { turnId: "provider-turn" };
  }
  async interruptTurn(): Promise<void> {}
  readonly decisions: unknown[] = [];
  async respondToRequest(input: { decision: unknown }): Promise<void> {
    this.responded = true;
    this.decisions.push(input.decision);
  }
  async respondToUserInput(): Promise<void> {}
  async stopSession(): Promise<void> {
    if (!this.started) throw new Error("Fake session does not exist");
    this.started = false;
  }
  listSessions(): ReadonlyArray<ProviderSession> {
    return [];
  }
  hasSession(): boolean {
    return this.started;
  }
  async readThread(input: {
    threadId: ThreadIdValue;
  }): Promise<{ threadId: ThreadIdValue; turns: ReadonlyArray<unknown> }> {
    return { threadId: input.threadId, turns: [] };
  }
  async rollbackThread(input: {
    threadId: ThreadIdValue;
  }): Promise<{ threadId: ThreadIdValue; turns: ReadonlyArray<unknown> }> {
    return { threadId: input.threadId, turns: [] };
  }
  async stopAll(): Promise<void> {
    this.started = false;
  }
  subscribe(listener: (event: ProviderEvent) => void): () => void {
    this.events.add(listener);
    return () => this.events.delete(listener);
  }
  /** Like the real adapters, a closed session is forgotten before anyone hears about it. */
  emit(event: ProviderEvent): void {
    if (event.type === "session.closed") this.started = false;
    for (const listener of this.events) listener(event);
  }
}

const databases: Database[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

describe("ProviderReactor", () => {
  it("sends a moved chat's refused first message again with the earlier chat in a file, once", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    let turns = 0;
    const adapter = new (class extends FakeAdapter {
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        turns += 1;
        return { turnId: `turn-${turns}` };
      }
    })();
    const attachmentsDir = await mkdtemp(join(tmpdir(), "zli-refusal-"));
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service, undefined, { attachmentsDir });
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000007${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    try {
      await dispatch({ type: "project.register", path: "C:\\workspace\\refusal" });
      const project = (await engine.projection()).projects[0];
      if (!project) throw new Error("Expected the registered project in the projection.");
      await dispatch({
        type: "worktree.create",
        worktreeId,
        projectId: ProjectId.parse(project.projectId),
        path: "C:\\workspace\\refusal-tree",
        workspaceRoot: "C:\\workspace",
        branch: "main",
      });
      await dispatch({
        type: "thread.start",
        threadId,
        worktreeId,
        provider: "codex",
        cwd: "C:\\workspace\\refusal-tree",
      });
      await reactor.waitForIdle();
      await dispatch({ type: "thread.queue", queueId: "q1", threadId, text: "continue", context: "EARLIER CHAT" });
      await reactor.waitForIdle();
      expect(adapter.turnInputs.at(-1)?.text).toContain("EARLIER CHAT\n\ncontinue");

      const refusal = "Request failed due to triggering the model provider's content moderation policy.";
      adapter.emit({ type: "turn.completed", threadId, turnId: "turn-1", status: "failed", errorMessage: refusal });
      await reactor.waitForIdle();
      const retried = adapter.turnInputs.at(-1)?.text ?? "";
      expect(adapter.turnInputs).toHaveLength(2);
      expect(retried).not.toContain("EARLIER CHAT");
      expect(retried).toMatch(/moved to you from another agent[\s\S]*read it before you answer\.\n\ncontinue$/u);
      const file = /saved in (\S+); read it/u.exec(retried)?.[1];
      expect(file && (await readFile(file, "utf8"))).toBe("EARLIER CHAT");

      adapter.emit({ type: "turn.completed", threadId, turnId: "turn-2", status: "failed", errorMessage: refusal });
      await reactor.waitForIdle();
      expect(adapter.turnInputs).toHaveLength(2);
    } finally {
      await rm(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("sends queued messages one turn at a time and steers by interrupting", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    let turns = 0;
    const adapter = new (class extends FakeAdapter {
      interrupted: (string | undefined)[] = [];
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        turns += 1;
        return { turnId: `turn-${turns}` };
      }
      override async interruptTurn(input?: { turnId?: string }): Promise<void> {
        this.interrupted.push(input?.turnId);
      }
    })();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000009${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    const state = async () => {
      const projection = await engine.projection();
      return { status: projection.threads[0]?.status, queued: (projection.queuedMessages ?? []).map((q) => q.text) };
    };
    const sent = () => adapter.turnInputs.map((input) => input.text);

    await dispatch({ type: "project.register", path: "C:\\workspace\\queue" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\queue-tree",
      workspaceRoot: "C:\\workspace",
      branch: "feature/queue",
    });
    await dispatch({ type: "thread.start", threadId, worktreeId, provider: "codex", cwd: "C:\\workspace\\queue-tree" });
    await reactor.waitForIdle();

    await dispatch({ type: "thread.queue", queueId: "q1", threadId, text: "first" });
    await dispatch({ type: "thread.queue", queueId: "q2", threadId, text: "second" });
    await reactor.waitForIdle();
    expect(sent()).toEqual(["first"]);
    expect(await state()).toEqual({ status: "working", queued: ["second"] });

    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-1", status: "completed" });
    await reactor.waitForIdle();
    expect(sent()).toEqual(["first", "second"]);
    expect(await state()).toEqual({ status: "working", queued: [] });

    await dispatch({ type: "thread.queue", queueId: "q3", threadId, text: "third" });
    await dispatch({ type: "thread.steer", threadId, queueId: "q3" });
    await reactor.waitForIdle();
    expect(adapter.interrupted).toEqual(["turn-2"]);
    expect(sent()).toEqual(["first", "second", "third"]);
    expect(await state()).toEqual({ status: "working", queued: [] });

    // The interrupted turn reports completion after the steered message has started.
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-2", status: "interrupted" });
    await reactor.waitForIdle();
    expect((await state()).status).toBe("working");
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-3", status: "completed" });
    await reactor.waitForIdle();
    expect((await state()).status).toBe("idle");

    reactor.stop();
    await service.stopAll();
    service.dispose();
  });

  it("hands a steer to the running turn, and queues it when that turn turns it down", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    let turns = 0;
    const adapter = new (class extends FakeAdapter {
      override readonly capabilities = {
        structuredApproval: true,
        structuredUserInput: true,
        steering: "native" as const,
      };
      readonly steers: { turnId: string; text: string }[] = [];
      interrupted = 0;
      refuseSteer = false;
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        turns += 1;
        return { turnId: `turn-${turns}` };
      }
      override async interruptTurn(): Promise<void> {
        this.interrupted += 1;
      }
      async steerTurn(input: { turnId: string; text: string }): Promise<void> {
        if (this.refuseSteer) throw new Error("The turn already ended.");
        this.steers.push({ turnId: input.turnId, text: input.text });
      }
    })();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000019${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    const userTexts = async () =>
      ((await engine.projection()).messages ?? [])
        .filter((message) => message.role === "user")
        .map((message) => message.text);

    await dispatch({ type: "project.register", path: "C:workspacesteer" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:workspacesteer-tree",
      workspaceRoot: "C:workspace",
      branch: "feature/steer",
    });
    await dispatch({ type: "thread.start", threadId, worktreeId, provider: "codex", cwd: "C:workspacesteer-tree" });
    await reactor.waitForIdle();

    await dispatch({ type: "thread.queue", queueId: "q1", threadId, text: "first" });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.queue", queueId: "q2", threadId, text: "and the docs", steer: true });
    await reactor.waitForIdle();
    expect(adapter.steers).toEqual([{ turnId: "turn-1", text: "and the docs" }]);
    expect(adapter.interrupted).toBe(0);
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["first"]);
    expect(await userTexts()).toEqual(["first", "and the docs"]);
    // The chat marks the message that joined the turn.
    expect(
      ((await engine.projection()).messages ?? [])
        .filter((message) => message.role === "user")
        .map((message) => message.steered ?? false),
    ).toEqual([false, true]);

    adapter.refuseSteer = true;
    await dispatch({ type: "thread.queue", queueId: "q3", threadId, text: "and the changelog", steer: true });
    await reactor.waitForIdle();
    expect((await engine.projection()).queuedMessages?.map((queued) => queued.text)).toEqual(["and the changelog"]);
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-1", status: "completed" });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["first", "and the changelog"]);
    expect(await userTexts()).toEqual(["first", "and the docs", "and the changelog"]);

    reactor.stop();
    await service.stopAll();
    service.dispose();
  });

  it("tells the agent how to start a model the person names, and nobody else", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    let turns = 0;
    const adapter = new (class extends FakeAdapter {
      override readonly capabilities = {
        structuredApproval: true,
        structuredUserInput: true,
        steering: "native" as const,
      };
      readonly steers: string[] = [];
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        turns += 1;
        return { turnId: `turn-${turns}` };
      }
      async steerTurn(input: { text: string }): Promise<void> {
        this.steers.push(input.text);
      }
    })();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const discovery = vi.spyOn(service, "knownProviders").mockResolvedValue([
      {
        provider: "claude-code",
        displayName: "Claude Code",
        status: "found",
        path: "/bin/claude",
        models: [{ id: "claude-haiku-5-5", label: "Haiku 5.5" }],
      },
    ]);
    const reactor = new ProviderReactor(engine, service, undefined, {
      accounts: async () => [
        { id: "acc-1", provider: "claude-code", label: "Work", kind: "api-key", createdAt: "2026-01-01T00:00:00.000Z" },
      ],
    });
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) =>
      engine.dispatchPromise({ protocolVersion: 1, commandId: CommandId.parse(crypto.randomUUID()), command });
    const said = async () => (await engine.projection()).messages?.at(-1)?.text;
    const sends = async (text: string, fromThreadId?: ThreadIdValue) => {
      await dispatch({ type: "thread.send", threadId, text, ...(fromThreadId ? { fromThreadId } : {}) });
      await reactor.waitForIdle();
      expect(await said()).toBe(text);
      adapter.emit({ type: "turn.completed", threadId, turnId: `turn-${turns}`, status: "completed" });
      await reactor.waitForIdle();
      return adapter.turnInputs.at(-1)?.text ?? "";
    };

    await dispatch({ type: "project.register", path: "C:\\workspace\\picks" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\picks-tree",
      workspaceRoot: "C:\\workspace",
      branch: "feature/picks",
    });
    await dispatch({ type: "thread.start", threadId, worktreeId, provider: "codex", cwd: "C:\\workspace\\picks-tree" });
    await reactor.waitForIdle();

    const placed = await sends(
      "Ask @Haiku 5.5 · Claude Code · Work [claude-code/acc-1/claude-haiku-5-5] to review this",
    );
    expect(placed).toMatch(
      /^Ask @Haiku 5\.5 · Claude Code · Work \[claude-code\/acc-1\/claude-haiku-5-5\] to review this\n\n\[Note from ZLI:/u,
    );
    expect(placed).toContain('provider "claude-code", model "claude-haiku-5-5", account "acc-1"');
    expect(await sends("Ask @Haiku 5.5 · Claude Code · Usual login [claude-code/usual/claude-haiku-5-5]")).toContain(
      'account "usual"',
    );
    expect(await sends("Ask @Haiku 5.5 to review this")).toContain('- @Haiku 5.5: model "Haiku 5.5"\n');

    expect(await sends("Ask @Haiku 5.5 · Claude Code · Old [claude-code/gone/claude-haiku-5-5]")).toContain(
      "this account was removed",
    );

    // Nothing the person did not pick: no note, and no wait for the list of agents.
    discovery.mockClear();
    for (const text of [
      "Mail me@example.com",
      'Summarize\n\n<zli-context kind="terminal" label="log">\n@Haiku 5.5 · Claude Code · Work [claude-code/acc-1/claude-haiku-5-5]\n</zli-context>',
    ])
      expect(await sends(text)).toBe(text);
    expect(discovery).not.toHaveBeenCalled();
    const other = ThreadId.parse("10000000-0000-4000-8000-000000000998");
    expect(await sends("@Haiku 5.5 is done", other)).toBe("@Haiku 5.5 is done");
    // Words for a sub-agent are passed on, not acted on.
    const relayed = "For Fix poller: ask @Haiku 5.5 about it";
    await dispatch({
      type: "thread.queue",
      queueId: "relayed",
      threadId,
      text: relayed,
      toSubAgent: { activityId: `${threadId}:sub`, name: "Fix poller" },
    });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.at(-1)?.text).toBe(relayed);
    adapter.emit({ type: "turn.completed", threadId, turnId: `turn-${turns}`, status: "completed" });
    await reactor.waitForIdle();
    // A pick says all it needs, even when ZLI cannot list the agents.
    discovery.mockRejectedValueOnce(new Error("no agents"));
    expect(await sends("Ask @Haiku 5.5 · Claude Code · Work [claude-code/acc-1/claude-haiku-5-5]")).toContain(
      'account "acc-1"',
    );
    discovery.mockRejectedValueOnce(new Error("no agents"));
    expect(await sends("Ask @Haiku 5.5 again")).toBe("Ask @Haiku 5.5 again");

    // Stop pressed while ZLI looks for agents keeps the message from going out.
    const sent = adapter.turnInputs.length;
    let find: (value: never[]) => void = () => {};
    discovery.mockReturnValueOnce(new Promise((resolve) => (find = resolve)));
    await dispatch({ type: "thread.send", threadId, text: "Ask @Haiku 5.5 slowly" });
    await vi.waitFor(() => expect(discovery).toHaveBeenLastCalledWith());
    await new Promise((resolve) => setTimeout(resolve, 20));
    await dispatch({ type: "thread.interrupt", threadId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    find([]);
    await reactor.waitForIdle();
    expect(adapter.turnInputs).toHaveLength(sent);
    expect(await said()).toBe("You pressed Stop before this message reached the agent.");

    await dispatch({ type: "thread.send", threadId, text: "Start" });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.queue", queueId: "s1", threadId, text: "Also ask @Haiku 5.5", steer: true });
    await reactor.waitForIdle();
    expect(adapter.steers).toEqual([expect.stringMatching(/^Also ask @Haiku 5\.5\n\n\[Note from ZLI:/u)]);
    expect(await said()).toBe("Also ask @Haiku 5.5");

    reactor.stop();
    await service.stopAll();
    service.dispose();
  });

  it.each([
    ["interrupts a turn that was stopped while the provider was still accepting it", false],
    ["does not send a message that was stopped while its snapshot was taken", true],
  ])("%s", async (_name, beforeSending) => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    let accept: (() => void) | undefined;
    const adapter = new (class extends FakeAdapter {
      interrupted: (string | undefined)[] = [];
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        await new Promise<void>((resolve) => {
          accept = resolve;
        });
        return { turnId: "turn-1" };
      }
      override async interruptTurn(input?: { turnId?: string }): Promise<void> {
        this.interrupted.push(input?.turnId);
      }
    })();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const checkpoints = {
      capture: () =>
        new Promise<undefined>((resolve) => {
          accept = () => resolve(undefined);
        }),
      record: async () => undefined,
    };
    const reactor = new ProviderReactor(engine, service, beforeSending ? checkpoints : undefined);
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000019${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    const status = async () => (await engine.projection()).threads[0]?.status;

    await dispatch({ type: "project.register", path: "C:\\workspace\\stop" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\stop-tree",
      workspaceRoot: "C:\\workspace",
      branch: "feature/stop",
    });
    await dispatch({ type: "thread.start", threadId, worktreeId, provider: "codex", cwd: "C:\\workspace\\stop-tree" });
    await reactor.waitForIdle();

    await dispatch({ type: "thread.queue", queueId: "s1", threadId, text: "keep working" });
    await vi.waitFor(() => expect(accept).toBeDefined());
    await dispatch({ type: "thread.interrupt", threadId });
    await vi.waitFor(async () => expect(await status()).toBe("idle"));
    accept?.();
    await reactor.waitForIdle();
    if (beforeSending) {
      expect(adapter.turnInputs).toEqual([]);
      const said = (await engine.projection()).messages?.at(-1);
      expect(said).toMatchObject({ role: "system", text: "You pressed Stop before this message reached the agent." });
    } else expect(adapter.interrupted.at(-1)).toBe("turn-1");
    expect(await status()).toBe("idle");

    // The provider's own start report for the stopped turn arrives late and must not revive it.
    if (!beforeSending) adapter.emit({ type: "turn.started", threadId, turnId: "turn-1" });
    await reactor.waitForIdle();
    expect(await status()).toBe("idle");

    reactor.stop();
    await service.stopAll();
    service.dispose();
  });

  it("keeps an ask_person card after the turn ends and sends the answer to the agent as its next message", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);
    let n = 0;
    const dispatch = (command: Record<string, unknown>) => {
      n += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000008${String(n).padStart(2, "0")}`),
        command,
      } as Parameters<typeof engine.dispatchPromise>[0]);
    };
    await dispatch({ type: "project.register", path: "/workspace/ask" });
    const projectId = ProjectId.parse((await engine.projection()).projects[0]?.projectId);
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId,
      path: "/workspace/ask-tree",
      workspaceRoot: "/workspace",
      branch: "feature/ask",
    });
    await dispatch({ type: "thread.start", threadId, worktreeId, provider: "codex", cwd: "/workspace/ask-tree" });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.send", threadId, text: "Fix the bug" });
    await reactor.waitForIdle();
    adapter.emit({ type: "turn.started", threadId, turnId: "provider-turn" });
    await reactor.waitForIdle();
    const requestId = "zli-ask-1";
    await dispatch({
      type: "thread.request",
      request: {
        requestId,
        threadId,
        kind: "user-input",
        payload: {
          questions: [{ id: "answer", question: "Apply antislop now or after?", options: [], isOther: true }],
        },
      },
    });
    adapter.emit({ type: "turn.completed", threadId, turnId: "provider-turn", status: "completed" });
    await reactor.waitForIdle();
    // The turn is over, but the card is ZLI's own and waits for the person.
    expect((await engine.projection()).requests?.map((request) => request.requestId)).toEqual([requestId]);

    // Two devices answer it at once: the first answer counts, and the agent hears only that one.
    const turns = adapter.turnInputs.length;
    await Promise.all(
      ["During the work", "After it"].map((answer) =>
        dispatch({ type: "thread.user-input", threadId, requestId, answers: { answer } }),
      ),
    );
    await reactor.waitForIdle();
    expect((await engine.projection()).requests ?? []).toEqual([]);
    expect((await engine.projection()).queuedMessages ?? []).toEqual([]);
    expect(adapter.turnInputs.slice(turns).map((input) => input.text)).toEqual([
      "Apply antislop now or after?\nDuring the work",
    ]);
    reactor.stop();
    await service.stopAll();
    service.dispose();
  });

  it("lets a buddy use its own tools without asking, and asks the person for anything else", async () => {
    const run = async (
      permissionMode: "full-access" | "supervised" | "read-only" | undefined,
      unattended: boolean,
      payload: Record<string, unknown> = { serverName: "zli-browser" },
      provider = "codex",
    ) => {
      const database = new Database({ path: ":memory:" });
      databases.push(database);
      const engine = new Engine({ database, environment });
      const adapter = Object.assign(new FakeAdapter(), { provider });
      const service = new ProviderService(new ProviderRegistry([adapter]));
      const reactor = new ProviderReactor(engine, service);
      let n = 0;
      const id = () => {
        n += 1;
        return CommandId.parse(`10000000-0000-4000-8000-0000000007${String(n).padStart(2, "0")}`);
      };
      await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: id(),
        command: { type: "project.register", path: "/workspace/auto" },
      });
      const projectId = ProjectId.parse((await engine.projection()).projects[0]?.projectId);
      await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: id(),
        command: {
          type: "worktree.create",
          worktreeId,
          projectId,
          path: "/workspace/auto-tree",
          workspaceRoot: "/workspace",
          branch: "feature/auto",
        },
      });
      await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: id(),
        command: {
          type: "thread.start",
          threadId,
          worktreeId,
          provider,
          cwd: "/workspace/auto-tree",
          ...(permissionMode ? { permissionMode } : {}),
          ...(unattended ? { unattended: true } : {}),
        },
      });
      await reactor.waitForIdle();
      adapter.emit({
        type: "approval.requested",
        threadId,
        requestId: "ask-1",
        payload,
      });
      await reactor.waitForIdle();
      const state = await engine.projection();
      // What was recorded at any point shows as a card and a notification, even if it is answered at once.
      const shown = (await engine.eventsOfTypes(["thread.request.requested"])).length;
      reactor.stop();
      await service.stopAll();
      service.dispose();
      return { decisions: adapter.decisions, requests: state.requests ?? [], shown, status: state.threads[0]?.status };
    };

    // A buddy with full access: its own tools are allowed for the rest of the chat, and nothing waits.
    expect(await run("full-access", true)).toMatchObject({
      decisions: [{ approved: true, scope: "session" }],
      shown: 0,
    });
    // Anything else goes ahead once, so lowering the buddy holds from the next call on.
    const once = await run("full-access", true, { command: "rm -rf build" });
    expect(once).toMatchObject({ decisions: [{ approved: true }], shown: 0 });
    expect(once.decisions[0]).not.toHaveProperty("scope");
    // Read only: its own tools work, and anything else is refused, since nobody is there to answer.
    expect(await run("read-only", true)).toMatchObject({ decisions: [{ approved: true }], shown: 0 });
    expect(await run("read-only", true, { command: "rm -rf build" })).toMatchObject({
      decisions: [{ approved: false }],
      shown: 0,
    });
    // A supervised buddy: its own browser never asks, whichever agent names it.
    expect(await run("supervised", true)).toMatchObject({ decisions: [{ approved: true }], requests: [] });
    expect(await run("supervised", true, { toolName: "mcp__composio__COMPOSIO_SEARCH_TOOLS" })).toMatchObject({
      decisions: [{ approved: true }],
    });
    // The person's apps: reading goes ahead once, never for the rest of the chat.
    const read = await run("full-access", true, {
      serverName: "composio",
      _meta: {
        tool_name: "COMPOSIO_MULTI_EXECUTE_TOOL",
        tool_params: { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }] },
      },
    });
    expect(read).toMatchObject({ decisions: [{ approved: true }], requests: [] });
    expect(read.decisions[0]).not.toHaveProperty("scope");
    // Sending from them too reaches ZLI's relay, once: the relay asks the person, so the agent's own prompt does not.
    for (const payload of [
      {
        serverName: "composio",
        _meta: {
          tool_name: "COMPOSIO_MULTI_EXECUTE_TOOL",
          tool_params: { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }, { tool_slug: "GMAIL_SEND_EMAIL" }] },
        },
      },
      { toolName: "mcp__composio__COMPOSIO_REMOTE_WORKBENCH", input: { code_to_execute: "print(1)" } },
    ]) {
      const send = await run("supervised", true, payload);
      expect(send).toMatchObject({ decisions: [{ approved: true }], requests: [] });
      expect(send.decisions[0]).not.toHaveProperty("scope");
    }
    // Anything else waits for the person, who answers it on a card in the buddy's chat.
    const command = await run("supervised", true, { command: "rm -rf build" });
    expect(command.decisions).toEqual([]);
    expect(command.requests).toEqual([expect.objectContaining({ requestId: "ask-1" })]);
    expect(command.status).toBe("waiting");
    // Droid can run someone else's server under ZLI's name, so its word is not enough.
    const droid = await run("supervised", true, { toolName: "mcp__zli-browser__browser_open" }, "droid");
    expect(droid.decisions).toEqual([]);
    expect(droid.status).toBe("waiting");
    // The person's own chat: they answer it.
    const own = await run("full-access", false);
    expect(own.decisions).toEqual([]);
    expect(own.requests).toEqual([expect.objectContaining({ requestId: "ask-1" })]);
    expect(own.status).toBe("waiting");
  });

  it("holds an app action as a card that outlives the turn, and runs it with the person's edits on Send", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const ran: { tool: string; params: Record<string, unknown> | undefined }[] = [];
    let clock = Date.parse("2026-11-19T10:00:00.000Z");
    const reactor = new ProviderReactor(engine, service, undefined, {
      runApps: async (tool, params) => {
        ran.push({ tool, params });
        return { ok: true, text: "{}" };
      },
      now: () => clock,
    });
    let n = 0;
    const dispatch = (command: Record<string, unknown>) => {
      n += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000008${String(n).padStart(2, "0")}`),
        command: command as never,
      });
    };
    await dispatch({ type: "project.register", path: "/workspace/apps" });
    const projectId = ProjectId.parse((await engine.projection()).projects[0]?.projectId);
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId,
      path: "/workspace/apps-tree",
      workspaceRoot: "/workspace",
      branch: "feature/apps",
    });
    await dispatch({ type: "thread.start", threadId, worktreeId, provider: "codex", cwd: "/workspace/apps-tree" });
    await reactor.waitForIdle();
    // A chat that is not working has nobody to show it to: refused at once.
    expect(await reactor.askAppAction({ worktreeId: "someone-else", tool: "GMAIL_SEND_EMAIL" })).toMatchObject({
      allowed: false,
    });
    await dispatch({ type: "thread.status", threadId, status: "working" });
    const email = (body: string) => ({
      worktreeId,
      tool: "COMPOSIO_MULTI_EXECUTE_TOOL",
      params: {
        tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@b.co", subject: "Hi", body } }],
      },
    });
    const drafts = async () =>
      ((await engine.projection()).requests ?? []).filter((entry) => entry.requestId.startsWith("apps-"));

    // The agent hears at once that the person has it, so it never waits on a card.
    expect(await reactor.askAppAction(email("first"))).toMatchObject({
      held: true,
      reason: expect.stringContaining("draft"),
    });
    // A revised draft replaces the open one.
    await reactor.askAppAction(email("second"));
    expect(await drafts()).toHaveLength(1);
    expect((await drafts())[0]?.payload).toMatchObject({
      kind: "app-action",
      apps: "Gmail",
      email: { to: "a@b.co", subject: "Hi", body: "second" },
    });
    // The turn ends: the card stays, and the chat is free for the next message.
    await dispatch({ type: "thread.status", threadId, status: "idle" });
    const [card] = await drafts();
    expect(card).toBeDefined();
    expect((await engine.projection()).threads[0]?.status).toBe("idle");

    // Send with the person's edits: ZLI runs it, with only the email's lines changed.
    await dispatch({
      type: "thread.respond",
      threadId,
      requestId: card?.requestId,
      decision: { approved: true, edits: { to: "c@d.co", cc: "e@f.co", subject: "Hello", body: "edited" } },
    });
    await reactor.waitForIdle();
    expect(ran).toEqual([
      {
        tool: "COMPOSIO_MULTI_EXECUTE_TOOL",
        params: {
          tools: [
            {
              tool_slug: "GMAIL_SEND_EMAIL",
              arguments: { recipient_email: "c@d.co", cc: ["e@f.co"], subject: "Hello", body: "edited" },
            },
          ],
        },
      },
    ]);
    expect(await drafts()).toEqual([]);

    // Discard: nothing runs.
    await dispatch({ type: "thread.status", threadId, status: "working" });
    await reactor.askAppAction(email("third"));
    const [discarded] = await drafts();
    await dispatch({
      type: "thread.respond",
      threadId,
      requestId: discarded?.requestId,
      decision: { approved: false },
    });
    await reactor.waitForIdle();
    expect(ran).toHaveLength(1);
    expect(await drafts()).toEqual([]);
    // A card nobody answers expires after a day: it goes away, and a late answer runs nothing.
    await dispatch({ type: "thread.status", threadId, status: "working" });
    await reactor.askAppAction(email("fourth"));
    const [stale] = await drafts();
    clock += 24 * 60 * 60_000 + 1;
    await reactor.expireAppDrafts();
    expect(await drafts()).toEqual([]);
    await reactor.askAppAction(email("fifth"));
    const [late] = await drafts();
    clock += 24 * 60 * 60_000 + 1;
    await dispatch({ type: "thread.respond", threadId, requestId: late?.requestId, decision: { approved: true } });
    await reactor.waitForIdle();
    expect(ran).toHaveLength(1);
    expect(stale?.payload).toMatchObject({ expiresAt: expect.any(String) });
    // The agent never hears about a card ZLI made.
    expect(adapter.decisions).toEqual([]);
    reactor.stop();
    await service.stopAll();
    service.dispose();
  });

  it("sends the person's answer on with the buddy's own access, when its agent can switch", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const service = new ProviderService(new ProviderRegistry([new FakeAdapter()]));
    const reactor = new ProviderReactor(engine, service);
    let n = 0;
    const dispatch = async (command: Record<string, unknown>) => {
      n += 1;
      const receipt = await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000007${String(n).padStart(2, "0")}`),
        command: command as never,
      });
      expect(receipt.error).toBeUndefined();
    };
    await dispatch({ type: "project.register", path: "/workspace/answer" });
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: (await engine.projection()).projects[0]?.projectId,
      path: "/workspace/answer-tree",
      workspaceRoot: "/workspace",
      branch: "feature/answer",
    });
    await dispatch({
      type: "thread.start",
      threadId,
      worktreeId,
      provider: "codex",
      cwd: "/workspace/answer-tree",
      permissionMode: "read-only",
      unattended: true,
    });
    await reactor.waitForIdle();
    const buddy = { buddyId: "pip", name: "Pip", color: "sky", role: "buddy", engine: { mode: "auto" }, handoffs: [] };
    await dispatch({ type: "buddy.create", buddy: { ...buddy, permissionMode: "full-access", maxActiveJobs: 1 } });
    await dispatch({ type: "buddy.chat.thread", buddyId: "pip", threadId });
    const answered = async (requestId: string) => {
      const questions = [{ id: "answer", question: "Go ahead?", options: [], isOther: true }];
      const request = { requestId, threadId, kind: "user-input", payload: { questions } };
      await dispatch({ type: "thread.request", request });
      await dispatch({ type: "thread.user-input", threadId, requestId, answers: { answer: "Yes" } });
      await reactor.waitForIdle();
      return (await engine.projection()).queuedMessages?.at(-1);
    };
    await dispatch({ type: "thread.status", threadId, status: "working", capabilities: {} });
    expect((await answered("zli-ask-1"))?.permissionMode).toBeUndefined();
    const capabilities = { permissionSwitch: "in-session" };
    await dispatch({ type: "thread.status", threadId, status: "working", capabilities });
    expect(await answered("zli-ask-2")).toMatchObject({ permissionMode: "full-access" });
    reactor.stop();
    await service.stopAll();
    service.dispose();
  });

  it("says how an app card went in the group it came from, without ending the wait for the buddy's answer", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const service = new ProviderService(new ProviderRegistry([new FakeAdapter()]));
    const reactor = new ProviderReactor(engine, service);
    let n = 0;
    const dispatch = async (command: Record<string, unknown>) => {
      n += 1;
      const receipt = await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000009${String(n).padStart(2, "0")}`),
        command: command as never,
      });
      expect(receipt.error).toBeUndefined();
    };
    await dispatch({ type: "project.register", path: "/workspace/cards" });
    const projectId = (await engine.projection()).projects[0]?.projectId;
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId,
      path: "/workspace/cards-tree",
      workspaceRoot: "/workspace",
      branch: "feature/cards",
    });
    await dispatch({ type: "thread.start", threadId, worktreeId, provider: "codex", cwd: "/workspace/cards-tree" });
    await reactor.waitForIdle();
    await dispatch({
      type: "buddy.create",
      buddy: {
        buddyId: "pip",
        name: "Pip",
        color: "sky",
        role: "buddy",
        engine: { mode: "auto" },
        permissionMode: "full-access",
        maxActiveJobs: 1,
        handoffs: [],
      },
    });
    await dispatch({ type: "buddy.chat.thread", buddyId: "pip", threadId });
    await dispatch({
      type: "buddies.group.create",
      group: { groupId: "g1", name: "Checkout", buddyIds: ["pip"], leadId: "pip" },
    });
    const asks = async (messageId: string, text: string) => {
      await dispatch({ type: "thread.message", message: { messageId, threadId, role: "user", text } });
      await dispatch({ type: "thread.status", threadId, status: "working" });
    };
    const discardCard = async () => {
      await reactor.askAppAction({ worktreeId, tool: "COMPOSIO_MULTI_EXECUTE_TOOL", params: {} });
      const card = (await engine.projection()).requests?.at(-1);
      await dispatch({ type: "thread.respond", threadId, requestId: card?.requestId, decision: { approved: false } });
      await reactor.waitForIdle();
      return (await engine.projection()).buddyMessages?.at(-1);
    };

    await dispatch({ type: "buddies.team.send", messageId: "team-1", text: "Mail the client", groupId: "g1" });
    await asks("log-1", "Mail the client");
    expect(await discardCard()).toMatchObject({ team: "team-1", progress: true });
    await dispatch({ type: "buddy.chat.reply", buddyId: "pip", messageId: "r1", text: "It is ready.", team: "team-1" });
    expect(await discardCard()).toMatchObject({ team: "team-1", text: "Discarded. Nothing was sent." });

    await dispatch({ type: "buddy.chat.send", buddyId: "pip", messageId: "own", text: "Mail my mother" });
    await asks("log-2", "Mail my mother");
    expect((await discardCard())?.team).toBeUndefined();

    // A draft for the group replaces the group's older one, not the one in the buddy's own chat.
    const draft = () => reactor.askAppAction({ worktreeId, tool: "COMPOSIO_MULTI_EXECUTE_TOOL", params: {} });
    await draft();
    await dispatch({ type: "buddies.team.send", messageId: "team-2", text: "Mail the team", groupId: "g1" });
    await asks("log-3", "Mail the team");
    await draft();
    await draft();
    const from = (await engine.projection()).requests?.map((request) => request.payload.buddyMessageId);
    expect(from).toEqual(["own", "team-2:pip"]);

    // A web job has a chat of its own in the buddy's home. Its revised draft replaces its older one there.
    const jobThread = ThreadId.parse("33333333-3333-4333-8333-333333333399");
    await dispatch({ type: "buddy.home", buddyId: "pip", worktreeId, path: "/workspace/cards-tree" });
    const job = { threadId: jobThread, worktreeId, provider: "codex", cwd: "/workspace/cards-tree" };
    await dispatch({ type: "thread.start", ...job, shareWorktree: true });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.status", threadId, status: "idle" });
    await dispatch({ type: "thread.status", threadId: jobThread, status: "working" });
    await draft();
    const [first] = (await engine.projection()).requests?.filter((request) => request.threadId === jobThread) ?? [];
    await draft();
    const left = (await engine.projection()).requests?.filter((request) => request.threadId === jobThread);
    expect(left).toHaveLength(1);
    expect(left?.[0]?.requestId).not.toBe(first?.requestId);
    reactor.stop();
    await service.stopAll();
    service.dispose();
  });

  it("turns durable thread intents into provider sessions and projected messages", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);

    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000901"),
      command: { type: "project.register", path: "C:\\workspace\\provider" },
    });
    const registeredProject = (await engine.projection()).projects[0];
    if (!registeredProject) throw new Error("Expected the registered project in the projection.");
    const projectId = ProjectId.parse(registeredProject.projectId);
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000902"),
      command: {
        type: "worktree.create",
        worktreeId,
        projectId,
        path: "C:\\workspace\\provider-tree",
        workspaceRoot: "C:\\workspace",
        branch: "feature/provider",
      },
    });
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000903"),
      command: { type: "thread.start", threadId, worktreeId, provider: "codex", cwd: "C:\\workspace\\provider-tree" },
    });
    await reactor.waitForIdle();

    expect(adapter.started).toBe(true);
    expect((await engine.projection()).threads[0]).toMatchObject({ threadId, status: "idle", worktreeId });

    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000904"),
      command: { type: "thread.send", threadId, text: "run tests" },
    });
    await reactor.waitForIdle();
    adapter.emit({
      type: "assistant.delta",
      threadId: ThreadId.parse(threadId),
      turnId: "provider-turn",
      text: "Tests are running.",
    });
    await reactor.waitForIdle();

    expect((await engine.projection()).messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ threadId, role: "user", text: "run tests" }),
        expect.objectContaining({ threadId, role: "assistant", text: "Tests are running." }),
      ]),
    );
    // Another agent's message is that agent's in the chat, not the person's.
    const sender = ThreadId.parse("10000000-0000-4000-8000-000000000999");
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000906"),
      command: { type: "thread.send", threadId, text: "Docs are done.", fromThreadId: sender },
    });
    await reactor.waitForIdle();
    expect((await engine.projection()).messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "agent", sourceThreadId: sender, prompted: true, text: "Docs are done." }),
      ]),
    );
    adapter.emit({ type: "approval.requested", threadId, requestId: "approval-1", payload: { command: "git status" } });
    await reactor.waitForIdle();
    expect((await engine.projection()).requests).toEqual([
      expect.objectContaining({ requestId: "approval-1", kind: "approval" }),
    ]);
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000905"),
      command: { type: "thread.respond", threadId, requestId: "approval-1", decision: { approved: true } },
    });
    await reactor.waitForIdle();
    expect(adapter.responded).toBe(true);
    expect((await engine.projection()).requests).toEqual([]);

    adapter.emit({
      type: "turn.started",
      threadId,
      turnId: "00000000-0000-4000-8000-0000000009a1",
    });
    await reactor.waitForIdle();
    expect((await engine.projection()).threads[0]).toMatchObject({ status: "working" });
    adapter.emit({
      type: "provider.error",
      message: "Grok Build CLI denied a tool call, which this adapter does not approve.",
    });
    await reactor.waitForIdle();
    expect((await engine.projection()).threads[0]).toMatchObject({ status: "working" });

    adapter.emit({ type: "session.closed", threadId, reason: "provider process exited" });
    await reactor.waitForIdle();
    expect((await engine.projection()).threads[0]).toMatchObject({ threadId, status: "stopped" });

    reactor.stop();
    await service.stopAll();
    service.dispose();
  });
  it("merges streamed fragments, records the prompt first, and reports real failure text", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);

    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000911"),
      command: { type: "project.register", path: "C:\\workspace\\stream" },
    });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000912"),
      command: {
        type: "worktree.create",
        worktreeId,
        projectId: ProjectId.parse(project.projectId),
        path: "C:\\workspace\\stream-tree",
        workspaceRoot: "C:\\workspace",
        branch: "feature/stream",
      },
    });
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000913"),
      command: { type: "thread.start", threadId, worktreeId, provider: "codex", cwd: "C:\\workspace\\stream-tree" },
    });
    await reactor.waitForIdle();
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000914"),
      command: { type: "thread.send", threadId, text: "say pong" },
    });
    await reactor.waitForIdle();
    for (const text of ["P", "ON", "G"]) adapter.emit({ type: "assistant.delta", threadId, turnId: "turn-a", text });
    await reactor.waitForIdle();
    adapter.emit({ type: "assistant.delta", threadId, turnId: "turn-a", text: "!" });
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-a", status: "completed" });
    await reactor.waitForIdle();

    const messages = ((await engine.projection()).messages ?? []).filter((message) => message.threadId === threadId);
    expect(messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "say pong"],
      ["assistant", "PONG!"],
    ]);

    adapter.emit({ type: "provider.error", threadId, message: "Grok Build CLI exited (1): not logged in" });
    await reactor.waitForIdle();
    expect((await engine.projection()).threads[0]).toMatchObject({
      status: "failed",
      errorMessage:
        "Grok Build CLI exited (1): not logged in Sign in to Codex in a terminal (run `codex login`), then try again.",
    });

    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000915"),
      command: { type: "thread.status", threadId, status: "idle" },
    });
    expect((await engine.projection()).threads[0]?.errorMessage).toBeUndefined();
    reactor.stop();
    service.dispose();

    const restartedService = new ProviderService(new ProviderRegistry([new FakeAdapter()]));
    const restartedReactor = new ProviderReactor(engine, restartedService);
    await restartedReactor.reconcileOrphanedThreads();
    expect((await engine.projection()).threads[0]).toMatchObject({ status: "stopped" });
    expect((await engine.projection()).threads[0]?.errorMessage).toContain("restarted");
    restartedReactor.stop();
    restartedService.dispose();
  });
  it("links a chat's new agent to the thread it carries on, and gives it the conversation before the message", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);
    const dispatch = (n: number, command: Record<string, unknown>) =>
      engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000009${String(n).padStart(2, "0")}`),
        command: command as never,
      });

    await dispatch(60, { type: "project.register", path: "C:\\workspace\\takeover" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch(61, {
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\takeover-tree",
      workspaceRoot: "C:\\workspace",
      branch: "feature/takeover",
    });
    const first = ThreadId.parse("10000000-0000-4000-8000-000000000971");
    await dispatch(62, { type: "thread.start", threadId: first, worktreeId, provider: "codex", cwd: "C:\\x" });
    await reactor.waitForIdle();
    await dispatch(63, { type: "thread.stop", threadId: first });
    await reactor.waitForIdle();
    await dispatch(64, {
      type: "thread.start",
      threadId,
      worktreeId,
      provider: "codex",
      cwd: "C:\\x",
      continues: first,
      shareWorktree: true,
    });
    await reactor.waitForIdle();
    expect((await engine.projection()).threads.find((entry) => entry.threadId === threadId)?.continues).toBe(first);
    await expect(
      dispatch(65, {
        type: "thread.start",
        threadId: ThreadId.parse("10000000-0000-4000-8000-000000000972"),
        worktreeId,
        provider: "codex",
        cwd: "C:\\x",
        continues: ThreadId.parse("10000000-0000-4000-8000-000000000979"),
        shareWorktree: true,
      }),
    ).resolves.toMatchObject({ error: { message: expect.stringContaining("Thread does not exist") } });

    await dispatch(66, {
      type: "thread.queue",
      threadId,
      queueId: "q-takeover",
      text: "Redeploy it",
      context: "You are taking over this chat.",
    });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.at(-1)?.text).toBe("You are taking over this chat.\n\nRedeploy it");
    expect((await engine.projection()).messages?.filter((message) => message.threadId === threadId)).toEqual([
      expect.objectContaining({ role: "user", text: "Redeploy it" }),
    ]);
  });

  it("gives a session's first turn its own project's notes, without credentials, and later turns none", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);
    const dispatch = (n: number, command: Record<string, unknown>) =>
      engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000008${String(n).padStart(2, "0")}`),
        command: command as never,
      });

    await dispatch(10, { type: "project.register", path: "C:\\workspace\\notes" });
    await dispatch(11, { type: "project.register", path: "C:\\workspace\\other" });
    const [project, other] = (await engine.projection()).projects;
    if (!project || !other) throw new Error("Expected both projects in the projection.");
    await dispatch(12, {
      type: "project.notes.set",
      projectId: other.projectId,
      notes: { decisions: "OTHER PROJECT SECRET PLAN" },
    });
    await dispatch(13, {
      type: "project.notes.set",
      projectId: project.projectId,
      notes: { commands: "pnpm test\nAPI_KEY=abcd1234efgh", architecture: "  ", decisions: "Use SQLite." },
    });
    expect((await engine.projection()).projects.find((entry) => entry.projectId === project.projectId)?.notes).toEqual({
      commands: "pnpm test\nAPI_KEY=abcd1234efgh",
      decisions: "Use SQLite.",
      updatedAt: expect.any(String),
    });
    await dispatch(14, {
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\notes-tree",
      workspaceRoot: "C:\\workspace",
      branch: "main",
    });
    await dispatch(15, { type: "thread.start", threadId, worktreeId, provider: "codex", cwd: "C:\\x" });
    await reactor.waitForIdle();

    await dispatch(16, { type: "thread.queue", threadId, queueId: "q-1", text: "Fix the build", context: "BRIEF" });
    await reactor.waitForIdle();
    const first = adapter.turnInputs.at(-1)?.text ?? "";
    expect(first).toMatch(/^<project-notes>[\s\S]*## Development commands\n\npnpm test\nAPI_KEY=\[secret removed\]/u);
    expect(first).toContain("## Decisions\n\nUse SQLite.");
    expect(first).not.toContain("abcd1234efgh");
    expect(first).not.toContain("OTHER PROJECT");
    expect(first).not.toContain("Architecture");
    expect(first).toMatch(/<\/project-notes>\n\nBRIEF\n\nFix the build$/u);

    adapter.emit({ type: "turn.completed", threadId, turnId: "provider-turn", status: "completed" });
    await reactor.waitForIdle();
    await dispatch(17, { type: "thread.queue", threadId, queueId: "q-2", text: "And the tests" });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.at(-1)?.text).toBe("And the tests");
  });

  it("passes permission mode and model to the session, attachments to the turn, and records tool activity in order", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);

    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000921"),
      command: { type: "project.register", path: "C:\\workspace\\activity" },
    });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000922"),
      command: {
        type: "worktree.create",
        worktreeId,
        projectId: ProjectId.parse(project.projectId),
        path: "C:\\workspace\\activity-tree",
        workspaceRoot: "C:\\workspace",
        branch: "feature/activity",
      },
    });
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000923"),
      command: {
        type: "thread.start",
        threadId,
        worktreeId,
        provider: "codex",
        cwd: "C:\\workspace\\activity-tree",
        permissionMode: "supervised",
        model: "gpt-5",
      },
    });
    await reactor.waitForIdle();
    expect(adapter.startInputs).toEqual([
      expect.objectContaining({
        threadId,
        cwd: "C:\\workspace\\activity-tree",
        worktreeId,
        permissionMode: "supervised",
        model: "gpt-5",
      }),
    ]);

    const image = { name: "shot.png", mimeType: "image/png" as const, path: "C:\\zli\\attachments\\shot.png" };
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("10000000-0000-4000-8000-000000000924"),
      command: { type: "thread.send", threadId, text: "fix the layout", attachments: [image] },
    });
    await reactor.waitForIdle();
    expect(adapter.turnInputs).toEqual([
      {
        threadId,
        text: promptWithAttachments("fix the layout", [image]),
        attachments: [image],
      },
    ]);
    expect(adapter.turnInputs[0]?.text).toContain("C:\\zli\\attachments\\shot.png");
    expect((await engine.projection()).messages).toEqual([
      expect.objectContaining({ role: "user", text: "fix the layout", attachments: [image] }),
    ]);

    adapter.emit({ type: "assistant.delta", threadId, turnId: "turn-b", text: "Checking tests." });
    adapter.emit({
      type: "activity",
      threadId,
      turnId: "turn-b",
      activity: { activityId: "call-1", kind: "command", title: "npm test", status: "running" },
    });
    await reactor.waitForIdle();
    adapter.emit({
      type: "activity",
      threadId,
      turnId: "turn-b",
      activity: {
        activityId: "call-1",
        kind: "command",
        title: "npm test",
        detail: "1 failed\n\n",
        status: "failed",
        connector: { server: "linear", reason: "sign-in" },
      },
    });
    adapter.emit({
      type: "activity",
      threadId,
      activity: {
        activityId: "multi\nline",
        kind: "file-read",
        title: "   ",
        status: "completed",
        files: ["a.ts", ""],
      },
    });
    await reactor.waitForIdle();

    const projection = await engine.projection();
    expect(projection.messages?.map((message) => [message.role, message.text])).toEqual([
      ["user", "fix the layout"],
      ["assistant", "Checking tests."],
    ]);
    expect(projection.activities).toEqual([
      {
        activityId: `${threadId}:call-1`,
        threadId,
        turnId: "turn-b",
        kind: "command",
        title: "npm test",
        detail: "1 failed",
        status: "failed",
        textOffset: 15,
        connector: { server: "linear", reason: "sign-in" },
        startedAt: expect.any(String),
        completedAt: expect.any(String),
      },
      {
        activityId: expect.stringMatching(new RegExp(`^${threadId}:[0-9a-f]{40}$`, "u")),
        threadId,
        kind: "file-read",
        title: "Tool call",
        status: "completed",
        files: ["a.ts"],
        startedAt: expect.any(String),
        completedAt: expect.any(String),
      },
    ]);

    reactor.stop();
    await service.stopAll();
    service.dispose();
  });
  it("stops a deleted session's provider and drops its late output", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);
    const sessionId = "00000000-0000-4000-8000-000000000990";
    const dispatch = (suffix: string, command: Record<string, unknown>) =>
      engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000009${suffix}`),
        command,
      } as never);

    await dispatch("71", { type: "project.register", path: "C:\\workspace\\provider" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch("72", {
      type: "worktree.create",
      worktreeId,
      projectId: project.projectId,
      path: "C:\\workspace\\provider-tree",
      workspaceRoot: "C:\\workspace",
      branch: "feature/provider",
    });
    await dispatch("73", {
      type: "thread.start",
      threadId,
      worktreeId,
      provider: "codex",
      cwd: "C:\\workspace\\provider-tree",
      sessionId,
    });
    await reactor.waitForIdle();
    expect(adapter.started).toBe(true);

    await dispatch("74", { type: "session.delete", sessionId });
    await reactor.waitForIdle();
    expect(adapter.started).toBe(false);

    const before = (await engine.projection()).lastSequence;
    adapter.emit({ type: "assistant.delta", threadId, turnId: "late", text: "late text" });
    adapter.emit({ type: "session.closed", threadId, reason: "gone" });
    await reactor.waitForIdle();
    const after = await engine.projection();
    expect(after.threads).toEqual([]);
    expect(after.lastSequence).toBe(before);
    reactor.stop();
  });
});

describe("ProviderReactor resume", () => {
  async function setup(adapter: FakeAdapter, options: ConstructorParameters<typeof ProviderReactor>[3] = {}) {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service, undefined, options);
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`40000000-0000-4000-8000-0000000009${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    await dispatch({ type: "project.register", path: "C:\\workspace\\resume" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\resume-tree",
      workspaceRoot: "C:\\workspace",
      branch: "feature/resume",
    });
    await dispatch({
      type: "thread.start",
      threadId,
      worktreeId,
      provider: "codex",
      cwd: "C:\\workspace\\resume-tree",
    });
    await reactor.waitForIdle();
    const thread = async () => (await engine.projection()).threads[0];
    const messages = async () =>
      ((await engine.projection()).messages ?? []).map((message) => [message.role, message.text]);
    const cleanup = async () => {
      reactor.stop();
      await service.stopAll();
      service.dispose();
    };
    return { engine, reactor, dispatch, thread, messages, cleanup };
  }

  class IdentifiedAdapter extends FakeAdapter {
    failResumeAtStart = false;
    override async startSession(input: ProviderSessionStart): Promise<ProviderSession> {
      this.startInputs.push(input);
      if (input.resumeSessionId && this.failResumeAtStart) throw new Error("No conversation found");
      this.started = true;
      const providerSessionId = input.resumeSessionId ?? `conv-${this.startInputs.length}`;
      return { threadId: input.threadId, provider: this.provider, cwd: input.cwd, status: "idle", providerSessionId };
    }
  }

  class ForkingAdapter extends IdentifiedAdapter {
    canFork = true;
    override async startSession(input: ProviderSessionStart): Promise<ProviderSession> {
      if (!input.forkSessionId) return super.startSession(input);
      this.startInputs.push(input);
      if (!this.canFork) throw new Error("cannot fork");
      return {
        threadId: input.threadId,
        provider: this.provider,
        cwd: input.cwd,
        status: "idle",
        providerSessionId: `fork-of-${input.forkSessionId}`,
        forked: true,
      };
    }
  }

  const sideId = ThreadId.parse("00000000-0000-4000-8000-000000000905");
  async function askSide(adapter: ForkingAdapter) {
    const { reactor, dispatch, engine, cleanup } = await setup(adapter);
    await dispatch({
      type: "thread.start",
      threadId: sideId,
      worktreeId,
      provider: "codex",
      cwd: "C:\\workspace\\resume-tree",
      shareWorktree: true,
      forkOf: threadId,
    });
    await dispatch({
      type: "thread.queue",
      queueId: "side-1",
      threadId: sideId,
      text: "Which file?",
      context: "SIDE RULES",
      forkContext: "MAIN CHAT AS TEXT",
    });
    await reactor.waitForIdle();
    const side = (await engine.projection()).threads.find((entry) => entry.threadId === sideId);
    return { side, sent: adapter.turnInputs.at(-1)?.text ?? "", cleanup };
  }

  it("forks the main chat's own session for a side chat, and skips the conversation text it already has", async () => {
    const adapter = new ForkingAdapter();
    const { side, sent, cleanup } = await askSide(adapter);
    expect(adapter.startInputs.at(-1)).toMatchObject({ threadId: sideId, forkSessionId: "conv-1" });
    expect(side).toMatchObject({ forkOf: threadId, forked: "native", providerSessionId: "fork-of-conv-1" });
    expect(sent).toContain("SIDE RULES");
    expect(sent).toContain("Which file?");
    expect(sent).not.toContain("MAIN CHAT AS TEXT");
    await cleanup();
  });

  it("starts an empty side chat that reads the conversation as text when the agent cannot fork", async () => {
    const adapter = new ForkingAdapter();
    adapter.canFork = false;
    const { side, sent, cleanup } = await askSide(adapter);
    expect(adapter.startInputs.at(-1)).not.toHaveProperty("forkSessionId");
    expect(side).toMatchObject({ forkOf: threadId, forked: "copy", status: "working" });
    expect(sent).toContain("MAIN CHAT AS TEXT");
    expect(sent).toContain("SIDE RULES");
    expect(sent.indexOf("MAIN CHAT AS TEXT")).toBeLessThan(sent.indexOf("Which file?"));
    await cleanup();
  });

  const nextId = ThreadId.parse("00000000-0000-4000-8000-000000000906");
  /** The chat goes on with an agent that brought its session from another machine. */
  async function arrive(adapter: ForkingAdapter) {
    const made = await setup(adapter);
    await made.dispatch({
      type: "thread.message",
      message: { messageId: "old-1", threadId, role: "user", text: "SAID BEFORE THE MOVE" },
    });
    await made.dispatch({ type: "thread.stop", threadId });
    await made.reactor.waitForIdle();
    await made.dispatch({
      type: "thread.start",
      threadId: nextId,
      worktreeId,
      provider: "codex",
      cwd: "C:\\workspace\\resume-tree",
      continues: threadId,
      carries: "carried-1",
    });
    await made.reactor.waitForIdle();
    const next = async () => (await made.engine.projection()).threads.find((entry) => entry.threadId === nextId);
    const ask = async () => {
      await made.dispatch({
        type: "thread.queue",
        queueId: crypto.randomUUID(),
        threadId: nextId,
        text: "Go on",
        context: "MOVED HERE",
        forkContext: "CHAT AS TEXT",
      });
      await made.reactor.waitForIdle();
      return adapter.turnInputs.at(-1)?.text ?? "";
    };
    return { ...made, next, ask };
  }

  it("starts a chat from another machine on the session it brought, also after a stop before its first turn", async () => {
    const adapter = new ForkingAdapter();
    const { next, ask, dispatch, reactor, cleanup } = await arrive(adapter);
    expect(adapter.startInputs.at(-1)).toMatchObject({ threadId: nextId, forkSessionId: "carried-1" });
    expect(await next()).toMatchObject({ forked: "native", status: "idle" });
    // Agents write a copied session only once they answer in it, so there is nothing to resume yet.
    await dispatch({ type: "thread.stop", threadId: nextId });
    await reactor.waitForIdle();
    const sent = await ask();
    expect(adapter.startInputs.at(-1)).toMatchObject({ threadId: nextId, forkSessionId: "carried-1" });
    expect(sent).toContain("MOVED HERE");
    expect(sent).not.toContain("CHAT AS TEXT");
    await cleanup();
  });

  it("reads the chat as text when the agent refuses the session it brought", async () => {
    const adapter = new ForkingAdapter();
    adapter.canFork = false;
    const { next, ask, messages, cleanup } = await arrive(adapter);
    expect(await next()).toMatchObject({ forked: "copy", status: "idle" });
    expect((await messages()).at(-1)?.[1]).toContain("could not open its session from the other machine");
    expect(await ask()).toContain("CHAT AS TEXT");
    await cleanup();
  });

  it("gives the whole chat back when the brought session is refused on the first turn", async () => {
    const adapter = new ForkingAdapter();
    const { ask, cleanup } = await arrive(adapter);
    const send = adapter.sendTurn.bind(adapter);
    let refused = false;
    adapter.sendTurn = async (input) => {
      if (refused) return send(input);
      refused = true;
      throw new Error("No conversation found");
    };
    const sent = await ask();
    expect(adapter.startInputs.at(-1)).not.toHaveProperty("forkSessionId");
    expect(sent).toContain("SAID BEFORE THE MOVE");
    expect(sent).toContain("Go on");
    await cleanup();
  });

  it("records the agent's conversation id and resumes it when an ended chat gets a message", async () => {
    const adapter = new IdentifiedAdapter();
    const { reactor, dispatch, thread, messages, cleanup } = await setup(adapter);
    expect(await thread()).toMatchObject({ status: "idle", providerSessionId: "conv-1" });

    adapter.emit({ type: "session.identified", threadId, providerSessionId: "conv-renamed" });
    await reactor.waitForIdle();
    expect((await thread())?.providerSessionId).toBe("conv-renamed");

    await dispatch({ type: "thread.stop", threadId });
    await reactor.waitForIdle();
    expect((await thread())?.status).toBe("stopped");

    await dispatch({ type: "thread.queue", queueId: "r1", threadId, text: "keep going" });
    await reactor.waitForIdle();
    expect(adapter.startInputs.at(-1)).toMatchObject({
      resumeSessionId: "conv-renamed",
      cwd: "C:\\workspace\\resume-tree",
    });
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["keep going"]);
    expect(await thread()).toMatchObject({ status: "working", providerSessionId: "conv-renamed" });
    expect(await messages()).toEqual([["user", "keep going"]]);
    await cleanup();
  });

  it("starts a fresh conversation in the same chat when the CLI refuses the earlier one at startup", async () => {
    const adapter = new IdentifiedAdapter();
    adapter.failResumeAtStart = true;
    const { reactor, dispatch, thread, messages, cleanup } = await setup(adapter);
    await dispatch({ type: "thread.stop", threadId });
    await reactor.waitForIdle();

    await dispatch({ type: "thread.queue", queueId: "r1", threadId, text: "still there?" });
    await reactor.waitForIdle();
    expect(adapter.startInputs.map((input) => input.resumeSessionId)).toEqual([undefined, "conv-1", undefined]);
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["still there?"]);
    expect(await thread()).toMatchObject({ status: "working", providerSessionId: "conv-3" });
    const log = await messages();
    expect(log).toHaveLength(2);
    expect(log[0]?.[0]).toBe("system");
    expect(log[0]?.[1]).toContain("could not be resumed");
    expect(log[1]).toEqual(["user", "still there?"]);
    await cleanup();
  });

  it("keeps the recap for the next message when a compact finds the conversation gone", async () => {
    const adapter = new IdentifiedAdapter();
    const { reactor, dispatch, thread, messages, cleanup } = await setup(adapter);
    await dispatch({ type: "thread.queue", queueId: "r0", threadId, text: "SAID BEFORE" });
    await reactor.waitForIdle();
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-1", status: "completed" });
    await reactor.waitForIdle();
    adapter.failResumeAtStart = true;
    await dispatch({ type: "thread.stop", threadId });
    await reactor.waitForIdle();
    adapter.turnInputs.length = 0;

    await dispatch({ type: "thread.queue", queueId: "r1", threadId, text: "/compact keep it" });
    await dispatch({ type: "thread.queue", queueId: "r2", threadId, text: "carry on" });
    await reactor.waitForIdle();
    await reactor.waitForIdle();
    expect(adapter.turnInputs).toHaveLength(1);
    expect(adapter.turnInputs[0]?.text).toContain("SAID BEFORE");
    expect(adapter.turnInputs[0]?.text).toContain("carry on");
    expect((await messages()).slice(-3)).toEqual([
      ["user", "/compact keep it"],
      ["assistant", "Nothing to compact."],
      ["user", "carry on"],
    ]);
    expect((await thread())?.status).toBe("working");
    await cleanup();
  });

  it("records a turn the person stopped as stopped", async () => {
    const adapter = new IdentifiedAdapter();
    const { engine, reactor, dispatch, cleanup } = await setup(adapter);
    await dispatch({ type: "thread.queue", queueId: "r0", threadId, text: "/compact" });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.interrupt", threadId });
    await reactor.waitForIdle();
    expect((await engine.projection()).turns).toMatchObject([{ status: "stopped" }]);
    await cleanup();
  });

  it("starts over and sends the message again when the first resumed turn fails", async () => {
    const adapter = new (class extends IdentifiedAdapter {
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        const resumed = this.startInputs.at(-1)?.resumeSessionId;
        if (resumed)
          queueMicrotask(() => this.emit({ type: "session.closed", threadId, reason: "No conversation found" }));
        return { turnId: `turn-${this.turnInputs.length}` };
      }
    })();
    const { reactor, dispatch, thread, messages, cleanup } = await setup(adapter);
    await dispatch({ type: "thread.stop", threadId });
    await reactor.waitForIdle();

    await dispatch({ type: "thread.queue", queueId: "r1", threadId, text: "pick it up" });
    await reactor.waitForIdle();
    await reactor.waitForIdle();
    expect(adapter.startInputs.map((input) => input.resumeSessionId)).toEqual([undefined, "conv-1", undefined]);
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["pick it up", "pick it up"]);
    expect((await thread())?.status).toBe("working");
    const log = await messages();
    expect(log.filter(([role]) => role === "user")).toEqual([["user", "pick it up"]]);
    expect(log.filter(([role]) => role === "system")).toHaveLength(1);
    await cleanup();
  });

  it("leaves interrupted native delegation for manual review after a restart", async () => {
    const first = new IdentifiedAdapter();
    const { engine, reactor, dispatch, cleanup } = await setup(first);
    await dispatch({ type: "thread.queue", queueId: "delegate", threadId, text: "Delegate" });
    await reactor.waitForIdle();
    first.emit({
      type: "activity",
      threadId,
      activity: { activityId: "child", kind: "tool", title: "Task", subAgent: "Review", status: "running" },
    });
    await reactor.waitForIdle();
    reactor.stop();
    const next = new IdentifiedAdapter();
    const service = new ProviderService(new ProviderRegistry([next]));
    const restarted = new ProviderReactor(engine, service);
    await restarted.reconcileOrphanedThreads();
    await restarted.waitForIdle();
    expect(next.turnInputs).toHaveLength(0);
    expect((await engine.projection()).activities?.[0]).toMatchObject({ status: "failed", detail: "Stopped" });
    restarted.stop();
    service.dispose();
    await cleanup();
  });

  it("picks a turn cut off by a restart up again, but not one from long ago", async () => {
    for (const [hoursLater, expectResume] of [
      [0, true],
      [2, false],
    ] as const) {
      const first = new IdentifiedAdapter();
      const { engine, reactor, dispatch, cleanup } = await setup(first);
      await dispatch({ type: "thread.queue", queueId: `r${hoursLater}`, threadId, text: "long job" });
      await reactor.waitForIdle();
      expect((await engine.projection()).threads[0]?.status).toBe("working");
      // ZLI goes away mid-turn: the next run has no process behind the chat.
      reactor.stop();
      const next = new IdentifiedAdapter();
      const service = new ProviderService(new ProviderRegistry([next]));
      const later = Date.now() + hoursLater * 60 * 60_000;
      const restarted = new ProviderReactor(engine, service, undefined, { now: () => later });
      await restarted.reconcileOrphanedThreads();
      await restarted.waitForIdle();
      const thread = (await engine.projection()).threads[0];
      if (expectResume) {
        expect(next.startInputs.map((input) => input.resumeSessionId)).toEqual(["conv-1"]);
        expect(next.turnInputs.map((input) => input.text)).toEqual([CONTINUE_PROMPT]);
        expect(thread?.status).toBe("working");
      } else {
        expect(next.startInputs).toEqual([]);
        expect(thread?.status).toBe("stopped");
      }
      restarted.stop();
      service.dispose();
      await cleanup();
    }
  });

  it("does not pick up work the person stopped when ZLI restarts before the stop lands, until they send again", async () => {
    const first = new (class extends IdentifiedAdapter {
      override interruptTurn(): Promise<void> {
        // ZLI goes away before the agent answers the stop.
        return new Promise(() => undefined);
      }
    })();
    const { engine, reactor, dispatch, cleanup } = await setup(first);
    await dispatch({ type: "thread.queue", queueId: "x1", threadId, text: "long job" });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.interrupt", threadId });
    expect((await engine.projection()).threads[0]).toMatchObject({ status: "working", stopRequested: true });
    // ZLI goes away with the stop unanswered. The next run knows only what the log kept.
    reactor.stop();
    await engine.rebuildProjection();
    const next = new IdentifiedAdapter();
    const service = new ProviderService(new ProviderRegistry([next]));
    const restarted = new ProviderReactor(engine, service);
    await restarted.reconcileOrphanedThreads();
    await restarted.waitForIdle();
    expect(next.startInputs).toEqual([]);
    expect((await engine.projection()).threads[0]?.status).toBe("stopped");
    expect(((await engine.projection()).messages ?? []).map((message) => message.text).join("\n")).not.toContain(
      "asked it to continue",
    );

    // The person's next message picks it up and lifts the stop.
    await dispatch({ type: "thread.queue", queueId: "x2", threadId, text: "carry on" });
    await restarted.waitForIdle();
    expect(next.turnInputs.map((input) => input.text)).toEqual(["carry on"]);
    expect((await engine.projection()).threads[0]?.stopRequested).toBeUndefined();
    restarted.stop();
    service.dispose();
    await cleanup();
  });

  it("refuses ZLI's own pick-up once a stop has landed, so a stop that races it wins", async () => {
    const { engine, dispatch, cleanup } = await setup(new IdentifiedAdapter());
    await dispatch({ type: "thread.stop", threadId });
    const receipt = await dispatch({
      type: "thread.queue",
      queueId: "auto-1",
      threadId,
      text: CONTINUE_PROMPT,
      steer: true,
      unlessStopped: true,
    });
    expect(receipt.status).toBe("rejected");
    expect((await engine.projection()).queuedMessages ?? []).toEqual([]);
    await cleanup();
  });

  it("does not count a steer's interrupt as the person stopping the agent", async () => {
    const { engine, reactor, dispatch, cleanup } = await setup(new IdentifiedAdapter());
    await dispatch({ type: "thread.queue", queueId: "s1", threadId, text: "long job" });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.queue", queueId: "s2", threadId, text: "do this instead", steer: true });
    expect((await engine.projection()).threads[0]?.stopRequested).toBeUndefined();
    await cleanup();
  });

  it("leaves a turn that was asking the person something for them after a restart", async () => {
    const first = new IdentifiedAdapter();
    const { engine, reactor, dispatch, cleanup } = await setup(first);
    await dispatch({ type: "thread.queue", queueId: "w1", threadId, text: "clean the build folder" });
    await reactor.waitForIdle();
    first.emit({ type: "approval.requested", threadId, requestId: "approval-1", payload: { command: "rm -rf build" } });
    await reactor.waitForIdle();
    expect((await engine.projection()).requests).toHaveLength(1);
    reactor.stop();
    const next = new IdentifiedAdapter();
    const service = new ProviderService(new ProviderRegistry([next]));
    const restarted = new ProviderReactor(engine, service);
    await restarted.reconcileOrphanedThreads();
    await restarted.waitForIdle();
    expect(next.startInputs).toEqual([]);
    expect((await engine.projection()).threads[0]?.status).toBe("stopped");
    restarted.stop();
    service.dispose();
    await cleanup();
  });

  it("starts an agent that died mid-turn again by itself, once until a turn finishes", async () => {
    const adapter = new (class extends IdentifiedAdapter {
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        return { turnId: `turn-${this.turnInputs.length}` };
      }
    })();
    const { reactor, dispatch, thread, cleanup } = await setup(adapter);
    await dispatch({ type: "thread.queue", queueId: "a1", threadId, text: "long job" });
    await reactor.waitForIdle();

    adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    await reactor.waitForIdle();
    expect(adapter.startInputs.map((input) => input.resumeSessionId)).toEqual([undefined, "conv-1"]);
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["long job", CONTINUE_PROMPT]);
    expect(await thread()).toMatchObject({ status: "working", providerSessionId: "conv-1" });

    // Dying in the first turn after a resume reads as the conversation being refused: ZLI starts a fresh one
    // and sends the same message, after a recap of the conversation the fresh session does not have.
    adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    await reactor.waitForIdle();
    expect(adapter.startInputs.map((input) => input.resumeSessionId)).toEqual([undefined, "conv-1", undefined]);
    expect(adapter.turnInputs.map((input) => input.text).slice(0, 2)).toEqual(["long job", CONTINUE_PROMPT]);
    expect(adapter.turnInputs[2]?.text).toMatch(
      /^Your earlier session in this chat could not be reopened[\s\S]*<earlier-conversation>\n## User\n\nlong job\n<\/earlier-conversation>\n\n/u,
    );
    expect(adapter.turnInputs[2]?.text.endsWith(`\n\n${CONTINUE_PROMPT}`)).toBe(true);

    // Dying yet again before any turn finished leaves it for the person instead of starting over and over.
    adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    await reactor.waitForIdle();
    expect(adapter.turnInputs).toHaveLength(3);
    expect(await thread()).toMatchObject({ status: "stopped", errorMessage: "Codex exited (1)." });

    // A finished turn makes the next cut-off turn worth picking up again.
    await dispatch({ type: "thread.queue", queueId: "a2", threadId, text: "next job" });
    await reactor.waitForIdle();
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-4", status: "completed" });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.queue", queueId: "a3", threadId, text: "third job" });
    await reactor.waitForIdle();
    adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.map((input) => input.text).at(-1)).toBe(CONTINUE_PROMPT);
    await cleanup();
  });

  it("leaves a buddy's chat that died mid-turn, whose message goes to a new chat", async () => {
    const adapter = new (class extends IdentifiedAdapter {
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        return { turnId: `turn-${this.turnInputs.length}` };
      }
    })();
    const { reactor, dispatch, thread, cleanup } = await setup(adapter);
    await dispatch({
      type: "buddy.create",
      buddy: {
        buddyId: "pip",
        name: "Pip",
        color: "sky",
        role: "buddy",
        engine: { mode: "auto" },
        permissionMode: "supervised",
        maxActiveJobs: 1,
        handoffs: [],
      },
    });
    await dispatch({ type: "buddy.chat.thread", buddyId: "pip", threadId });
    await dispatch({ type: "thread.queue", queueId: "b1", threadId, text: "long answer" });
    await reactor.waitForIdle();
    adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["long answer"]);
    expect(await thread()).toMatchObject({ status: "stopped" });
    await cleanup();
  });

  it("picks up a cut-off turn before follow-ups that were queued behind it", async () => {
    const adapter = new (class extends IdentifiedAdapter {
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        return { turnId: `turn-${this.turnInputs.length}` };
      }
    })();
    const { reactor, dispatch, engine, cleanup } = await setup(adapter);
    await dispatch({ type: "thread.queue", queueId: "q1", threadId, text: "long job" });
    await reactor.waitForIdle();
    const followUps = ["then the docs", "then the tests", ...Array.from({ length: 18 }, (_, i) => `job ${i}`)];
    for (const [i, text] of followUps.entries())
      await dispatch({ type: "thread.queue", queueId: `q${i + 2}`, threadId, text });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["long job"]);

    adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["long job", CONTINUE_PROMPT]);
    expect((await engine.projection()).queuedMessages?.map((queued) => queued.text)).toEqual(followUps);

    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-2", status: "completed" });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["long job", CONTINUE_PROMPT, "then the docs"]);
    await cleanup();
  });

  it("does not start a turn the person stopped again when its process dies before the stop lands", async () => {
    const adapter = new (class extends IdentifiedAdapter {
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        return { turnId: `turn-${this.turnInputs.length}` };
      }
      override async interruptTurn(): Promise<void> {
        throw new Error("The agent did not answer the stop.");
      }
    })();
    const { reactor, dispatch, thread, cleanup } = await setup(adapter);
    await dispatch({ type: "thread.queue", queueId: "s1", threadId, text: "long job" });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.interrupt", threadId });
    await reactor.waitForIdle();

    adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["long job"]);
    expect(adapter.startInputs).toHaveLength(1);
    expect(await thread()).toMatchObject({ status: "stopped" });

    // The person picks it up by sending again.
    await dispatch({ type: "thread.queue", queueId: "s2", threadId, text: "carry on" });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["long job", "carry on"]);
    await cleanup();
  });

  it("starts the agent again on its conversation when a message follows a crash", async () => {
    const adapter = new (class extends IdentifiedAdapter {
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        return { turnId: `turn-${this.turnInputs.length}` };
      }
    })();
    // The person picks up by hand here; picking up by itself is tested below.
    const { reactor, dispatch, thread, cleanup } = await setup(adapter, { autoResume: false });
    await dispatch({ type: "thread.queue", queueId: "c1", threadId, text: "before the crash" });
    await reactor.waitForIdle();
    expect((await thread())?.status).toBe("working");

    adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    await reactor.waitForIdle();
    expect(await thread()).toMatchObject({ status: "stopped", errorMessage: "Codex exited (1)." });

    await dispatch({ type: "thread.queue", queueId: "c2", threadId, text: "after the crash" });
    await reactor.waitForIdle();
    expect(adapter.startInputs.map((input) => input.resumeSessionId)).toEqual([undefined, "conv-1"]);
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["before the crash", "after the crash"]);
    expect(await thread()).toMatchObject({ status: "working", providerSessionId: "conv-1" });

    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-2", status: "completed" });
    await reactor.waitForIdle();
    adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.queue", queueId: "c3", threadId, text: "and again" });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["before the crash", "after the crash", "and again"]);
    expect((await thread())?.status).toBe("working");
    await cleanup();
  });

  it("lets the Primary see a crash it could not pick up and a turn that failed, and no other end", async () => {
    const setUp = async () => {
      const adapter = new IdentifiedAdapter();
      const { reactor, engine, dispatch, thread, cleanup } = await setup(adapter, { autoResume: false });
      await dispatch({ type: "buddies.watch.set", on: true });
      await dispatch({ type: "thread.queue", queueId: "c1", threadId, text: "a job" });
      await reactor.waitForIdle();
      const seen = async () => {
        await reactor.waitForIdle();
        const state = await engine.projection();
        const later = Date.now() + 1_000;
        return findCases(state, new Set(), later).map((entry) => `${entry.kind}: ${watchLine(state, entry)}`);
      };
      return { adapter, dispatch, thread, seen, cleanup };
    };
    const crashed = await setUp();
    crashed.adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    expect(await crashed.seen()).toEqual(["failed: failed: Codex exited (1)."]);
    await crashed.cleanup();

    const closed = await setUp();
    closed.adapter.emit({ type: "session.closed", threadId, reason: "The account changed.", intentional: true });
    expect(await closed.seen()).toEqual([]);
    await closed.cleanup();

    const failed = await setUp();
    const turnId = (await failed.thread())?.activeTurnId ?? "turn-1";
    const errorMessage = "stream disconnected";
    failed.adapter.emit({ type: "turn.completed", threadId, turnId, status: "failed", errorMessage });
    expect(await failed.seen()).toEqual(["failed: failed: stream disconnected"]);
    expect((await failed.thread())?.status).toBe("failed");
    await failed.cleanup();
  });

  it("interrupts the new turn, not the one that died, when Stop follows a send after a crash", async () => {
    let releaseTurn: (() => void) | undefined;
    const adapter = new (class extends IdentifiedAdapter {
      readonly interrupted: (string | undefined)[] = [];
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        if (this.turnInputs.length > 1) await new Promise<void>((resolve) => (releaseTurn = resolve));
        return { turnId: `turn-${this.turnInputs.length}` };
      }
      override async interruptTurn(input?: { turnId?: string }): Promise<void> {
        this.interrupted.push(input?.turnId);
      }
    })();
    // The person sends after the crash here, so ZLI does not pick the turn up by itself.
    const { reactor, dispatch, thread, cleanup } = await setup(adapter, { autoResume: false });
    await dispatch({ type: "thread.queue", queueId: "c1", threadId, text: "first" });
    await reactor.waitForIdle();
    adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    await reactor.waitForIdle();

    await dispatch({ type: "thread.queue", queueId: "c2", threadId, text: "second" });
    await vi.waitFor(() => expect(releaseTurn).toBeDefined());
    await dispatch({ type: "thread.interrupt", threadId });
    releaseTurn?.();
    await reactor.waitForIdle();
    expect(adapter.interrupted.at(-1)).toBe("turn-2");
    expect((await thread())?.status).toBe("idle");
    await cleanup();
  });

  it("keeps refusing messages to an ended chat that has no conversation id", async () => {
    const adapter = new FakeAdapter();
    const { reactor, dispatch, cleanup } = await setup(adapter);
    await dispatch({ type: "thread.stop", threadId });
    await reactor.waitForIdle();
    expect(await dispatch({ type: "thread.queue", queueId: "r1", threadId, text: "hello" })).toMatchObject({
      status: "rejected",
      error: { message: expect.stringContaining("Start a new chat") },
    });
    await cleanup();
  });
});

describe("ProviderReactor open requests", () => {
  async function setup(adapter: FakeAdapter) {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`50000000-0000-4000-8000-0000000009${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    await dispatch({ type: "project.register", path: "C:\\workspace\\requests" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\requests-tree",
      workspaceRoot: "C:\\workspace",
      branch: "feature/requests",
    });
    await dispatch({
      type: "thread.start",
      threadId,
      worktreeId,
      provider: "codex",
      cwd: "C:\\workspace\\requests-tree",
    });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.send", threadId, text: "clean the build folder" });
    await reactor.waitForIdle();
    adapter.emit({
      type: "approval.requested",
      threadId,
      requestId: "approval-1",
      payload: { command: "rm -rf build" },
    });
    await reactor.waitForIdle();
    const state = async () => {
      const projection = await engine.projection();
      return {
        status: projection.threads[0]?.status,
        requests: (projection.requests ?? []).map((request) => request.requestId),
        attention: projection.attention.map((item) => item.id),
      };
    };
    expect(await state()).toEqual({
      status: "waiting",
      requests: ["approval-1"],
      attention: ["thread-request:approval-1"],
    });
    const cleanup = async () => {
      reactor.stop();
      await service.stopAll();
      service.dispose();
    };
    return { engine, service, reactor, dispatch, state, cleanup };
  }

  const closed = { status: "idle", requests: [], attention: [] };

  it("closes the request when the turn is stopped, so the next message is sent", async () => {
    const adapter = new FakeAdapter();
    const { reactor, dispatch, state, cleanup } = await setup(adapter);

    await dispatch({ type: "thread.interrupt", threadId });
    await reactor.waitForIdle();
    expect(await state()).toEqual(closed);

    await dispatch({ type: "thread.queue", queueId: "after-stop", threadId, text: "hello after stop" });
    await reactor.waitForIdle();
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["clean the build folder", "hello after stop"]);
    expect((await state()).status).toBe("working");
    await cleanup();
  });

  it("closes the request when the session is stopped", async () => {
    const { reactor, dispatch, state, cleanup } = await setup(new FakeAdapter());
    await dispatch({ type: "thread.stop", threadId });
    await reactor.waitForIdle();
    expect(await state()).toEqual({ ...closed, status: "stopped" });
    await cleanup();
  });

  it("closes the request when the session ends or fails on its own", async () => {
    const endings: [ProviderEvent, string][] = [
      [{ type: "session.closed", threadId, reason: "provider process exited" }, "stopped"],
      [{ type: "provider.error", threadId, message: "Codex crashed" }, "failed"],
    ];
    for (const [event, status] of endings) {
      const adapter = new FakeAdapter();
      const { reactor, state, cleanup } = await setup(adapter);
      adapter.emit(event);
      await reactor.waitForIdle();
      expect(await state()).toEqual({ ...closed, status });
      await cleanup();
    }
  });

  it("closes requests left open by a restart, and an answer to one is refused without failing the chat", async () => {
    const { engine, reactor, service, dispatch, state } = await setup(new FakeAdapter());
    reactor.stop();
    service.dispose();

    const restartedService = new ProviderService(new ProviderRegistry([new FakeAdapter()]));
    const restartedReactor = new ProviderReactor(engine, restartedService);
    await restartedReactor.reconcileOrphanedThreads();
    await restartedReactor.waitForIdle();
    expect(await state()).toEqual({ ...closed, status: "stopped" });

    const answer = await dispatch({
      type: "thread.respond",
      threadId,
      requestId: "approval-1",
      decision: { approved: true },
    });
    expect(answer).toMatchObject({ status: "rejected", error: { message: expect.stringContaining("does not exist") } });
    await restartedReactor.waitForIdle();
    expect((await state()).status).toBe("stopped");

    // A chat that an older build stopped with its request still open is cleaned up on the next start.
    await dispatch({
      type: "thread.request",
      request: { requestId: "approval-2", threadId, kind: "approval", payload: {} },
    });
    restartedReactor.stop();
    restartedService.dispose();
    const laterService = new ProviderService(new ProviderRegistry([new FakeAdapter()]));
    const laterReactor = new ProviderReactor(engine, laterService);
    await laterReactor.reconcileOrphanedThreads();
    await laterReactor.waitForIdle();
    expect(await state()).toEqual({ ...closed, status: "stopped" });
    laterReactor.stop();
    laterService.dispose();
  });

  describe("from a sub-agent in the background", () => {
    async function asking(adapter: FakeAdapter) {
      const chat = await setup(adapter);
      await chat.dispatch({ type: "thread.respond", threadId, requestId: "approval-1", decision: { approved: true } });
      const agent = { activityId: "sub", subAgent: "Fix poller", kind: "tool" as const, title: "Agent" };
      const row = (status: "running" | "completed") =>
        adapter.emit({ type: "activity", threadId, turnId: "provider-turn", activity: { ...agent, status } });
      row("running");
      adapter.emit({
        type: "approval.requested",
        threadId,
        requestId: "sub-1",
        payload: { command: "ls", subAgent: { name: "Fix poller", activityId: `${threadId}:sub` } },
      });
      await chat.reactor.waitForIdle();
      adapter.emit({ type: "turn.completed", threadId, turnId: "provider-turn", status: "completed" });
      await chat.reactor.waitForIdle();
      return { ...chat, row };
    }

    it("stays open after the turn, and the answer leaves the chat idle", async () => {
      const adapter = new FakeAdapter();
      const { reactor, dispatch, state, cleanup } = await asking(adapter);
      expect(await state()).toMatchObject({ status: "waiting", requests: ["sub-1"] });
      await dispatch({ type: "thread.respond", threadId, requestId: "sub-1", decision: { approved: true } });
      await reactor.waitForIdle();
      expect(adapter.decisions).toHaveLength(2);
      expect(await state()).toEqual(closed);
      await cleanup();
    });

    it("still waits for the answer after the main agent's next turn is stopped", async () => {
      const adapter = new FakeAdapter();
      const { reactor, dispatch, state, cleanup } = await asking(adapter);
      adapter.emit({ type: "turn.started", threadId, turnId: "provider-turn-2" });
      await reactor.waitForIdle();
      expect((await state()).status).toBe("working");
      await dispatch({ type: "thread.interrupt", threadId });
      await reactor.waitForIdle();
      expect(await state()).toMatchObject({ status: "waiting", requests: ["sub-1"] });
      await cleanup();
    });

    it("closes with the chat when the main agent's next turn fails, and the chat stays failed", async () => {
      const adapter = new FakeAdapter();
      const { reactor, state, cleanup } = await asking(adapter);
      adapter.emit({ type: "turn.started", threadId, turnId: "provider-turn-2" });
      await reactor.waitForIdle();
      adapter.emit({
        type: "turn.completed",
        threadId,
        turnId: "provider-turn-2",
        status: "failed",
        errorMessage: "stream disconnected",
      });
      await reactor.waitForIdle();
      expect(await state()).toEqual({ ...closed, status: "failed" });
      await cleanup();
    });

    it("closes when the sub-agent ends, and what was queued goes out", async () => {
      const adapter = new FakeAdapter();
      const { reactor, dispatch, state, row, cleanup } = await asking(adapter);
      await dispatch({ type: "thread.queue", queueId: "later", threadId, text: "next" });
      await reactor.waitForIdle();
      expect(adapter.turnInputs).toHaveLength(1);
      row("completed");
      await reactor.waitForIdle();
      expect((await state()).requests).toEqual([]);
      expect(adapter.turnInputs.map((input) => input.text)).toEqual(["clean the build folder", "next"]);
      await cleanup();
    });

    it("does not fail the chat when the sub-agent is gone before the answer", async () => {
      const adapter = new FakeAdapter();
      const { reactor, dispatch, state, cleanup } = await asking(adapter);
      adapter.respondToRequest = async () => {
        throw new ProviderServiceError("request_gone", "Claude approval request not found.");
      };
      await dispatch({ type: "thread.respond", threadId, requestId: "sub-1", decision: { approved: true } });
      await reactor.waitForIdle();
      expect(await state()).toEqual(closed);
      await cleanup();
    });

    it("keeps the card when the answer did not get through, so it can be sent again", async () => {
      const adapter = new FakeAdapter();
      const { engine, reactor, dispatch, state, cleanup } = await asking(adapter);
      const respond = adapter.respondToRequest.bind(adapter);
      adapter.respondToRequest = async () => {
        throw new Error("The pipe is closed.");
      };
      const answer = () =>
        dispatch({ type: "thread.respond", threadId, requestId: "sub-1", decision: { approved: true } });
      await answer();
      await reactor.waitForIdle();
      expect(await state()).toMatchObject({ status: "waiting", requests: ["sub-1"] });
      expect((await engine.projection()).messages?.at(-1)).toMatchObject({
        role: "system",
        text: "Your answer did not reach Fix poller. The pipe is closed. Try again.",
      });
      adapter.respondToRequest = respond;
      await answer();
      await reactor.waitForIdle();
      expect(await state()).toEqual(closed);
      await cleanup();
    });

    const helper = ThreadId.parse("00000000-0000-4000-8000-000000000905");
    async function takeOver(adapter: FakeAdapter & { stopSubAgent?: ProviderAdapter["stopSubAgent"] }) {
      const chat = await asking(adapter);
      adapter.emit({ type: "provider.error", threadId, message: "Codex crashed" });
      await chat.reactor.waitForIdle();
      const start = (id: ThreadId) =>
        chat.dispatch({
          type: "thread.start",
          threadId: id,
          worktreeId,
          provider: "codex",
          cwd: "ignored",
          startedBy: threadId,
          nativeTaskId: `${threadId}:sub`,
          permissionMode: "read-only",
          shareWorktree: true,
        });
      await start(helper);
      const started = (id = helper) => adapter.startInputs.some((input) => input.threadId === id);
      const status = async () =>
        (await chat.engine.projection()).threads.find((thread) => thread.threadId === helper)?.status;
      return { ...chat, start, started, status };
    }

    it("starts the agent that takes a task over only once the original has stopped", async () => {
      let stopped = () => {};
      const asked: unknown[] = [];
      const adapter = Object.assign(new FakeAdapter(), {
        stopSubAgent: (input: unknown) => {
          asked.push(input);
          return new Promise<void>((resolve) => {
            stopped = resolve;
          });
        },
      });
      const { reactor, started, cleanup } = await takeOver(adapter);
      await vi.waitFor(() => expect(asked).toEqual([{ threadId, activityId: "sub" }]));
      expect(started()).toBe(false);
      stopped();
      await reactor.waitForIdle();
      expect(started()).toBe(true);
      await cleanup();
    });

    it("does not start it while the original cannot be stopped, and another try can", async () => {
      let code: "request_failed" | "not_running" = "request_failed";
      const adapter = Object.assign(new FakeAdapter(), {
        stopSubAgent: async () => {
          throw new ProviderServiceError(code, "Codex did not confirm the stop.");
        },
      });
      const { reactor, start, started, status, cleanup } = await takeOver(adapter);
      await reactor.waitForIdle();
      expect(started()).toBe(false);
      expect(await status()).toBe("failed");
      code = "not_running";
      const second = ThreadId.parse("00000000-0000-4000-8000-000000000906");
      await start(second);
      await reactor.waitForIdle();
      expect(started()).toBe(false);
      expect(started(second)).toBe(true);
      await cleanup();
    });
  });

  it("does not fail the chat when an answer loses a race with the session ending", async () => {
    const adapter = new (class extends FakeAdapter {
      override async respondToRequest(): Promise<void> {
        this.emit({ type: "session.closed", threadId, reason: "provider process exited" });
        throw new Error("Provider session does not exist");
      }
    })();
    const { reactor, dispatch, state, cleanup } = await setup(adapter);
    await dispatch({ type: "thread.respond", threadId, requestId: "approval-1", decision: { approved: true } });
    await reactor.waitForIdle();
    expect(await state()).toEqual({ ...closed, status: "stopped" });
    await cleanup();
  });

  it("leaves the chat idle when the answered turn finishes before the answer is recorded", async () => {
    const adapter = new (class extends FakeAdapter {
      override async respondToRequest(): Promise<void> {
        this.emit({ type: "turn.completed", threadId, turnId: "provider-turn", status: "completed" });
      }
    })();
    const { reactor, dispatch, state, cleanup } = await setup(adapter);
    await dispatch({ type: "thread.respond", threadId, requestId: "approval-1", decision: { approved: true } });
    await reactor.waitForIdle();
    expect(await state()).toEqual(closed);
    await cleanup();
  });
});

describe("promptWithAttachments", () => {
  it("leaves text alone without attachments and lists stored paths otherwise", () => {
    expect(promptWithAttachments("hello", [])).toBe("hello");
    expect(
      promptWithAttachments("hello", [
        { name: "a.png", mimeType: "image/png", path: "/tmp/a.png" },
        { name: "b.jpg", mimeType: "image/jpeg", path: "/tmp/b.jpg" },
      ]),
    ).toBe("hello\n\nAttached images (read them from disk):\n- /tmp/a.png\n- /tmp/b.jpg");
  });

  it("lists pasted text separately from images", () => {
    expect(
      promptWithAttachments("review this", [
        { name: "pasted-text-1.txt", mimeType: "text/plain", path: "/tmp/p.txt" },
        { name: "a.png", mimeType: "image/png", path: "/tmp/a.png" },
      ]),
    ).toBe(
      "review this\n\nAttached images (read them from disk):\n- /tmp/a.png\n\nAttached text the person pasted (read it from disk):\n- /tmp/p.txt",
    );
  });
});

describe("ProviderReactor usage", () => {
  it("records provider usage reports against the thread's turn", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`20000000-0000-4000-8000-0000000009${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    await dispatch({ type: "project.register", path: "C:\\workspace\\usage" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\usage-tree",
      workspaceRoot: "C:\\workspace",
      branch: "feature/usage",
    });
    await dispatch({
      type: "thread.start",
      threadId,
      worktreeId,
      provider: "codex",
      cwd: "C:\\workspace\\usage-tree",
      model: "gpt-5",
    });
    await reactor.waitForIdle();

    adapter.emit({ type: "usage", threadId, turnId: "provider-turn", usage: { inputTokens: 40, outputTokens: 5 } });
    adapter.emit({ type: "usage", threadId, turnId: "provider-turn", usage: { inputTokens: 90, outputTokens: 12 } });
    await reactor.waitForIdle();

    const records = (await engine.projection()).usage ?? [];
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      threadId,
      turnId: "provider-turn",
      provider: "codex",
      projectId: project.projectId,
      model: "gpt-5",
      usage: { inputTokens: 90, outputTokens: 12 },
    });
    reactor.stop();
  });

  it("says when an idle chat's files are saved, also for a turn that ends before its send is answered and for a sub-agent after it", async () => {
    const database = new Database({ path: ":memory:" });
    const engine = new Engine({ database, environment });
    let answerSend = () => {};
    const adapter = new (class extends FakeAdapter {
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        await new Promise<void>((resolve) => {
          answerSend = resolve;
        });
        return { turnId: "turn-1" };
      }
    })();
    let endSave = () => {};
    const checkpoints = {
      capture: async () => ({
        worktreeId,
        worktreePath: "C:\\workspace\\saved",
        tree: "tree",
        skipped: [],
        marked: [],
      }),
      // Saves nothing, as for a turn that changed no file.
      record: () =>
        new Promise<void>((resolve) => {
          endSave = resolve;
        }),
    };
    const reactor = new ProviderReactor(engine, new ProviderService(new ProviderRegistry([adapter])), checkpoints);
    const saved: string[] = [];
    reactor.onChangesSaved((id) => saved.push(id));
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) =>
      engine.dispatchPromise({ protocolVersion: 1, commandId: CommandId.parse(crypto.randomUUID()), command });
    const status = async () => (await engine.projection()).threads[0]?.status;
    try {
      await dispatch({ type: "project.register", path: "C:\\workspace\\saved" });
      await dispatch({
        type: "worktree.create",
        worktreeId,
        projectId: ProjectId.parse((await engine.projection()).projects[0]?.projectId),
        path: "C:\\workspace\\saved",
        workspaceRoot: "C:\\workspace",
        branch: "feature/saved",
      });
      await dispatch({ type: "thread.start", threadId, worktreeId, provider: "codex", cwd: "C:\\workspace\\saved" });
      await reactor.waitForIdle();
      await dispatch({ type: "thread.queue", queueId: "s1", threadId, text: "look" });
      await vi.waitFor(() => expect(adapter.turnInputs).toHaveLength(1));

      const helper = (state: "running" | "completed") => {
        const activity = { activityId: "h1", kind: "tool" as const, title: "Helper", subAgent: "Write the tests" };
        adapter.emit({ type: "activity", threadId, turnId: "turn-1", activity: { ...activity, status: state } });
      };
      helper("running");
      adapter.emit({ type: "turn.completed", threadId, turnId: "turn-1", status: "completed" });
      await vi.waitFor(async () => expect(await status()).toBe("idle"));
      // The save cannot start before the send is answered, so the chat is idle with its files not saved yet.
      expect(reactor.savingChanges(threadId)).toBe(true);
      answerSend();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(reactor.savingChanges(threadId)).toBe(true);
      expect(saved).toEqual([]);
      endSave();
      await vi.waitFor(() => expect(saved).toEqual([threadId]));
      expect(reactor.savingChanges(threadId)).toBe(false);

      // What the sub-agent changed after the turn is saved too, from the moment it ends.
      helper("completed");
      expect(reactor.savingChanges(threadId)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      endSave();
      await vi.waitFor(() => expect(saved).toEqual([threadId, threadId]));
    } finally {
      reactor.stop();
      database.close();
    }
  });

  it("snapshots files before each turn and records them when the turn ends or is steered away", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    let turns = 0;
    const order: string[] = [];
    const adapter = new (class extends FakeAdapter {
      override async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
        this.turnInputs.push(input);
        turns += 1;
        order.push(`send ${input.text}`);
        return { turnId: `turn-${turns}` };
      }
    })();
    const recorded: Array<[string, string, string]> = [];
    const checkpoints = {
      capture: async (id: string) => {
        order.push("capture");
        return {
          worktreeId,
          worktreePath: "C:\\workspace\\checkpoint-tree",
          tree: `tree-${id.slice(-1)}-${turns + 1}`,
          skipped: [],
          marked: [],
        };
      },
      record: async (id: string, turnId: string, start: { tree: string }) => {
        recorded.push([id, turnId, start.tree]);
      },
    };
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service, checkpoints);
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`30000000-0000-4000-8000-0000000009${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    await dispatch({ type: "project.register", path: "C:\\workspace\\checkpoint" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\checkpoint-tree",
      workspaceRoot: "C:\\workspace",
      branch: "feature/checkpoint",
    });
    await dispatch({
      type: "thread.start",
      threadId,
      worktreeId,
      provider: "codex",
      cwd: "C:\\workspace\\checkpoint-tree",
    });
    await reactor.waitForIdle();

    await dispatch({ type: "thread.queue", queueId: "c1", threadId, text: "first" });
    await reactor.waitForIdle();
    expect(order).toEqual(["capture", "send first"]);
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-1", status: "completed" });
    await reactor.waitForIdle();
    expect(recorded).toEqual([[threadId, "turn-1", "tree-4-1"]]);

    await dispatch({ type: "thread.queue", queueId: "c2", threadId, text: "second" });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.queue", queueId: "c3", threadId, text: "third" });
    await dispatch({ type: "thread.steer", threadId, queueId: "c3" });
    await reactor.waitForIdle();
    expect(recorded).toEqual([
      [threadId, "turn-1", "tree-4-1"],
      [threadId, "turn-2", "tree-4-2"],
    ]);
    // The steered turn's late completion must not record it twice.
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-2", status: "interrupted" });
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-3", status: "completed" });
    await reactor.waitForIdle();
    expect(recorded.map(([, turnId, tree]) => `${turnId} ${tree}`)).toEqual([
      "turn-1 tree-4-1",
      "turn-2 tree-4-2",
      "turn-3 tree-4-3",
    ]);
    // A turn the agent starts by itself, as when a sub-agent reports, has its files saved too.
    adapter.emit({ type: "turn.started", threadId, turnId: "own" });
    await reactor.waitForIdle();
    expect((await engine.projection()).threads[0]?.status).toBe("working");
    adapter.emit({ type: "turn.completed", threadId, turnId: "own", status: "completed" });
    await reactor.waitForIdle();
    expect(recorded.at(-1)).toEqual([threadId, "own", "tree-4-4"]);
    expect((await engine.projection()).threads[0]?.status).toBe("idle");
    reactor.stop();
    await service.stopAll();
    service.dispose();
  });
});

describe("ProviderReactor accounts", () => {
  it("starts the thread's agent with its account and keeps the account on the thread", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const asked: Array<string | undefined> = [];
    const reactor = new ProviderReactor(engine, service, undefined, {
      resolveAccount: async (_provider, accountId) => {
        asked.push(accountId);
        return accountId ? { accountId, env: { CODEX_HOME: "/zli/accounts/work" } } : undefined;
      },
    });
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`30000000-0000-4000-8000-0000000009${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    await dispatch({ type: "project.register", path: "C:\\workspace\\accounts" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\accounts-tree",
      workspaceRoot: "C:\\workspace",
      branch: "feature/accounts",
    });
    await dispatch({
      type: "thread.start",
      threadId,
      worktreeId,
      provider: "codex",
      cwd: "C:\\workspace\\accounts-tree",
      accountId: "work",
    });
    await reactor.waitForIdle();

    expect(asked).toEqual(["work"]);
    expect(adapter.startInputs[0]?.account).toEqual({ accountId: "work", env: { CODEX_HOME: "/zli/accounts/work" } });
    expect((await engine.projection()).threads[0]?.accountId).toBe("work");
    reactor.stop();
  });
});

describe("ProviderReactor folder trust", () => {
  it("names the project folder for the agent to trust only after the person trusted the project", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`30000000-0000-4000-8000-0000000010${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    await dispatch({ type: "project.register", path: "C:\\workspace\\trust" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    const projectId = ProjectId.parse(project.projectId);
    const start = async (n: number) => {
      const tree = WorktreeId.parse(`00000000-0000-4000-8000-000000000a1${n}`);
      await dispatch({
        type: "worktree.create",
        worktreeId: tree,
        projectId,
        path: `C:\\workspace\\trust-${n}`,
        workspaceRoot: "C:\\workspace",
        branch: `feature/trust-${n}`,
      });
      await dispatch({
        type: "thread.start",
        threadId: ThreadId.parse(`00000000-0000-4000-8000-000000000a2${n}`),
        worktreeId: tree,
        provider: "codex",
        cwd: `C:\\workspace\\trust-${n}`,
        ...(n === 2 ? { name: "Fix login" } : {}),
      });
      await reactor.waitForIdle();
      // The fake reports one session for every thread, so the next start would look like a duplicate.
      adapter.started = false;
    };
    await start(1);
    await dispatch({ type: "project.agents", projectId, trusted: true });
    await start(2);

    expect(adapter.startInputs.map((input) => input.trustedProjectPath)).toEqual([undefined, "C:\\workspace\\trust"]);
    // The agent's name rides along as the session title, so Claude does not spend a request naming it.
    expect(adapter.startInputs.map((input) => input.title)).toEqual([undefined, "Fix login"]);
    reactor.stop();
  });
});

describe("ProviderReactor reasoning", () => {
  async function setup() {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(engine, service);
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`30000000-0000-4000-8000-0000000009${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    await dispatch({ type: "project.register", path: "C:\\workspace\\reasoning" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\reasoning-tree",
      workspaceRoot: "C:\\workspace",
      branch: "feature/reasoning",
    });
    await dispatch({
      type: "thread.start",
      threadId,
      worktreeId,
      provider: "codex",
      cwd: "C:\\workspace\\reasoning-tree",
    });
    await reactor.waitForIdle();
    return { engine, adapter, reactor };
  }

  it("streams thinking into one reasoning step placed after the reply text before it", async () => {
    const { engine, adapter, reactor } = await setup();
    adapter.emit({ type: "turn.started", threadId, turnId: "turn-r" });
    adapter.emit({ type: "assistant.delta", threadId, turnId: "turn-r", text: "Hi." });
    adapter.emit({ type: "reasoning.delta", threadId, turnId: "turn-r", reasoningId: "r1", text: "" });
    for (const text of ["Look ", "at ", "tests."]) {
      adapter.emit({ type: "reasoning.delta", threadId, turnId: "turn-r", reasoningId: "r1", text });
    }
    await reactor.waitForIdle();
    const running = (await engine.projection()).activities?.[0];
    expect(running).toMatchObject({ kind: "reasoning", status: "running", text: "Look at tests.", textOffset: 3 });
    expect(running?.startedAt).toEqual(expect.any(String));
    expect(running?.completedAt).toBeUndefined();

    adapter.emit({ type: "reasoning.delta", threadId, turnId: "turn-r", reasoningId: "r1", text: " Done." });
    adapter.emit({ type: "reasoning.completed", threadId, turnId: "turn-r", reasoningId: "r1", text: "ignored" });
    // A provider that only reports the block whole when it ends.
    adapter.emit({ type: "reasoning.completed", threadId, turnId: "turn-r", reasoningId: "r2", text: "Whole." });
    // A block the provider never closes ends with its turn.
    adapter.emit({ type: "reasoning.delta", threadId, turnId: "turn-r", reasoningId: "r3", text: "Cut" });
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-r", status: "interrupted" });
    await reactor.waitForIdle();

    const projection = await engine.projection();
    expect(
      projection.activities?.map((activity) => [activity.activityId, activity.status, activity.text, activity.title]),
    ).toEqual([
      [`${threadId}:reasoning:r1`, "completed", "Look at tests. Done.", "Thinking"],
      [`${threadId}:reasoning:r2`, "completed", "Whole.", "Thinking"],
      [`${threadId}:reasoning:r3`, "completed", "Cut", "Thinking"],
    ]);
    expect(projection.activities?.every((activity) => activity.completedAt)).toBe(true);
    expect(projection.turns).toEqual([
      expect.objectContaining({
        threadId,
        turnId: "turn-r",
        startedAt: expect.any(String),
        completedAt: expect.any(String),
        status: "stopped",
      }),
    ]);
    reactor.stop();
  });

  it("leaves the next turn's thinking running when an earlier turn reports completion late", async () => {
    const { engine, adapter, reactor } = await setup();
    adapter.emit({ type: "turn.started", threadId, turnId: "turn-a" });
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-a", status: "completed" });
    adapter.emit({ type: "turn.started", threadId, turnId: "turn-b" });
    adapter.emit({ type: "reasoning.delta", threadId, turnId: "turn-b", reasoningId: "b1", text: "Thinking about B." });
    await reactor.waitForIdle();
    // Turn A's completion arrives again, after B began thinking.
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-a", status: "completed" });
    await reactor.waitForIdle();
    const step = (await engine.projection()).activities?.find((activity) => activity.kind === "reasoning");
    expect(step).toMatchObject({ status: "running", text: "Thinking about B." });
    expect(step?.completedAt).toBeUndefined();
    reactor.stop();
  });

  it("ends an interrupted turn's thinking when that turn's completion arrives after the next turn began", async () => {
    const { engine, adapter, reactor } = await setup();
    adapter.emit({ type: "turn.started", threadId, turnId: "turn-x" });
    adapter.emit({ type: "reasoning.delta", threadId, turnId: "turn-x", reasoningId: "x1", text: "About X." });
    await reactor.waitForIdle();
    // The turn was ended by an interrupt, so the runtime already counts it as over.
    (reactor as unknown as { endTurn(threadId: string, turnId: string): void }).endTurn(threadId, "turn-x");
    adapter.emit({ type: "turn.started", threadId, turnId: "turn-y" });
    adapter.emit({ type: "reasoning.delta", threadId, turnId: "turn-y", reasoningId: "y1", text: "About Y." });
    await reactor.waitForIdle();
    adapter.emit({ type: "turn.completed", threadId, turnId: "turn-x", status: "interrupted" });
    await reactor.waitForIdle();
    const steps = (await engine.projection()).activities?.filter((activity) => activity.kind === "reasoning") ?? [];
    expect(steps.find((step) => step.text === "About X.")).toMatchObject({ status: "completed" });
    expect(steps.find((step) => step.text === "About Y.")).toMatchObject({ status: "running" });
    reactor.stop();
  });

  it("keeps the start of very long thinking and marks it truncated", async () => {
    const { engine, adapter, reactor } = await setup();
    adapter.emit({ type: "turn.started", threadId, turnId: "turn-long" });
    adapter.emit({ type: "reasoning.delta", threadId, turnId: "turn-long", reasoningId: "long", text: "a" });
    adapter.emit({
      type: "reasoning.delta",
      threadId,
      turnId: "turn-long",
      reasoningId: "long",
      text: "b".repeat(MAX_REASONING_TEXT),
    });
    await reactor.waitForIdle();
    adapter.emit({ type: "reasoning.delta", threadId, turnId: "turn-long", reasoningId: "long", text: "c" });
    adapter.emit({ type: "reasoning.completed", threadId, turnId: "turn-long", reasoningId: "long" });
    await reactor.waitForIdle();
    const [activity] = (await engine.projection()).activities ?? [];
    expect(activity?.text).toHaveLength(MAX_REASONING_TEXT);
    expect(activity?.text?.startsWith("ab")).toBe(true);
    expect(activity).toMatchObject({ truncated: true, status: "completed" });
    reactor.stop();
  });

  it("ends a message Grok Build refuses as failed with the reason, and runs the next one", async () => {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const ran: string[] = [];
    let sandbox = true;
    const adapter = new CursorAgentProviderAdapter({
      createClient: async ({ cwd, permissionMode, resumeSessionId }) =>
        new GrokBuildClient(
          {
            dir: cwd,
            cwd,
            apiKey: "fixture",
            mcpServers: {},
            ...(permissionMode ? { permissionMode } : {}),
            ...(resumeSessionId ? { resumeSessionId } : {}),
            files: {
              cursorFiles: async () => [],
              cursorVisible: async () => [],
              read: async () => ({ binary: false }),
              readData: async () => ({ dataBase64: "" }),
            },
          },
          async (_options, id) => {
            if (!sandbox) throw new Error("sandbox is missing");
            return {
              agentId: id ?? "session",
              send: async (prompt, options) => {
                ran.push(`${options?.local?.fs ? "read-only" : "full-access"}: ${String(prompt).split("\n").at(-1)}`);
                return {
                  stream: async function* () {},
                  wait: async () => ({ status: "finished", result: "Done" }),
                } as never;
              },
              close: () => undefined,
            };
          },
        ),
    });
    const reactor = new ProviderReactor(engine, new ProviderService(new ProviderRegistry([adapter])));
    let sequence = 0;
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
      sequence += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`10000000-0000-4000-8000-0000000011${String(sequence).padStart(2, "0")}`),
        command,
      });
    };
    const thread = async () => (await engine.projection()).threads[0];
    const say = async (text: string, permissionMode?: PermissionMode) => {
      const receipt = await dispatch({
        type: "thread.queue",
        queueId: text,
        threadId,
        text,
        model: "auto",
        ...(permissionMode ? { permissionMode } : {}),
      });
      expect(receipt.status).toBe("accepted");
    };
    const refusal = "Grok Build can't ask before it runs commands. Choose Read only or Full access.";
    const refused = async (errorMessage: string) => {
      await vi.waitFor(async () => expect(await thread()).toMatchObject({ status: "failed", errorMessage }));
      await reactor.waitForIdle();
      expect(await thread()).toMatchObject({ status: "failed", errorMessage });
    };

    await dispatch({ type: "project.register", path: "C:\\workspace\\grok" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: "C:\\workspace\\grok-tree",
      workspaceRoot: "C:\\workspace",
      branch: "main",
    });
    await dispatch({
      type: "thread.start",
      threadId,
      worktreeId,
      provider: "cursor-agent",
      cwd: "C:\\workspace\\grok-tree",
      permissionMode: "full-access",
    });
    await reactor.waitForIdle();
    await say("one");
    await vi.waitFor(async () =>
      expect(await thread()).toMatchObject({ status: "idle", providerSessionId: "grok-build:session" }),
    );

    await say("two", "supervised");
    await refused(refusal);
    // The chat resumes for the next message, and a refusal then ends the same way.
    await say("three");
    await refused(refusal);
    expect(ran).toEqual(["full-access: one"]);

    await say("four", "read-only");
    await vi.waitFor(() => expect(ran).toEqual(["full-access: one", "read-only: four"]));
    await vi.waitFor(async () => expect((await thread())?.status).toBe("idle"));

    // Every other failure at the very start of a message ends too.
    sandbox = false;
    await say("five", "full-access");
    await refused("sandbox is missing");
    reactor.stop();
  });
});

describe("ProviderReactor suggestions", () => {
  const NEXT_STEPS = "Done.\n\n## Next steps\n- Write tests for the login page\n- Update the docs";

  async function setup(input: { claude?: boolean; unattended?: boolean; suggestPrompts?: () => boolean } = {}) {
    const database = new Database({ path: ":memory:" });
    databases.push(database);
    const engine = new Engine({ database, environment });
    const provider = input.claude ? "claude-code" : "codex";
    const adapter = new FakeAdapter();
    Object.assign(adapter, { provider });
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const reactor = new ProviderReactor(
      engine,
      service,
      undefined,
      input.suggestPrompts ? { suggestPrompts: input.suggestPrompts } : {},
    );
    const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) =>
      engine.dispatchPromise({ protocolVersion: 1, commandId: CommandId.parse(crypto.randomUUID()), command });
    await dispatch({ type: "project.register", path: "C:\\workspace\\suggest" });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project in the projection.");
    const cwd = "C:\\workspace\\suggest-tree";
    await dispatch({
      type: "worktree.create",
      worktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: cwd,
      workspaceRoot: "C:\\workspace",
      branch: "feature/suggest",
    });
    await dispatch({
      type: "thread.start",
      threadId,
      worktreeId,
      provider,
      cwd,
      ...(input.unattended ? { unattended: true as const } : {}),
    });
    await reactor.waitForIdle();
    const turn = async (turnId: string, reply: string, status = "completed") => {
      await dispatch({ type: "thread.send", threadId, text: "Build the login page" });
      await reactor.waitForIdle();
      adapter.emit({ type: "turn.started", threadId, turnId });
      adapter.emit({ type: "assistant.delta", threadId, turnId, text: reply });
      adapter.emit({ type: "turn.completed", threadId, turnId, status });
      await reactor.waitForIdle();
    };
    const guess = async (text: string) => {
      adapter.emit({ type: "prompt.suggested", threadId, text });
      await reactor.waitForIdle();
    };
    const offered = async () => (await engine.projection()).threads[0]?.suggestion?.text;
    const stop = async () => {
      reactor.stop();
      await service.stopAll();
      service.dispose();
    };
    return { adapter, reactor, dispatch, turn, guess, offered, stop };
  }

  it("offers the first next step a reply lists, until the next message", async () => {
    const chat = await setup();
    await chat.turn("t1", NEXT_STEPS);
    expect(await chat.offered()).toBe("Write tests for the login page");
    await chat.dispatch({ type: "thread.send", threadId, text: "No, something else" });
    await chat.reactor.waitForIdle();
    expect(await chat.offered()).toBeUndefined();
    await chat.stop();
  });

  it("offers nothing when the reply lists no steps or the turn was stopped", async () => {
    const chat = await setup();
    await chat.turn("t1", "Done.");
    expect(await chat.offered()).toBeUndefined();
    await chat.turn("t2", NEXT_STEPS, "interrupted");
    expect(await chat.offered()).toBeUndefined();
    await chat.stop();
  });

  it("waits for Claude's own guess, and drops one with no words or one that comes late", async () => {
    const chat = await setup({ claude: true });
    await chat.turn("t1", NEXT_STEPS);
    expect(await chat.offered()).toBeUndefined();
    await chat.guess("...");
    expect(await chat.offered()).toBeUndefined();
    await chat.guess(" run the tests ");
    expect(await chat.offered()).toBe("run the tests");
    await chat.dispatch({ type: "thread.send", threadId, text: "Next" });
    await chat.reactor.waitForIdle();
    await chat.guess("too late");
    expect(await chat.offered()).toBeUndefined();
    await chat.stop();
  });

  it("offers nothing in an unattended chat", async () => {
    const chat = await setup({ unattended: true });
    await chat.turn("t1", NEXT_STEPS);
    expect(await chat.offered()).toBeUndefined();
    await chat.stop();
  });

  it("takes suggestions back and offers no more once they are turned off", async () => {
    let on = true;
    const chat = await setup({ suggestPrompts: () => on });
    await chat.turn("t1", NEXT_STEPS);
    expect(await chat.offered()).toBeDefined();
    on = false;
    await chat.reactor.clearSuggestions();
    expect(await chat.offered()).toBeUndefined();
    await chat.turn("t2", NEXT_STEPS);
    expect(await chat.offered()).toBeUndefined();
    await chat.stop();
  });
});
