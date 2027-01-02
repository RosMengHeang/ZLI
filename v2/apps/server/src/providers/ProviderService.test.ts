import { ThreadId } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  type ProviderAdapter,
  type ProviderEvent,
  ProviderRegistry,
  ProviderService,
  type ProviderSession,
} from "./ProviderService.js";

const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000601");

class FakeAdapter implements ProviderAdapter {
  constructor(readonly provider: ProviderSession["provider"] = "codex") {}
  readonly capabilities = {
    exactResume: true,
    structuredApproval: true,
    structuredUserInput: true,
    conversationRollback: true,
    modelSwitch: "unsupported" as const,
  };
  readonly calls: string[] = [];
  private readonly listeners = new Set<(event: ProviderEvent) => void>();
  private readonly sessions = new Map<string, ProviderSession>();
  failStart?: Error;

  async startSession(input: { threadId: ThreadId; cwd: string; resumeSessionId?: string }): Promise<ProviderSession> {
    if (this.failStart) throw this.failStart;
    this.calls.push(`start:${input.cwd}`);
    const session = {
      threadId: input.threadId,
      provider: this.provider,
      cwd: input.cwd,
      status: "idle" as const,
      ...(this.provider === "grok" ? { providerSessionId: input.resumeSessionId ?? "cli-id" } : {}),
    };
    this.sessions.set(input.threadId, session);
    return session;
  }

  async sendTurn(input: { threadId: ThreadId; text: string }): Promise<{ turnId: string }> {
    this.calls.push(`turn:${input.text}`);
    this.emit({ type: "assistant.delta", threadId: input.threadId, turnId: "turn-1", text: "ok" });
    return { turnId: "turn-1" };
  }

  async interruptTurn(): Promise<void> {
    this.calls.push("interrupt");
  }
  async respondToRequest(): Promise<void> {
    this.calls.push("approval");
  }
  async respondToUserInput(): Promise<void> {
    this.calls.push("input");
  }
  async stopSession(input: { threadId: ThreadId }): Promise<void> {
    this.calls.push("stop");
    if (!this.sessions.delete(input.threadId)) throw new Error(`Fake session does not exist: ${input.threadId}`);
  }
  /** Stands in for a session the adapter dropped without saying so, such as a process that died mid-call. */
  forget(threadId: ThreadId): void {
    this.sessions.delete(threadId);
  }
  listSessions(): ProviderSession[] {
    return [...this.sessions.values()];
  }
  hasSession(input: { threadId: ThreadId }): boolean {
    return this.sessions.has(input.threadId);
  }
  async readThread(input: { threadId: ThreadId }): Promise<{ threadId: ThreadId; turns: unknown[] }> {
    return { threadId: input.threadId, turns: [] };
  }
  async rollbackThread(input: {
    threadId: ThreadId;
    numTurns: number;
  }): Promise<{ threadId: ThreadId; turns: unknown[] }> {
    return { threadId: input.threadId, turns: [input.numTurns] };
  }
  async stopAll(): Promise<void> {
    this.sessions.clear();
  }
  subscribe(listener: (event: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Like the real adapters, a closed session is forgotten before anyone hears about it. */
  emit(event: ProviderEvent): void {
    if (event.type === "session.closed") this.sessions.delete(event.threadId);
    this.notify(event);
  }
  /** Reports an event without touching the adapter's sessions. */
  notify(event: ProviderEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

describe("ProviderService", () => {
  it("uses the signed-in unified CLI for the usual login but keeps SDK accounts and resumed sessions separate", async () => {
    const sdk = new FakeAdapter("cursor-agent");
    const cli = new FakeAdapter("grok");
    let signedIn = false;
    const service = new ProviderService(new ProviderRegistry([sdk, cli]), {
      platform: "linux",
      pathEntries: ["/bin"],
      fileExists: (file) => file === "/bin/grok",
      readVersion: async () => "grok 2.0.21 [unified]",
      grokModelOutput: async () =>
        "You are logged in with cursor.com.\nAvailable models:\n * grok-4.7 (default)\n - composer-2.5",
      grokBuild: async () => ({
        provider: "cursor-agent",
        displayName: "Grok Build",
        bundled: true,
        path: "Bundled SDK",
        status: "found",
        login: { status: signedIn ? "signed-in" : "signed-out" },
      }),
    });
    const start = { provider: "cursor-agent" as const, threadId, cwd: "/work" };
    const session = await service.startSession(start);
    expect(session).toMatchObject({ provider: "cursor-agent", providerSessionId: "grok-cli:cli-id" });
    expect(service.listSessions()).toEqual([session]);
    await service.sendTurn({ threadId, text: "test" });
    expect(cli.calls).toContain("turn:test");
    await service.stopSession({ threadId });
    await service.startSession({ ...start, account: { accountId: "saved", env: {} } });
    expect(sdk.calls).toEqual(["start:/work"]);
    await service.stopSession({ threadId });
    signedIn = true;
    await service.discoverProviders(true);
    expect(await service.startSession({ ...start, resumeSessionId: "grok-cli:cli-id" })).toEqual(session);
    await service.stopSession({ threadId });
    await service.startSession(start);
    expect(sdk.calls).toEqual(["start:/work", "stop", "start:/work"]);
    await service.stopAll();
  });

  it("routes sessions and turns through the selected provider and fans out canonical events", async () => {
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const events: ProviderEvent[] = [];
    service.subscribe((event) => events.push(event));

    await expect(
      service.startSession({ provider: "codex", threadId, cwd: "C:/workspace/tree" }),
    ).resolves.toMatchObject({ threadId, provider: "codex" });
    await expect(service.sendTurn({ threadId, text: "hello" })).resolves.toEqual({ turnId: "turn-1" });
    expect(events).toEqual([{ type: "assistant.delta", threadId, turnId: "turn-1", text: "ok" }]);
    expect(adapter.calls).toEqual(["start:C:/workspace/tree", "turn:hello"]);
  });

  it("rejects unsupported rollback before changing provider state", async () => {
    const adapter = new FakeAdapter();
    adapter.capabilities.conversationRollback = false;
    const service = new ProviderService(new ProviderRegistry([adapter]));
    await service.startSession({ provider: "codex", threadId, cwd: "C:/workspace/tree" });

    await expect(service.rollbackThread({ threadId, numTurns: 1 })).rejects.toMatchObject({ code: "unsupported" });
    expect(adapter.calls).toEqual(["start:C:/workspace/tree"]);
  });

  it("shares one discovery run between concurrent callers and caches its result", async () => {
    let versionReads = 0;
    const service = new ProviderService(new ProviderRegistry([new FakeAdapter()]), {
      pathEntries: ["/tools"],
      platform: "linux",
      fileExists: (filePath) => filePath === "/tools/codex",
      readVersion: async () => {
        versionReads += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return "codex 1.0.0";
      },
    });

    const [first, second] = await Promise.all([service.discoverProviders(), service.discoverProviders()]);
    const third = await service.discoverProviders();

    expect(versionReads).toBe(1);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(first[0]).toMatchObject({ provider: "codex", status: "found", version: "codex 1.0.0" });
  });

  it("looks for agents again only while none was found", async () => {
    const service = new ProviderService(new ProviderRegistry([new FakeAdapter()]));
    const found = [{ provider: "codex", displayName: "Codex", status: "found", path: "/bin/codex" }] as never;
    const discover = vi.spyOn(service, "discoverProviders").mockResolvedValue(found);
    expect(await service.knownProviders()).toBe(found);
    expect(discover).toHaveBeenCalledExactlyOnceWith(true);
    Object.assign(service, { discoveryCache: { at: 0, value: found } });
    expect(await service.knownProviders()).toBe(found);
    expect(discover).toHaveBeenCalledOnce();
  });

  it("discovers injected CLIs without starting a provider session", async () => {
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]), {
      pathEntries: ["/tools"],
      platform: "linux",
      fileExists: (filePath) => filePath === "/tools/claude",
    });

    const discovery = await service.discoverProviders();
    expect(discovery.slice(4).map((entry) => [entry.provider, entry.status])).toEqual([
      ["opencode", "missing"],
      ["gemini", "missing"],
      ["copilot", "missing"],
      ["kimi", "missing"],
      ["qwen", "missing"],
      ["goose", "missing"],
      ["grok", "missing"],
      ["devin", "missing"],
      ["antigravity", "missing"],
      ["vibe", "missing"],
    ]);
    expect(discovery.slice(0, 4)).toEqual([
      {
        provider: "codex",
        displayName: "Codex",
        status: "missing",
        reason: expect.stringContaining("Codex CLI was not found on PATH or in known install locations."),
      },
      { provider: "claude-code", displayName: "Claude Code", status: "found", path: "/tools/claude" },
      {
        provider: "cursor-agent",
        displayName: "Grok Build",
        status: "missing",
        reason: expect.stringContaining("Grok Build CLI was not found on PATH or in known install locations."),
      },
      {
        provider: "droid",
        displayName: "Droid",
        status: "missing",
        reason: expect.stringContaining("Droid CLI was not found on PATH or in known install locations."),
      },
    ]);
    expect(adapter.calls).toEqual([]);
    expect(service.listSessions()).toEqual([]);
  });

  it("preserves a missing CLI error instead of hiding it", async () => {
    const adapter = new FakeAdapter();
    const failure = new Error("Claude Code CLI was not found on PATH or in known install locations.");
    Object.assign(failure, { code: "cli_missing" });
    adapter.failStart = failure;
    const service = new ProviderService(new ProviderRegistry([adapter]));

    await expect(service.startSession({ provider: "codex", threadId, cwd: "C:/workspace/tree" })).rejects.toMatchObject(
      {
        code: "cli_missing",
        message: "Claude Code CLI was not found on PATH or in known install locations.",
      },
    );
    expect(service.listSessions()).toEqual([]);
  });

  it("starts a thread again after its agent process closed on its own", async () => {
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const seen: boolean[] = [];
    service.subscribe((event) => {
      if (event.type === "session.closed") seen.push(service.hasSession(event.threadId));
    });
    await service.startSession({ provider: "codex", threadId, cwd: "C:/workspace/tree" });

    adapter.emit({ type: "session.closed", threadId, reason: "Codex exited (1)." });
    expect(seen).toEqual([false]);
    expect(service.hasSession(threadId)).toBe(false);
    await expect(service.sendTurn({ threadId, text: "hello" })).rejects.toMatchObject({ code: "session_missing" });

    await service.startSession({ provider: "codex", threadId, cwd: "C:/workspace/tree" });
    await expect(service.sendTurn({ threadId, text: "hello" })).resolves.toEqual({ turnId: "turn-1" });
    expect(adapter.calls).toEqual(["start:C:/workspace/tree", "start:C:/workspace/tree", "turn:hello"]);
  });

  it("keeps a newer session when the old process reports closing late", async () => {
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    await service.startSession({ provider: "codex", threadId, cwd: "C:/workspace/tree" });

    adapter.notify({ type: "session.closed", threadId, reason: "old exit" });
    expect(service.hasSession(threadId)).toBe(true);
    await expect(service.startSession({ provider: "codex", threadId, cwd: "C:/workspace/tree" })).rejects.toMatchObject(
      { code: "session_exists" },
    );
  });

  it("forgets a session on stop even when the adapter already lost it", async () => {
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]));
    await service.startSession({ provider: "codex", threadId, cwd: "C:/workspace/tree" });
    adapter.forget(threadId);

    await expect(service.stopSession({ threadId })).rejects.toThrow("does not exist");
    expect(service.hasSession(threadId)).toBe(false);
    await expect(
      service.startSession({ provider: "codex", threadId, cwd: "C:/workspace/tree" }),
    ).resolves.toMatchObject({ threadId });
  });

  it("fails closed for unknown providers and sessions", async () => {
    const service = new ProviderService(new ProviderRegistry([]));
    await expect(
      service.startSession({ provider: "cursor-agent", threadId, cwd: "C:/workspace/tree" }),
    ).rejects.toMatchObject({ code: "provider_missing" });
    await expect(service.sendTurn({ threadId, text: "hello" })).rejects.toMatchObject({ code: "session_missing" });
  });
});

describe("ProviderService questions", () => {
  type Turn = { threadId: ThreadId; model?: string };
  class AskedAdapter extends FakeAdapter {
    started: Record<string, unknown> | undefined;
    reply: (threadId: ThreadId) => void = () => undefined;
    override async startSession(input: { threadId: ThreadId; cwd: string }): Promise<ProviderSession> {
      this.started = input;
      return super.startSession(input);
    }
    override async sendTurn(input: Turn & { text: string }): Promise<{ turnId: string }> {
      this.calls.push(`turn:${input.text}`);
      this.reply(input.threadId);
      return { turnId: "turn-1" };
    }
  }
  const setup = (reply: (adapter: AskedAdapter, id: ThreadId) => void) => {
    const adapter = new AskedAdapter("droid");
    adapter.reply = (id) => reply(adapter, id);
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const heard: ProviderEvent[] = [];
    service.subscribe((event) => heard.push(event));
    const ask = (timeoutMs = 5_000) =>
      service.ask({ provider: "droid", cwd: "/titles", text: "Name this", model: "small", timeoutMs });
    return { adapter, service, heard, ask };
  };
  const done = (adapter: AskedAdapter, id: ThreadId, more: object = {}) =>
    adapter.emit({ type: "turn.completed", threadId: id, turnId: "turn-1", status: "completed", ...more });

  it("answers from a private session that no chat hears about, and stops it", async () => {
    const { adapter, service, heard, ask } = setup((agent, id) => {
      for (const text of ["Fix ", "login"])
        agent.emit({ type: "assistant.delta", threadId: id, turnId: "turn-1", text });
      done(agent, id);
    });
    expect(await ask()).toBe("Fix login");
    await vi.waitFor(() => expect(adapter.calls).toEqual(["start:/titles", "turn:Name this", "stop"]));
    expect(adapter.started).toMatchObject({
      permissionMode: "read-only",
      unattended: true,
      judging: true,
      ephemeral: true,
      model: "small",
    });
    expect(adapter.started).not.toHaveProperty("worktreeId");
    expect(heard).toEqual([]);
    expect(service.listSessions()).toEqual([]);
  });

  it("refuses an agent that reaches for a tool", async () => {
    const { adapter, ask } = setup((agent, id) =>
      agent.emit({ type: "approval.requested", threadId: id, requestId: "r1", payload: {} }),
    );
    await expect(ask()).rejects.toThrow("tried to use a tool");
    await vi.waitFor(() => expect(adapter.calls.slice(2).sort()).toEqual(["approval", "stop"]));

    const tool = setup((agent, id) =>
      agent.emit({
        type: "activity",
        threadId: id,
        activity: { activityId: "a", kind: "command", status: "running", title: "ls" },
      } as unknown as ProviderEvent),
    );
    await expect(tool.ask()).rejects.toThrow("tried to use a tool");
  });

  it("fails with the agent's reason, without calling its login broken", async () => {
    const failed = setup((agent, id) =>
      agent.emit({ type: "provider.error", threadId: id, message: "Not logged in. Run /login." }),
    );
    await expect(failed.ask()).rejects.toThrow("Not logged in");
    expect(failed.heard).toEqual([]);
    const problems = failed.service.runProblems.apply([
      { provider: "droid", displayName: "Droid", status: "found", path: "/droid" },
    ]);
    expect(problems[0]).not.toHaveProperty("problem");

    await expect(setup((agent, id) => done(agent, id)).ask()).rejects.toThrow("without an answer");
    const start = setup(() => undefined);
    start.adapter.failStart = new Error("No such model");
    await expect(start.ask()).rejects.toThrow("No such model");
  });

  it("gives up in time, and stops a session that only starts later", async () => {
    const slow = setup(() => undefined);
    await expect(slow.ask(10)).rejects.toThrow("too long");
    await vi.waitFor(() => expect(slow.adapter.calls).toContain("stop"));

    const late = setup(() => undefined);
    let start: () => void = () => undefined;
    const original = late.adapter.startSession.bind(late.adapter);
    late.adapter.startSession = async (input) => {
      await new Promise<void>((resolve) => (start = resolve));
      return original(input);
    };
    await expect(late.ask(10)).rejects.toThrow("too long");
    start();
    await vi.waitFor(() => expect(late.adapter.calls).toEqual(["start:/titles", "stop"]));
  });
});

describe("ProviderService run problems", () => {
  const probe = {
    pathEntries: ["/tools"],
    platform: "linux" as const,
    fileExists: (filePath: string) => filePath === "/tools/codex",
  };

  it("records an account failure from a usual-login run and clears it after a completed turn", async () => {
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]), probe);
    const changes: number[] = [];
    service.onProvidersChanged(() => changes.push(1));
    await service.startSession({ provider: "codex", threadId, cwd: "/w" });

    adapter.notify({
      type: "turn.completed",
      threadId,
      turnId: "turn-1",
      status: "failed",
      errorMessage: "You exceeded your current quota, please check your plan and billing details.",
    });
    const codex = (await service.discoverProviders()).find((entry) => entry.provider === "codex");
    expect(codex).toMatchObject({ status: "found", problem: { kind: "no-plan" } });

    adapter.notify({ type: "turn.completed", threadId, turnId: "turn-2", status: "completed" });
    const after = (await service.discoverProviders()).find((entry) => entry.provider === "codex");
    expect(after).not.toHaveProperty("problem");
    expect(changes).toHaveLength(2);
  });

  it("ignores failures of a thread that runs under another account", async () => {
    const adapter = new FakeAdapter();
    const service = new ProviderService(new ProviderRegistry([adapter]), probe);
    await service.startSession({
      provider: "codex",
      threadId,
      cwd: "/w",
      account: { accountId: "work", env: {} },
    });
    adapter.notify({ type: "provider.error", threadId, message: "Please log in again." });
    expect(service.runProblems.get("codex")).toBeUndefined();
  });

  it("records a failed start on the usual login", async () => {
    const adapter = new FakeAdapter();
    adapter.failStart = new Error("401 Unauthorized: token_expired");
    const service = new ProviderService(new ProviderRegistry([adapter]), probe);
    await expect(service.startSession({ provider: "codex", threadId, cwd: "/w" })).rejects.toThrow();
    expect(service.runProblems.get("codex")).toMatchObject({ kind: "signed-out" });
  });
});
