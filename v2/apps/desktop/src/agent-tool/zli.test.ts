import { describe, expect, it } from "vitest";

import { parseZliArgs, runZli, ZliUsageError } from "./cli.js";
import { AGENT_MCP_TOOLS, createAgentMcpServer } from "./mcp.js";

describe("zli command", () => {
  it("maps commands to agent actions", () => {
    expect(parseZliArgs(["agents"])).toEqual({ kind: "call", action: "agentlist", input: {} });
    expect(parseZliArgs(["read", "abcd1234", "--limit", "5"])).toEqual({
      kind: "call",
      action: "agentread",
      input: { agent: "abcd1234", limit: 5 },
    });
    expect(parseZliArgs(["send", "abcd1234", "please", "rebase"])).toEqual({
      kind: "call",
      action: "agentsend",
      input: { agent: "abcd1234", text: "please rebase" },
    });
    expect(
      parseZliArgs(["start", "claude-code", "Write", "docs", "--terminal", "--same-worktree", "--model=opus"]),
    ).toEqual({
      kind: "call",
      action: "agentstart",
      input: { provider: "claude-code", prompt: "Write docs", mode: "terminal", worktree: "same", model: "opus" },
    });
    expect(parseZliArgs(["connect", "github", "to", "open", "a", "PR"])).toEqual({
      kind: "call",
      action: "agentconnect",
      input: { service: "github", reason: "to open a PR" },
    });
    expect(parseZliArgs(["agents", "--all-projects"])).toEqual({
      kind: "call",
      action: "agentlist",
      input: { allProjects: true },
    });
    expect(parseZliArgs(["send", "bob", "--project", "api", "check", "the", "contract"])).toEqual({
      kind: "call",
      action: "agentsend",
      input: { agent: "bob", project: "api", text: "check the contract" },
    });
    expect(parseZliArgs(["send", "lead", "done", "--as", "helper"])).toEqual({
      kind: "call",
      action: "agentsend",
      input: { agent: "lead", text: "done", as: "helper" },
    });
    expect(parseZliArgs(["start", "codex", "Check", "links", "--as=helper"])).toEqual({
      kind: "call",
      action: "agentstart",
      input: { provider: "codex", prompt: "Check links", as: "helper" },
    });
    expect(parseZliArgs(["read", "api/bob"])).toEqual({
      kind: "call",
      action: "agentread",
      input: { agent: "api/bob" },
    });
    expect(parseZliArgs(["start", "codex", "Review", "auth", "--name", "John"])).toEqual({
      kind: "call",
      action: "agentstart",
      input: { provider: "codex", prompt: "Review auth", name: "John" },
    });
    expect(
      parseZliArgs(["start", "droid", "Test", "it", "--model=opus", "--reasoning=medium", "--account", "taxzygg"]),
    ).toEqual({
      kind: "call",
      action: "agentstart",
      input: { provider: "droid", prompt: "Test it", model: "opus", reasoning: "medium", account: "taxzygg" },
    });
    expect(parseZliArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseZliArgs(["mcp"])).toEqual({ kind: "mcp" });
  });

  it("explains bad usage", () => {
    expect(() => parseZliArgs(["send", "abcd1234"])).toThrow(new ZliUsageError("send needs a message."));
    expect(() => parseZliArgs(["read", "x", "--limit", "0"])).toThrow("--limit must be a whole number above 0.");
    expect(() => parseZliArgs(["agents", "--tab", "1"])).toThrow("Unknown option --tab.");
    expect(() => parseZliArgs(["connect"])).toThrow("connect needs a service such as github or linear.");
  });

  it("prints terminal output as text and other results as JSON", async () => {
    const printed: string[] = [];
    const io = {
      stdout: (text: string | Buffer) => printed.push(String(text)),
      stderr: (text: string | Buffer) => printed.push(`err:${text}`),
    };
    await runZli({ kind: "call", action: "agentread", input: {} }, async () => ({ output: "$ npm test" }), io);
    await runZli({ kind: "call", action: "agentlist", input: {} }, async () => ({ agents: [] }), io);
    await runZli(
      { kind: "call", action: "agentconnect", input: {} },
      async () => ({ status: "asked", message: "Asked the person to connect GitHub in ZLI." }),
      io,
    );
    const code = await runZli(
      { kind: "call", action: "agentsend", input: {} },
      async () => {
        throw new Error("That agent is you.");
      },
      io,
    );
    expect(printed).toEqual([
      "$ npm test\n",
      '{\n  "agents": []\n}\n',
      "Asked the person to connect GitHub in ZLI.\n",
      "err:That agent is you.\n",
    ]);
    expect(code).toBe(1);
  });
});

describe("zli MCP server", () => {
  const listNames = async (access: string) => {
    const server = createAgentMcpServer(async (action) => (action === "agentaccess" ? { access } : null));
    const response = (await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    return response.result.tools.map((tool) => tool.name);
  };

  it("lists only the tools Settings allow", async () => {
    expect(await listNames("full")).toEqual([
      "list_agents",
      "read_agent",
      "message_agent",
      "start_agent",
      "find_tools",
      "use_tool",
      "connect_service",
      "request_secret",
      "show_html",
      "show_image",
      "task_done",
      "ask_person",
      "remember",
      "review_verdict",
      "hand_off",
      "list_buddies",
      "assign_task",
      "task_status",
      "task_revise",
      "goal_done",
      "start_team",
      "team_plan",
      "set_routine",
    ]);
    // A buddy can still report on its own job when Settings keep agents to reading.
    expect(await listNames("read")).toEqual([
      "list_agents",
      "read_agent",
      "find_tools",
      "use_tool",
      "connect_service",
      "request_secret",
      "show_html",
      "show_image",
      "task_done",
      "ask_person",
      "remember",
      "review_verdict",
      "list_buddies",
      "task_status",
      "goal_done",
      "team_plan",
    ]);
    // Connected services' tools are not about other agents, and asking the person changes nothing, so turning agent tools off leaves them.
    expect(await listNames("off")).toEqual(["find_tools", "use_tool", "request_secret", "ask_person"]);
  });

  it("passes a connected service's tool result through use_tool as the service gave it", async () => {
    const calls: [string, unknown][] = [];
    const server = createAgentMcpServer(async (action, input) => {
      calls.push([action, input]);
      return { content: [{ type: "text", text: "Deployed to https://web.vercel.app" }] };
    });
    const called = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "use_tool", arguments: { service: "vercel", tool: "deploy", arguments: { project: "web" } } },
    })) as { result: { content: unknown[]; isError?: boolean } };
    expect(called.result.content).toEqual([{ type: "text", text: "Deployed to https://web.vercel.app" }]);
    expect(called.result.isError).toBeUndefined();
    expect(calls[0]?.[0]).toBe("tooluse");
    expect(calls[0]?.[1]).toMatchObject({ service: "vercel", tool: "deploy", arguments: { project: "web" } });
  });

  it("answers a shown page or image with plain text", async () => {
    const calls: [string, unknown][] = [];
    const server = createAgentMcpServer(async (action, input) => {
      calls.push([action, input]);
      return { output: "Shown in the chat." };
    });
    const called = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "show_html", arguments: { html: "<p>hi</p>", title: "Card", height: 200 } },
    })) as { result: { content: unknown[] } };
    expect(called.result.content).toEqual([{ type: "text", text: "Shown in the chat." }]);
    expect(calls[0]).toEqual(["showhtml", { html: "<p>hi</p>", title: "Card", height: 200 }]);
  });

  it("lists every tool when ZLI cannot be reached, so calls explain the problem", async () => {
    const server = createAgentMcpServer(async () => {
      throw new Error("ZLI is not running, so other agents cannot be reached.");
    });
    const listed = (await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result: { tools: unknown[] };
    };
    expect(listed.result.tools).toHaveLength(AGENT_MCP_TOOLS.length);
    const called = (await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_agents", arguments: {} },
    })) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(called.result.isError).toBe(true);
    expect(called.result.content[0]?.text).toBe("ZLI is not running, so other agents cannot be reached.");
  });

  it("passes declared arguments and cwd to the action", async () => {
    const calls: unknown[] = [];
    const server = createAgentMcpServer(async (action, input) => {
      calls.push([action, input]);
      return { delivered: true };
    });
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "message_agent", arguments: { agent: "abcd", text: "hi", cwd: "/work", extra: 1 } },
    });
    expect(calls).toEqual([["agentsend", { agent: "abcd", text: "hi", cwd: "/work" }]]);
  });
});
