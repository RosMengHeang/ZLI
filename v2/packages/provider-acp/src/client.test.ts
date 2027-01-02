import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  type AcpChild,
  AcpClient,
  type AcpClientOptions,
  type AcpProviderEvent,
  type AcpSpawnOptions,
} from "./client.js";

type Message = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};
type Handler = (params: Record<string, unknown>) => unknown;

class FakeStream extends EventEmitter {
  setEncoding(): void {}
}

class RpcFailure {
  constructor(
    readonly code: number,
    readonly message: string,
    readonly data?: unknown,
  ) {}
}

/** A scripted ACP agent. Requests are answered asynchronously, like a real process. */
class FakeAgent implements AcpChild {
  readonly pid = undefined;
  readonly received: Message[] = [];
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  readonly handlers = new Map<string, Handler>();
  /** Prompts stay open until the test answers them. */
  readonly prompts: Array<{ id: number | string; params: Record<string, unknown> }> = [];
  killed = false;
  private readonly events = new EventEmitter();
  readonly stdin = {
    destroyed: false,
    write: (data: string) => {
      for (const line of data.split("\n")) {
        if (!line.trim()) continue;
        const message = JSON.parse(line) as Message;
        this.received.push(message);
        if (message.method && message.id !== undefined) this.answer(message);
      }
      return true;
    },
    end: () => undefined,
    on: () => undefined,
  };

  constructor(
    initialize: Record<string, unknown> = { protocolVersion: 1 },
    session: Record<string, unknown> = { sessionId: "s1" },
  ) {
    this.handlers.set("initialize", () => initialize);
    this.handlers.set("session/new", () => session);
  }

  once(event: "error" | "close", listener: (...args: never[]) => void): void {
    this.events.once(event, listener as (...args: unknown[]) => void);
  }

  kill(): boolean {
    this.killed = true;
    this.stdin.destroyed = true;
    this.events.emit("close", null, "SIGTERM");
    return true;
  }

  exit(code: number): void {
    this.stdin.destroyed = true;
    this.events.emit("close", code, null);
  }

  send(value: unknown): void {
    this.stdout.emit("data", `${JSON.stringify(value)}\n`);
  }

  update(update: Record<string, unknown>, sessionId = "s1"): void {
    this.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }

  finishPrompt(stopReason = "end_turn", index = this.prompts.length - 1): void {
    const prompt = this.prompts[index];
    if (!prompt) throw new Error("no prompt");
    this.send({ jsonrpc: "2.0", id: prompt.id, result: { stopReason } });
  }

  failPrompt(code: number, message: string, index = this.prompts.length - 1): void {
    const prompt = this.prompts[index];
    if (!prompt) throw new Error("no prompt");
    this.send({ jsonrpc: "2.0", id: prompt.id, error: { code, message } });
  }

  requests(method: string): Message[] {
    return this.received.filter((message) => message.method === method);
  }

  responseTo(id: number | string): Message | undefined {
    return this.received.find((message) => message.id === id && message.method === undefined);
  }

  private answer(message: Message): void {
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (message.method === "session/prompt") {
      this.prompts.push({ id: message.id as number, params });
      return;
    }
    const handler = this.handlers.get(message.method as string);
    setImmediate(() => {
      if (!handler) {
        this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        return;
      }
      const result = handler(params);
      if (result instanceof RpcFailure) {
        this.send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: result.code, message: result.message, ...(result.data ? { data: result.data } : {}) },
        });
      } else {
        this.send({ jsonrpc: "2.0", id: message.id, result });
      }
    });
  }
}

async function harness(
  agent = new FakeAgent(),
  options: Partial<AcpClientOptions> = {},
): Promise<{
  client: AcpClient;
  agent: FakeAgent;
  events: AcpProviderEvent[];
  calls: Array<{ command: string; args: readonly string[]; options: AcpSpawnOptions }>;
}> {
  const calls: Array<{ command: string; args: readonly string[]; options: AcpSpawnOptions }> = [];
  const client = await AcpClient.start({
    command: "/usr/bin/opencode",
    args: ["acp"],
    cwd: "/work/tree",
    displayName: "OpenCode",
    authHint: "Sign in to OpenCode in a terminal first (run `opencode auth login`).",
    env: { PATH: "/usr/bin" },
    spawnProcess: (command, args, spawnOptions) => {
      calls.push({ command, args, options: spawnOptions });
      return agent;
    },
    ...options,
  });
  const events: AcpProviderEvent[] = [];
  client.subscribe((event) => events.push(event));
  return { client, agent, events, calls };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("AcpClient handshake", () => {
  it("spawns the ACP command in the worktree, initializes, and opens a session", async () => {
    const agent = new FakeAgent({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } });
    const { client, calls } = await harness(agent);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "/usr/bin/opencode", args: ["acp"] });
    expect(calls[0]?.options).toMatchObject({ cwd: "/work/tree", shell: false, windowsHide: true });
    expect(calls[0]?.options.env.PWD).toBe("/work/tree");
    expect(calls[0]?.options.env.PATH).toBe("/usr/bin");
    expect(agent.received.map((message) => message.method)).toEqual(["initialize", "session/new"]);
    expect(agent.received[0]?.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    expect(agent.received[1]?.params).toEqual({ cwd: "/work/tree", mcpServers: [] });
    expect(client.agentSessionId).toBe("s1");
    expect(client.supportsImages).toBe(true);
  });

  it("offers the session's MCP servers in session/new", async () => {
    const agent = new FakeAgent();
    const server = {
      name: "zli-browser",
      command: "C:\\ZLI\\ZLI.exe",
      args: ["C:\\ZLI\\resources\\zli-browser.js", "mcp"],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "ZLI_WORKTREE_ID", value: "wt-1" },
      ],
    };
    await harness(agent, { mcpServers: [server] });
    expect(agent.received[1]?.params).toEqual({ cwd: "/work/tree", mcpServers: [server] });
  });

  it("offers HTTP MCP servers only to agents that advertise mcpCapabilities.http", async () => {
    const stdio = { name: "memory", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], env: [] };
    const http = {
      type: "http" as const,
      name: "linear",
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer t" }],
    };
    const plain = new FakeAgent();
    await harness(plain, { mcpServers: [stdio, http] });
    expect(plain.received[1]?.params).toEqual({ cwd: "/work/tree", mcpServers: [stdio] });

    const capable = new FakeAgent({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
    await harness(capable, { mcpServers: [stdio, http] });
    expect(capable.received[1]?.params).toEqual({ cwd: "/work/tree", mcpServers: [stdio, http] });
  });

  it.each([true, false])("selects the MCP transport after initialize (HTTP: %s)", async (http) => {
    const agent = new FakeAgent({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http } } });
    const local = { name: "zli", command: "zli", args: ["mcp"], env: [] };
    const shared = { name: "zli", type: "http" as const, url: "http://127.0.0.1:1234/mcp", headers: [] };
    await harness(agent, { mcpServers: async (supported) => [supported ? shared : local] });
    expect(agent.received[1]?.params).toEqual({ cwd: "/work/tree", mcpServers: [http ? shared : local] });
  });

  it("turns an auth failure on session/new into a sign-in hint and stops the agent", async () => {
    const agent = new FakeAgent();
    agent.handlers.set("session/new", () => new RpcFailure(-32000, "Authentication required"));
    await expect(harness(agent)).rejects.toMatchObject({
      code: "auth_required",
      message: "Sign in to OpenCode in a terminal first (run `opencode auth login`).",
    });
    expect(agent.killed).toBe(true);
  });

  it("falls back to the advertised auth method when no hint is configured", async () => {
    const agent = new FakeAgent({
      protocolVersion: 1,
      authMethods: [{ id: "login", name: "Login", description: "Run `kimi login` in a terminal." }],
    });
    agent.handlers.set("session/new", () => new RpcFailure(-32603, "Not logged in"));
    await expect(harness(agent, { authHint: "", displayName: "Kimi Code" })).rejects.toMatchObject({
      code: "auth_required",
      message: "Kimi Code reported: Not logged in Sign in to Kimi Code first: Run `kimi login` in a terminal.",
    });
  });

  it("treats an empty model picker as signed out", async () => {
    const agent = new FakeAgent();
    agent.handlers.set("session/new", () => ({
      sessionId: "s1",
      configOptions: [{ id: "model", category: "model", type: "select", currentValue: "", options: [] }],
    }));
    await expect(harness(agent)).rejects.toMatchObject({
      code: "auth_required",
      message: "OpenCode has no model set up. Sign in to OpenCode in a terminal first (run `opencode auth login`).",
    });
  });

  it("rejects an unsupported protocol version", async () => {
    const agent = new FakeAgent({ protocolVersion: 2 });
    await expect(harness(agent)).rejects.toMatchObject({ code: "unsupported" });
    expect(agent.killed).toBe(true);
  });

  it("reports the agent's exit and stderr when it dies during the handshake", async () => {
    const agent = new FakeAgent();
    agent.handlers.delete("initialize");
    const original = agent.stdin.write;
    agent.stdin.write = (data: string) => {
      setImmediate(() => {
        agent.stderr.emit("data", "fatal: config is broken\n");
        agent.exit(3);
      });
      return original(data.replace(/"method":"initialize"/u, '"method":"ignored"'));
    };
    await expect(harness(agent)).rejects.toMatchObject({
      message: "OpenCode exited (3): fatal: config is broken",
    });
  });

  it("selects the requested model through session config options", async () => {
    const agent = new FakeAgent(
      { protocolVersion: 1 },
      {
        sessionId: "s1",
        configOptions: [
          { id: "model", category: "model", type: "select", currentValue: "opencode/big-pickle", options: [] },
          { id: "mode", category: "mode", type: "select", currentValue: "build", options: [] },
        ],
      },
    );
    agent.handlers.set("session/set_config_option", (params) => ({
      configOptions: [{ id: "model", category: "model", currentValue: params.value }],
    }));
    const { client } = await harness(agent, { model: "openai/gpt-5" });
    expect(agent.requests("session/set_config_option")[0]?.params).toEqual({
      sessionId: "s1",
      configId: "model",
      value: "openai/gpt-5",
    });
    await client.sendTurn({ text: "hi", model: "openai/gpt-5" });
    expect(agent.requests("session/set_config_option")).toHaveLength(1);
  });

  it("reports thought_level values and sets the level a turn asks for", async () => {
    const agent = new FakeAgent(
      { protocolVersion: 1 },
      {
        sessionId: "s1",
        configOptions: [
          {
            id: "effort",
            category: "thought_level",
            type: "select",
            currentValue: "medium",
            options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
          },
        ],
      },
    );
    agent.handlers.set("session/set_config_option", (params) => ({
      configOptions: [{ id: "effort", category: "thought_level", currentValue: params.value, options: [] }],
    }));
    const { client } = await harness(agent);
    expect(client.reasoningEfforts).toEqual(["low", "medium", "high"]);
    await client.sendTurn({ text: "hi", reasoningEffort: "high" });
    expect(agent.requests("session/set_config_option")[0]?.params).toEqual({
      sessionId: "s1",
      configId: "effort",
      value: "high",
    });
  });

  it("runs a turn without a level at Medium when the agent offers it", async () => {
    const agent = new FakeAgent(
      { protocolVersion: 1 },
      {
        sessionId: "s1",
        configOptions: [
          {
            id: "effort",
            category: "thought_level",
            type: "select",
            currentValue: "low",
            options: [{ value: "low" }, { value: "Medium" }, { value: "high" }],
          },
        ],
      },
    );
    agent.handlers.set("session/set_config_option", (params) => ({
      configOptions: [
        {
          id: "effort",
          category: "thought_level",
          type: "select",
          currentValue: params.value,
          options: [{ value: "low" }, { value: "Medium" }, { value: "high" }],
        },
      ],
    }));
    const { client } = await harness(agent);
    await client.sendTurn({ text: "hi" });
    expect(agent.requests("session/set_config_option")[0]?.params).toEqual({
      sessionId: "s1",
      configId: "effort",
      value: "Medium",
    });
    expect(client.reasoningEffort).toBe("Medium");
  });

  it("follows the levels of the model a turn switches to, and leaves a level that model lacks alone", async () => {
    // As Grok does: grok-4.7 takes xhigh, grok-4.5 tops out at high.
    const effort = (values: string[], current: string) => ({
      id: "reasoning_effort",
      category: "thought_level",
      type: "select",
      currentValue: current,
      options: values.map((value) => ({ value })),
    });
    const model = (current: string) => ({ id: "model", category: "model", type: "select", currentValue: current });
    const agent = new FakeAgent(
      { protocolVersion: 1 },
      { sessionId: "s1", configOptions: [model("grok-4.7"), effort(["xhigh", "high", "medium", "low"], "high")] },
    );
    agent.handlers.set("session/set_config_option", (params) =>
      params.configId === "model"
        ? { configOptions: [model(String(params.value)), effort(["high", "medium", "low"], "high")] }
        : { configOptions: [model("grok-4.5"), effort(["high", "medium", "low"], String(params.value))] },
    );
    const { client } = await harness(agent);
    expect(client.modelId).toBe("grok-4.7");
    expect(client.reasoningEfforts).toEqual(["xhigh", "high", "medium", "low"]);
    expect(client.reasoningEffort).toBe("high");
    await client.sendTurn({ text: "hi", model: "grok-4.5", reasoningEffort: "xhigh" });
    expect(client.modelId).toBe("grok-4.5");
    expect(client.reasoningEfforts).toEqual(["high", "medium", "low"]);
    // Only the model was set; xhigh was not sent to a model that would refuse it and fail the turn.
    expect(agent.requests("session/set_config_option").map((request) => request.params)).toEqual([
      { sessionId: "s1", configId: "model", value: "grok-4.5" },
    ]);
  });

  it("uses session/set_model when only the legacy models list is advertised", async () => {
    const agent = new FakeAgent(
      { protocolVersion: 1 },
      { sessionId: "s1", models: { currentModelId: "a", availableModels: [{ modelId: "a" }, { modelId: "b" }] } },
    );
    agent.handlers.set("session/set_model", () => ({}));
    const { client } = await harness(agent);
    await client.sendTurn({ text: "hi", model: "b" });
    expect(agent.requests("session/set_model")[0]?.params).toEqual({ sessionId: "s1", modelId: "b" });
    agent.finishPrompt();
    await tick();
    await client.sendTurn({ text: "again", model: "b" });
    expect(agent.requests("session/set_model")).toHaveLength(1);
  });

  it("tolerates agents without a model API and fails on a rejected model id", async () => {
    const quiet = new FakeAgent();
    const { client } = await harness(quiet, { model: "any" });
    expect(quiet.requests("session/set_model")).toHaveLength(1);
    await client.sendTurn({ text: "hi", model: "other" });
    expect(quiet.requests("session/set_model")).toHaveLength(1);

    const strict = new FakeAgent(
      { protocolVersion: 1 },
      { sessionId: "s1", configOptions: [{ id: "model", category: "model", currentValue: "x" }] },
    );
    strict.handlers.set(
      "session/set_config_option",
      () => new RpcFailure(-32602, "Invalid params: model not found: nope/x"),
    );
    await expect(harness(strict, { model: "nope/x" })).rejects.toMatchObject({
      code: "request_failed",
      message: "OpenCode could not switch to model nope/x: Invalid params: model not found: nope/x",
    });
  });
});

describe("AcpClient fork", () => {
  it("forks an earlier session through session/fork when the agent offers it", async () => {
    const agent = new FakeAgent({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } });
    agent.handlers.set("session/fork", () => ({ sessionId: "forked-1" }));
    const { client, events } = await harness(agent, { forkSessionId: "main-1" });
    expect(agent.received.map((message) => message.method)).toEqual(["initialize", "session/fork"]);
    expect(agent.received[1]?.params).toEqual({ sessionId: "main-1", cwd: "/work/tree", mcpServers: [] });
    expect(client.agentSessionId).toBe("forked-1");
    expect(events).toEqual([]);
  });

  it("refuses to start when the agent cannot fork, so the caller can hand the conversation over as text", async () => {
    const agent = new FakeAgent({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    await expect(harness(agent, { forkSessionId: "main-1" })).rejects.toMatchObject({ code: "unsupported" });
  });
});

describe("AcpClient resume", () => {
  const resumable = () => new FakeAgent({ protocolVersion: 1, agentCapabilities: { loadSession: true } });

  it("loads the earlier session and keeps its replayed history out of the event stream", async () => {
    const agent = resumable();
    agent.handlers.set("session/load", () => {
      agent.update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } }, "old-1");
      agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } }, "old-1");
      agent.update(
        { sessionUpdate: "tool_call", toolCallId: "call-old", title: "npm test", kind: "execute", status: "completed" },
        "old-1",
      );
      agent.update({ sessionUpdate: "tool_call", title: "no id" }, "old-1");
      agent.update({ sessionUpdate: "session_info_update", title: "old title" }, "old-1");
      return {
        configOptions: [
          {
            id: "effort",
            category: "thought_level",
            currentValue: "low",
            options: [{ value: "low" }, { value: "high" }],
          },
        ],
      };
    });
    const { client, events } = await harness(agent, { resumeSessionId: "old-1" });
    expect(agent.received.map((message) => message.method)).toEqual(["initialize", "session/load"]);
    expect(agent.received[1]?.params).toEqual({ sessionId: "old-1", cwd: "/work/tree", mcpServers: [] });
    expect(client.agentSessionId).toBe("old-1");
    expect(client.reasoningEfforts).toEqual(["low", "high"]);
    expect(events).toEqual([]);
    expect(client.transcript()).toEqual([]);

    const turn = await client.sendTurn({ text: "next question" });
    expect(agent.prompts[0]?.params).toEqual({
      sessionId: "old-1",
      prompt: [{ type: "text", text: "next question" }],
    });
    agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "new answer" } }, "old-1");
    agent.finishPrompt();
    await tick();
    expect(events).toEqual([
      { type: "turn.started", providerTurnId: turn.providerTurnId },
      { type: "assistant.delta", providerTurnId: turn.providerTurnId, text: "new answer" },
      { type: "turn.completed", providerTurnId: turn.providerTurnId, status: "completed" },
    ]);
  });

  it("offers the same MCP servers to session/load and accepts a null answer", async () => {
    const agent = resumable();
    agent.handlers.set("session/load", () => null);
    const server = { name: "memory", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], env: [] };
    const { client } = await harness(agent, { resumeSessionId: "old-1", mcpServers: [server] });
    expect(agent.received[1]?.params).toEqual({ sessionId: "old-1", cwd: "/work/tree", mcpServers: [server] });
    expect(client.agentSessionId).toBe("old-1");
  });

  it("refuses to resume when the agent does not advertise loadSession, without opening a new session", async () => {
    const agent = new FakeAgent();
    await expect(harness(agent, { resumeSessionId: "old-1" })).rejects.toMatchObject({
      code: "unsupported",
      message: "OpenCode cannot resume earlier sessions.",
    });
    expect(agent.received.map((message) => message.method)).toEqual(["initialize"]);
    expect(agent.killed).toBe(true);
  });

  it("fails the start when the agent cannot load the session", async () => {
    const agent = resumable();
    agent.handlers.set("session/load", () => new RpcFailure(-32602, "Session not found: old-1"));
    await expect(harness(agent, { resumeSessionId: "old-1" })).rejects.toMatchObject({
      code: "request_failed",
      message: "OpenCode could not resume session old-1: Session not found: old-1",
    });
    expect(agent.requests("session/new")).toEqual([]);
    expect(agent.killed).toBe(true);
  });
});

describe("AcpClient turns", () => {
  it("keeps Copilot and Devin children on the launching turn after a tool acknowledgement", async () => {
    const { client, agent, events } = await harness();
    const turn = await client.sendTurn({ text: "Delegate" });
    const copilot = (type: string) =>
      agent.send({
        jsonrpc: "2.0",
        method: "_github.com/copilot/sessionEvent",
        params: { sessionId: "s1", type, agentId: "worker", data: { toolCallId: "a" } },
      });
    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "a",
      title: "Review",
      status: "pending",
      rawInput: { mode: "background", agent_type: "explore" },
    });
    copilot("subagent.started");
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
    agent.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "b",
      _meta: { "cognition.ai/subagent_started": { agentId: "b", title: "Build" } },
    });
    agent.finishPrompt();
    await tick();
    agent.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Report" },
      _meta: { "github.com/copilot": { agentId: "worker" } },
    });
    copilot("subagent.completed");
    await client.sendTurn({ text: "Next" });
    agent.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "b",
      status: "completed",
      _meta: { "cognition.ai/subagent_completed": { agentId: "b", success: false, summary: "Build failed" } },
    });
    agent.update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
    expect(events.filter((e) => e.type === "tool.updated").slice(1)).toMatchObject([
      { tool: { name: "Agent", callId: "a", status: "running" } },
      { tool: { name: "Agent", callId: "b", status: "running" } },
      { providerTurnId: turn.providerTurnId, tool: { callId: "a", status: "completed", output: "Report" } },
      { providerTurnId: turn.providerTurnId, tool: { callId: "b", status: "failed", output: "Build failed" } },
    ]);
    await client.close();
  });

  it("passes on the title the agent gives the conversation, with or without a turn", async () => {
    const { client, agent, events } = await harness();
    agent.update({ sessionUpdate: "session_info_update", title: " Fix login " });
    agent.update({ sessionUpdate: "session_info_update", title: null, updatedAt: "2026-01-05T10:00:00Z" });
    agent.update({ sessionUpdate: "session_info_update", title: "Someone else's" }, "other-session");
    await tick();
    expect(events).toEqual([{ type: "session.titled", title: "Fix login" }]);
    await client.close();
  });

  it("streams text and tool calls, then completes on end_turn", async () => {
    const { client, agent, events } = await harness();
    const turn = await client.sendTurn({ text: "Create hello.txt" });
    expect(agent.prompts[0]?.params).toEqual({ sessionId: "s1", prompt: [{ type: "text", text: "Create hello.txt" }] });

    agent.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Creating " } });
    agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "the file." } });
    agent.update({ sessionUpdate: "plan", entries: [] });
    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "Write hello.txt",
      kind: "edit",
      status: "pending",
      locations: [{ path: "/work/tree/hello.txt" }],
      rawInput: { filePath: "/work/tree/hello.txt" },
    });
    agent.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      content: [{ type: "diff", path: "/work/tree/hello.txt", oldText: null, newText: "hi" }],
    });
    agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "call-2",
      title: "npm test",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "npm test" },
    });
    agent.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-2",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: "1 failing" } }],
    });
    agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ignored" } }, "other-session");
    agent.finishPrompt("end_turn");
    await tick();

    expect(events).toEqual([
      { type: "turn.started", providerTurnId: turn.providerTurnId },
      { type: "assistant.delta", providerTurnId: turn.providerTurnId, text: "Creating " },
      { type: "assistant.delta", providerTurnId: turn.providerTurnId, text: "the file." },
      {
        type: "tool.updated",
        providerTurnId: turn.providerTurnId,
        tool: {
          callId: "call-1",
          name: "Edit",
          title: "Write hello.txt",
          input: { filePath: "/work/tree/hello.txt", paths: ["/work/tree/hello.txt"] },
          status: "running",
        },
      },
      {
        type: "tool.updated",
        providerTurnId: turn.providerTurnId,
        tool: {
          callId: "call-1",
          name: "Edit",
          title: "Write hello.txt",
          input: { filePath: "/work/tree/hello.txt", paths: ["/work/tree/hello.txt"] },
          status: "completed",
          lines: { added: 1, removed: 0 },
        },
      },
      {
        type: "tool.updated",
        providerTurnId: turn.providerTurnId,
        tool: {
          callId: "call-2",
          name: "Execute",
          title: "npm test",
          input: { command: "npm test" },
          status: "running",
        },
      },
      {
        type: "tool.updated",
        providerTurnId: turn.providerTurnId,
        tool: {
          callId: "call-2",
          name: "Execute",
          title: "npm test",
          input: { command: "npm test" },
          status: "failed",
          output: "1 failing",
        },
      },
      { type: "turn.completed", providerTurnId: turn.providerTurnId, status: "completed" },
    ]);
    expect(client.transcript()).toEqual([
      { providerTurnId: turn.providerTurnId, text: "Creating the file.", status: "completed", sessionId: "s1" },
    ]);
  });

  it("rejects a second turn while one is running", async () => {
    const { client } = await harness();
    await client.sendTurn({ text: "one" });
    await expect(client.sendTurn({ text: "two" })).rejects.toMatchObject({
      code: "request_failed",
      message: "OpenCode already has a turn in progress.",
    });
  });

  it("maps other stop reasons onto the completed status", async () => {
    const { client, agent, events } = await harness();
    const turn = await client.sendTurn({ text: "go" });
    agent.finishPrompt("max_tokens");
    await tick();
    expect(events.at(-1)).toEqual({
      type: "turn.completed",
      providerTurnId: turn.providerTurnId,
      status: "max_tokens",
    });
  });

  it("fails the turn with the sign-in hint when the prompt needs auth", async () => {
    const { client, agent, events } = await harness();
    const turn = await client.sendTurn({ text: "go" });
    agent.failPrompt(-32000, "Authentication required");
    await tick();
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      providerTurnId: turn.providerTurnId,
      message: "Sign in to OpenCode in a terminal first (run `opencode auth login`).",
    });
    const next = await client.sendTurn({ text: "retry" });
    agent.failPrompt(-32603, "Internal error");
    await tick();
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      providerTurnId: next.providerTurnId,
      message: "OpenCode turn failed: Internal error",
    });
    const expired = await client.sendTurn({ text: "again" });
    agent.failPrompt(-32603, "Internal error: This API key has expired.");
    await tick();
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      providerTurnId: expired.providerTurnId,
      message:
        "OpenCode reported: Internal error: This API key has expired. Sign in to OpenCode in a terminal first (run `opencode auth login`).",
    });
  });

  it("sends image blocks only when the agent supports images", async () => {
    const reads: string[] = [];
    const readAttachment = async (path: string) => {
      reads.push(path);
      if (path.endsWith("missing.png")) throw new Error("ENOENT");
      return Buffer.from("png-bytes");
    };
    const images = new FakeAgent({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } });
    const { client } = await harness(images, { readAttachment });
    await client.sendTurn({
      text: "look",
      attachments: [
        { mimeType: "image/png", path: "/store/a.png" },
        { mimeType: "image/png", path: "/store/missing.png" },
      ],
    });
    expect(images.prompts[0]?.params.prompt).toEqual([
      { type: "text", text: "look" },
      { type: "image", mimeType: "image/png", data: Buffer.from("png-bytes").toString("base64") },
    ]);

    const textOnly = new FakeAgent();
    const plain = await harness(textOnly, { readAttachment });
    await plain.client.sendTurn({ text: "look", attachments: [{ mimeType: "image/png", path: "/store/b.png" }] });
    expect(textOnly.prompts[0]?.params.prompt).toEqual([{ type: "text", text: "look" }]);
    expect(reads).toEqual(["/store/a.png", "/store/missing.png"]);
  });

  it("cancels on interrupt and waits for the cancelled prompt before the next one", async () => {
    const { client, agent, events } = await harness();
    const turn = await client.sendTurn({ text: "long job" });
    await client.interruptTurn(turn.providerTurnId);
    expect(agent.requests("session/cancel")).toEqual([
      { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } },
    ]);
    expect(events.at(-1)).toEqual({
      type: "turn.completed",
      providerTurnId: turn.providerTurnId,
      status: "interrupted",
    });

    const next = client.sendTurn({ text: "next" });
    await tick();
    expect(agent.prompts).toHaveLength(1);
    agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } });
    agent.finishPrompt("cancelled", 0);
    const started = await next;
    expect(agent.prompts).toHaveLength(2);
    expect(events.filter((event) => event.type === "assistant.delta")).toEqual([]);
    expect(events.at(-1)).toEqual({ type: "turn.started", providerTurnId: started.providerTurnId });
    await expect(client.interruptTurn("someone-else")).rejects.toMatchObject({ code: "request_failed" });
  });

  it("ends the sub-agents of an interrupted turn with it", async () => {
    const { client, agent, events } = await harness();
    await client.sendTurn({ text: "Delegate" });
    agent.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "child",
      _meta: { "cognition.ai/subagent_started": { agentId: "child", title: "Build" } },
    });
    agent.update({ sessionUpdate: "tool_call", toolCallId: "plain", title: "Task", status: "in_progress" });
    await client.interruptTurn();
    expect(events.slice(-3)).toMatchObject([
      { type: "tool.updated", tool: { callId: "child", status: "failed" } },
      { type: "tool.updated", tool: { callId: "plain", status: "failed" } },
      { type: "turn.completed", status: "interrupted" },
    ]);
  });

  it("fails the turn, rejects pending requests, and closes the session when the agent exits", async () => {
    const agent = new FakeAgent();
    const { client, events } = await harness(agent);
    const turn = await client.sendTurn({ text: "go" });
    agent.stderr.emit("data", "panic: out of memory\n");
    agent.exit(1);
    await tick();
    expect(events).toEqual([
      { type: "turn.started", providerTurnId: turn.providerTurnId },
      {
        type: "turn.failed",
        providerTurnId: turn.providerTurnId,
        message: "OpenCode exited (1): panic: out of memory",
      },
      { type: "session.closed", reason: "OpenCode exited (1): panic: out of memory" },
    ]);
    await expect(client.sendTurn({ text: "again" })).rejects.toMatchObject({ code: "closed" });
  });

  it("kills the agent on close", async () => {
    const { client, agent, events } = await harness();
    await client.sendTurn({ text: "go" });
    await client.close();
    await tick();
    expect(agent.killed).toBe(true);
    expect(events.map((event) => event.type)).toEqual(["turn.started"]);
    await expect(client.sendTurn({ text: "next" })).rejects.toMatchObject({ code: "closed" });
  });
});

describe("AcpClient agent requests", () => {
  const options = [
    { optionId: "once", name: "Allow once", kind: "allow_once" },
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "no", name: "Reject", kind: "reject_once" },
  ];
  const permission = (id: number) => ({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId: "s1",
      toolCall: { toolCallId: "call-9", title: "rm -rf build", kind: "execute", rawInput: { command: "rm -rf build" } },
      options,
    },
  });

  it("allows each request once in full access, so lowering it takes effect, and refuses fs and terminal methods", async () => {
    const { client, agent, events } = await harness();
    await client.sendTurn({ text: "go" });
    agent.send(permission(100));
    agent.send({ jsonrpc: "2.0", id: 101, method: "fs/read_text_file", params: { path: "/etc/passwd" } });
    agent.send({ jsonrpc: "2.0", id: "t1", method: "terminal/create", params: {} });
    expect(agent.responseTo(100)).toEqual({
      jsonrpc: "2.0",
      id: 100,
      result: { outcome: { outcome: "selected", optionId: "once" } },
    });
    expect(agent.responseTo(101)).toMatchObject({ error: { code: -32601 } });
    expect(agent.responseTo("t1")).toMatchObject({ error: { code: -32601 } });
    expect(events.some((event) => event.type === "approval.requested")).toBe(false);
  });

  it("surfaces approvals in supervised mode and answers with the chosen option", async () => {
    const { client, agent, events } = await harness(new FakeAgent(), { permissionMode: "supervised" });
    const turn = await client.sendTurn({ text: "go" });
    agent.send(permission(200));
    agent.send(permission(201));
    agent.send(permission(202));
    const requests = events.flatMap((event) => (event.type === "approval.requested" ? [event] : []));
    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({
      providerTurnId: turn.providerTurnId,
      payload: {
        toolName: "rm -rf build",
        input: { command: "rm -rf build" },
        toolCallId: "call-9",
        kind: "execute",
        options,
      },
    });
    expect(agent.responseTo(200)).toBeUndefined();

    await client.respondToPermission(requests[0]?.requestId ?? "", { allow: true });
    await client.respondToPermission(requests[1]?.requestId ?? "", { allow: false });
    expect(agent.responseTo(200)?.result).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    expect(agent.responseTo(201)?.result).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    await expect(client.respondToPermission(requests[0]?.requestId ?? "", { allow: true })).rejects.toMatchObject({
      code: "request_failed",
    });

    agent.finishPrompt();
    await tick();
    expect(agent.responseTo(202)?.result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("fills missing permission tool details from the earlier tool_call update", async () => {
    const { client, agent, events } = await harness(new FakeAgent(), { permissionMode: "supervised" });
    await client.sendTurn({ text: "list files" });
    agent.send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-ls",
          title: "Run ls",
          kind: "execute",
          status: "pending",
          rawInput: { command: "ls -la" },
          content: [{ type: "diff", path: "/w/a.ts", oldText: "one", newText: "two" }],
          locations: [{ path: "/w/b.ts" }],
        },
      },
    });
    agent.send({
      jsonrpc: "2.0",
      id: 210,
      method: "session/request_permission",
      params: {
        sessionId: "s1",
        toolCall: { toolCallId: "call-ls" },
        options,
      },
    });
    const request = events.find((event) => event.type === "approval.requested");
    expect(request).toMatchObject({
      type: "approval.requested",
      payload: {
        toolName: "Run ls",
        input: { command: "ls -la" },
        content: [{ type: "diff", path: "/w/a.ts", oldText: "one", newText: "two" }],
        locations: [{ path: "/w/b.ts" }, { path: "/w/a.ts" }],
        toolCallId: "call-ls",
        kind: "execute",
        options,
      },
    });
  });

  it("never offers or picks Devin's plan_bypass when a plan is accepted", async () => {
    // Devin's plan exit, as recorded: bypass first, both allow_once.
    const planExit = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId: "s1",
        toolCall: { toolCallId: "plan-1", title: "Exit plan mode" },
        options: [
          { optionId: "plan_bypass", name: "Implement and bypass permissions", kind: "allow_once" },
          { optionId: "plan_accept_edits", name: "Implement, accepting edits", kind: "allow_once" },
          { optionId: "plan_reject", name: "Keep planning", kind: "reject_once" },
        ],
      },
    });
    const { client, agent, events } = await harness(new FakeAgent(), { permissionMode: "supervised" });
    await client.sendTurn({ text: "go" });
    agent.send(planExit(600));
    const request = events.find((event) => event.type === "approval.requested");
    expect(request?.type === "approval.requested" && JSON.stringify(request.payload)).not.toContain("plan_bypass");
    await client.respondToPermission(request?.type === "approval.requested" ? request.requestId : "", { allow: true });
    expect(agent.responseTo(600)?.result).toEqual({ outcome: { outcome: "selected", optionId: "plan_accept_edits" } });
    agent.finishPrompt();
    await tick();

    await client.sendTurn({ text: "again", permissionMode: "full-access" });
    agent.send(planExit(601));
    expect(agent.responseTo(601)?.result).toEqual({ outcome: { outcome: "selected", optionId: "plan_accept_edits" } });
  });

  it("switches the agent's session mode to match each turn's permission mode", async () => {
    const mode = (current: string) => ({
      id: "mode",
      category: "mode",
      type: "select",
      currentValue: current,
      options: [{ value: "accept-edits" }, { value: "plan" }, { value: "bypass" }],
    });
    const agent = new FakeAgent({ protocolVersion: 1 }, { sessionId: "s1", configOptions: [mode("accept-edits")] });
    agent.handlers.set("session/set_config_option", (params) => ({ configOptions: [mode(String(params.value))] }));
    const { client } = await harness(agent, {
      permissionMode: "supervised",
      sessionModes: { "read-only": "plan", supervised: "accept-edits", "full-access": "accept-edits" },
    });
    await client.sendTurn({ text: "go" });
    expect(agent.requests("session/set_config_option")).toHaveLength(0);
    agent.finishPrompt();
    await tick();

    await client.sendTurn({ text: "look only", permissionMode: "read-only" });
    expect(agent.requests("session/set_config_option").map((request) => request.params)).toEqual([
      { sessionId: "s1", configId: "mode", value: "plan" },
    ]);
    agent.finishPrompt();
    await tick();

    await client.sendTurn({ text: "go ahead", permissionMode: "full-access" });
    expect(agent.requests("session/set_config_option").at(-1)?.params).toEqual({
      sessionId: "s1",
      configId: "mode",
      value: "accept-edits",
    });
  });

  it("takes a new permission mode with a turn and keeps it for the turns after", async () => {
    const { client, agent, events } = await harness();
    await client.sendTurn({ text: "go", permissionMode: "supervised" });
    agent.send(permission(500));
    expect(agent.responseTo(500)).toBeUndefined();
    expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(1);
    agent.finishPrompt();
    await tick();

    await client.sendTurn({ text: "again" });
    agent.send(permission(501));
    expect(agent.responseTo(501)).toBeUndefined();
    agent.finishPrompt();
    await tick();

    await client.sendTurn({ text: "go ahead", permissionMode: "full-access" });
    agent.send(permission(502));
    expect(agent.responseTo(502)?.result).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
  });

  it("allows reading tools and rejects everything else in read-only mode without asking", async () => {
    const { client, agent, events } = await harness(new FakeAgent(), { permissionMode: "read-only" });
    await client.sendTurn({ text: "go" });
    agent.send(permission(400));
    const read = permission(401);
    read.params.toolCall = { toolCallId: "call-10", title: "Read README.md", kind: "read", rawInput: { command: "" } };
    agent.send(read);
    expect(agent.responseTo(400)?.result).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    expect(agent.responseTo(401)?.result).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    expect(events.some((event) => event.type === "approval.requested")).toBe(false);
  });

  it("runs the tools it is told to trust without asking, even read-only, by the title of the earlier tool call", async () => {
    const { client, agent, events } = await harness(new FakeAgent(), {
      permissionMode: "read-only",
      approveTool: (name) => name === "task_done (zli MCP Server)",
    });
    await client.sendTurn({ text: "go" });
    agent.send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-z",
          title: "task_done (zli MCP Server)",
          kind: "other",
        },
      },
    });
    agent.send({
      jsonrpc: "2.0",
      id: 500,
      method: "session/request_permission",
      params: { sessionId: "s1", toolCall: { toolCallId: "call-z" }, options },
    });
    expect(agent.responseTo(500)?.result).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    expect(events.some((event) => event.type === "approval.requested")).toBe(false);
  });

  it("refuses a request that touches ZLI's own files, even with full access, and allows others", async () => {
    const { client, agent, events } = await harness(new FakeAgent(), { privateDir: "C:\\Users\\me\\ZLI" });
    await client.sendTurn({ text: "go" });
    const reading = (id: number, path: string) => {
      const request = permission(id);
      return {
        ...request,
        params: { ...request.params, toolCall: { toolCallId: `call-${id}`, kind: "read", locations: [{ path }] } },
      };
    };
    agent.send(reading(600, "C:\\Users\\me\\ZLI\\secrets-key.bin"));
    agent.send(reading(601, "D:\\repo\\README.md"));
    expect(agent.responseTo(600)?.result).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    expect(agent.responseTo(601)?.result).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    expect(events.some((event) => event.type === "approval.requested")).toBe(false);
  });

  it("cancels a permission request that arrives with no turn running", async () => {
    const { agent } = await harness(new FakeAgent(), { permissionMode: "supervised" });
    agent.send(permission(300));
    expect(agent.responseTo(300)?.result).toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("AcpClient framing", () => {
  it("joins split lines and skips stdout noise", async () => {
    const { client, agent, events } = await harness();
    const turn = await client.sendTurn({ text: "go" });
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } },
      },
    });
    agent.stdout.emit("data", "Starting agent...\n");
    agent.stdout.emit("data", "{not json\n");
    agent.stdout.emit("data", line.slice(0, 20));
    agent.stdout.emit("data", `${line.slice(20)}\r\n`);
    expect(events).toEqual([
      { type: "turn.started", providerTurnId: turn.providerTurnId },
      { type: "assistant.delta", providerTurnId: turn.providerTurnId, text: "Hi" },
    ]);
  });

  it("reports a malformed session update without failing the turn", async () => {
    const { client, agent, events } = await harness();
    await client.sendTurn({ text: "go" });
    agent.send({ jsonrpc: "2.0", method: "session/update", params: { update: {} } });
    agent.update({ sessionUpdate: "tool_call", title: "no id" });
    expect(events.slice(1)).toEqual([
      { type: "protocol.error", message: "Malformed OpenCode session update." },
      { type: "protocol.error", message: "Malformed OpenCode session update." },
    ]);
  });
});

describe("AcpClient startup checks", () => {
  it("fails fast when the CLI path does not exist", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "zli-acp-"));
    await expect(
      AcpClient.start({ command: join(cwd, "missing-agent"), args: ["acp"], cwd, displayName: "OpenCode" }),
    ).rejects.toMatchObject({
      code: "cli_missing",
      message: `OpenCode CLI was not found at ${join(cwd, "missing-agent")}.`,
    });
  });

  it("reports a missing worktree without blaming the CLI", async () => {
    const cwd = join(mkdtempSync(join(tmpdir(), "zli-acp-")), "missing-tree");
    await expect(AcpClient.start({ command: join(cwd, "agent"), cwd, displayName: "Goose" })).rejects.toMatchObject({
      code: "request_failed",
      message: `Goose working directory does not exist: ${cwd}.`,
    });
  });
});

describe("AcpClient usage", () => {
  it("keeps context and the cost added during each turn, including updates that land after the prompt ends", async () => {
    const { client, agent, events } = await harness();
    const first = await client.sendTurn({ text: "One" });
    agent.update({
      sessionUpdate: "usage_update",
      used: 5_000,
      size: 128_000,
      cost: { amount: 0.25, currency: "USD" },
    });
    agent.update({ sessionUpdate: "usage_update", used: 9_000, size: 128_000, cost: { amount: 0.4, currency: "USD" } });
    agent.finishPrompt();
    await new Promise((resolve) => setImmediate(resolve));
    agent.update({
      sessionUpdate: "usage_update",
      used: 9_500,
      size: 128_000,
      cost: { amount: 0.45, currency: "USD" },
    });
    const second = await client.sendTurn({ text: "Two" });
    agent.update({
      sessionUpdate: "usage_update",
      used: 12_000,
      size: 128_000,
      cost: { amount: 0.6, currency: "USD" },
    });
    agent.update({ sessionUpdate: "usage_update", used: 12_500, size: 128_000, cost: { amount: 9, currency: "EUR" } });

    const usage = events.filter((event) => event.type === "usage.updated");
    expect(usage.map((event) => event.providerTurnId)).toEqual([
      first.providerTurnId,
      first.providerTurnId,
      first.providerTurnId,
      second.providerTurnId,
      second.providerTurnId,
    ]);
    expect(usage[2]?.usage).toEqual({ contextTokens: 9_500, contextWindow: 128_000, costUsd: 0.45 });
    expect(usage[3]?.usage).toEqual({
      contextTokens: 12_000,
      contextWindow: 128_000,
      costUsd: expect.closeTo(0.15, 9),
    });
    expect(usage[4]?.usage).toEqual({
      contextTokens: 12_500,
      contextWindow: 128_000,
      costUsd: expect.closeTo(0.15, 9),
    });
  });

  it("reads token counts from the prompt response when the agent sends them", async () => {
    const { client, agent, events } = await harness();
    const turn = await client.sendTurn({ text: "One" });
    const prompt = agent.prompts[0];
    agent.send({
      jsonrpc: "2.0",
      id: prompt?.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 800, cachedReadTokens: 600, outputTokens: 90 } },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toContainEqual({
      type: "usage.updated",
      providerTurnId: turn.providerTurnId,
      usage: { inputTokens: 800, cachedInputTokens: 600, outputTokens: 90 },
    });
  });
});
