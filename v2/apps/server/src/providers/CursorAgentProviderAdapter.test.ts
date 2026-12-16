import { ThreadId } from "@zli-v2/contracts";
import type { CursorProviderEvent, CursorTranscriptTurn } from "@zli-v2/provider-cursor-agent";
import { CURSOR_TOOL_DENY_MESSAGE, CursorProviderError } from "@zli-v2/provider-cursor-agent";
import { describe, expect, it } from "vitest";

import { CursorAgentProviderAdapter } from "./CursorAgentProviderAdapter.js";
import { type ProviderEvent, ProviderRegistry, ProviderService } from "./ProviderService.js";

const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000821");

class FakeClient {
  readonly calls: Array<{ method: string; value: unknown }> = [];
  private readonly listeners = new Set<(event: CursorProviderEvent) => void>();
  turns: CursorTranscriptTurn[] = [];

  async sendTurn(input: { text: string; model?: string }) {
    this.calls.push({ method: "turn", value: input });
    return { providerTurnId: "00000000-0000-4000-8000-000000000822" };
  }

  async interruptTurn(providerTurnId?: string) {
    this.calls.push({ method: "interrupt", value: providerTurnId });
  }

  transcript(): readonly CursorTranscriptTurn[] {
    return this.turns;
  }

  async close() {
    this.calls.push({ method: "close", value: undefined });
  }

  subscribe(listener: (event: CursorProviderEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: CursorProviderEvent) {
    for (const listener of this.listeners) listener(event);
  }
}

describe("CursorAgentProviderAdapter", () => {
  it("stops only the affected Grok Build login without crash recovery", async () => {
    const adapter = new CursorAgentProviderAdapter({ createClient: async () => new FakeClient() });
    const service = new ProviderService(new ProviderRegistry([adapter]));
    const events: ProviderEvent[] = [];
    service.subscribe((event) => events.push(event));
    const saved = ThreadId.parse("00000000-0000-4000-8000-000000000823");
    await service.startSession({ provider: "cursor-agent", threadId, cwd: "/work" });
    await service.startSession({
      provider: "cursor-agent",
      threadId: saved,
      cwd: "/work",
      account: { accountId: "second", env: {} },
    });
    await service.stopGrokBuildAccount(undefined);
    expect(service.hasSession(threadId)).toBe(false);
    expect(service.hasSession(saved)).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: "session.closed", threadId, intentional: true }));
    await service.stopGrokBuildAccount("second");
    expect(service.listSessions()).toEqual([]);
  });

  it("keeps capability flags honest and maps a live turn, including turn.started", async () => {
    const client = new FakeClient();
    const adapter = new CursorAgentProviderAdapter({ createClient: async () => client });
    const events: ProviderEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    expect(adapter.capabilities).toEqual({
      exactResume: false,
      structuredApproval: false,
      structuredUserInput: false,
      conversationRollback: false,
      modelSwitch: "in-session",
      permissionSwitch: "in-session",
    });
    await expect(adapter.startSession({ threadId, cwd: "/work/tree" })).resolves.toMatchObject({
      threadId,
      provider: "cursor-agent",
      cwd: "/work/tree",
      status: "idle",
    });
    await expect(adapter.sendTurn({ threadId, text: "hello" })).resolves.toEqual({
      turnId: "00000000-0000-4000-8000-000000000822",
    });
    client.emit({ type: "turn.started", providerTurnId: "00000000-0000-4000-8000-000000000822" });
    client.emit({
      type: "assistant.delta",
      providerTurnId: "00000000-0000-4000-8000-000000000822",
      text: "world",
    });
    client.emit({
      type: "turn.completed",
      providerTurnId: "00000000-0000-4000-8000-000000000822",
      status: "completed",
    });
    client.turns = [
      {
        providerTurnId: "00000000-0000-4000-8000-000000000822",
        text: "world",
        status: "completed",
        sessionId: "sess-1",
      },
    ];

    expect(events).toEqual([
      { type: "turn.started", threadId, turnId: "00000000-0000-4000-8000-000000000822" },
      { type: "assistant.delta", threadId, turnId: "00000000-0000-4000-8000-000000000822", text: "world" },
      {
        type: "turn.completed",
        threadId,
        turnId: "00000000-0000-4000-8000-000000000822",
        status: "completed",
      },
    ]);
    await expect(adapter.readThread({ threadId })).resolves.toEqual({ threadId, turns: client.turns });
    await expect(adapter.respondToRequest({ threadId, requestId: "1", decision: {} })).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(
      adapter.respondToUserInput({ threadId, requestId: "1", answers: { answer: "no" } }),
    ).rejects.toMatchObject({ code: "unsupported" });
    await expect(adapter.rollbackThread({ threadId, numTurns: 1 })).rejects.toMatchObject({ code: "unsupported" });
    expect(client.calls.map((call) => call.method)).toEqual(["turn"]);
  });

  it("closes the CLI on stop, keeps tool denial off the thread, and drops only a dead session", async () => {
    const client = new FakeClient();
    const adapter = new CursorAgentProviderAdapter({ createClient: async () => client });
    await adapter.startSession({ threadId, cwd: "/work/tree" });
    await adapter.stopSession({ threadId });
    expect(client.calls.map((call) => call.method)).toEqual(["close"]);
    expect(adapter.hasSession({ threadId })).toBe(false);
    expect(adapter.listSessions()).toEqual([]);

    const dropped = new FakeClient();
    const live = new CursorAgentProviderAdapter({ createClient: async () => dropped });
    const liveEvents: ProviderEvent[] = [];
    live.subscribe((event) => liveEvents.push(event));
    await live.startSession({ threadId, cwd: "/work/tree" });
    dropped.emit({ type: "protocol.error", message: CURSOR_TOOL_DENY_MESSAGE });
    dropped.emit({
      type: "turn.failed",
      providerTurnId: "00000000-0000-4000-8000-000000000822",
      message: "Not logged in",
    });
    expect(live.hasSession({ threadId })).toBe(true);
    dropped.emit({ type: "session.closed", reason: "Grok Build CLI process closed." });
    expect(liveEvents).toEqual([
      { type: "provider.error", message: CURSOR_TOOL_DENY_MESSAGE },
      { type: "provider.error", threadId, message: "Not logged in" },
      { type: "session.closed", threadId, reason: "Grok Build CLI process closed." },
    ]);
    expect(
      liveEvents.some(
        (event) =>
          event.type === "provider.error" && event.message === CURSOR_TOOL_DENY_MESSAGE && event.threadId === threadId,
      ),
    ).toBe(false);
    expect(live.hasSession({ threadId })).toBe(false);
    expect(live.listSessions()).toEqual([]);
    expect(dropped.calls.map((call) => call.method)).toEqual(["close"]);

    const missing = new CursorAgentProviderAdapter({
      createClient: async () => {
        throw new CursorProviderError(
          "cli_missing",
          "Grok Build CLI was not found on PATH or in known install locations.",
        );
      },
    });
    const service = new ProviderService(new ProviderRegistry([missing]));
    await expect(service.startSession({ provider: "cursor-agent", threadId, cwd: "/work/tree" })).rejects.toMatchObject(
      {
        code: "cli_missing",
        message: "Grok Build CLI was not found on PATH or in known install locations.",
      },
    );
    expect(service.listSessions()).toEqual([]);
    await expect(service.rollbackThread({ threadId, numTurns: 1 })).rejects.toMatchObject({ code: "session_missing" });
  });

  it("hands a resumed id to the client and reports the id the CLI confirms", async () => {
    const client = new FakeClient();
    const starts: unknown[] = [];
    const adapter = new CursorAgentProviderAdapter({
      createClient: async (input) => {
        starts.push(input);
        return client;
      },
    });
    const events: ProviderEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    await expect(
      adapter.startSession({ threadId, cwd: "/work/tree", resumeSessionId: "sess-old" }),
    ).resolves.toMatchObject({ providerSessionId: "sess-old" });
    expect(starts).toEqual([{ cwd: "/work/tree", resumeSessionId: "sess-old" }]);

    client.emit({ type: "session.identified", sessionId: "sess-new" });
    expect(events).toEqual([{ type: "session.identified", threadId, providerSessionId: "sess-new" }]);
    expect(adapter.listSessions()[0]?.providerSessionId).toBe("sess-new");
  });

  it("starts without a provider session id and reports it once the first turn names it", async () => {
    const client = new FakeClient();
    const starts: unknown[] = [];
    const adapter = new CursorAgentProviderAdapter({
      createClient: async (input) => {
        starts.push(input);
        return client;
      },
    });
    const events: ProviderEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    const session = await adapter.startSession({ threadId, cwd: "/work/tree" });
    expect(session.providerSessionId).toBeUndefined();
    expect(starts).toEqual([{ cwd: "/work/tree" }]);
    client.emit({ type: "session.identified", sessionId: "sess-1" });
    expect(events).toEqual([{ type: "session.identified", threadId, providerSessionId: "sess-1" }]);
  });
});
