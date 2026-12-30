import { describe, expect, it, vi } from "vitest";

import { CodexAppServerClient, type CodexPeer, type CodexProviderEvent, lastLines } from "./client.js";
import { decodeJsonRpc } from "./protocol.js";

class FakePeer implements CodexPeer {
  readonly requests: Array<{ method: string; params: unknown }> = [];
  readonly responses: Array<{ requestId: string | number; result: unknown }> = [];
  readonly errors: Array<{ requestId: string | number; error: { code: number; message: string } }> = [];
  private readonly listeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  /** Messages the server sends while a request is still being answered. */
  readonly during = new Map<string, () => void>();

  async request(method: string, params: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    this.during.get(method)?.();
    switch (method) {
      case "initialize":
        return { serverInfo: { name: "codex", version: "test" } };
      case "thread/start":
        return { thread: { id: "provider-thread-1" } };
      case "thread/resume":
        return { thread: { id: (params as { threadId: string }).threadId, turns: [{ id: "old-turn", items: [] }] } };
      case "thread/fork":
        return { thread: { id: "forked-thread", turns: [{ id: "old-turn", items: [] }] } };
      case "turn/start":
        return { turn: { id: "provider-turn-1" } };
      case "thread/read":
        return { thread: { id: "provider-thread-1", turns: [] } };
      case "thread/rollback":
        return { thread: { id: "provider-thread-1", turns: [] } };
      default:
        return {};
    }
  }

  respond(requestId: string | number, result: unknown): Promise<void> {
    this.responses.push({ requestId, result });
    return Promise.resolve();
  }

  respondError(requestId: string | number, error: { code: number; message: string }): Promise<void> {
    this.errors.push({ requestId, error });
    return Promise.resolve();
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async close(): Promise<void> {
    for (const listener of this.closeListeners) listener();
  }

  emit(message: unknown): void {
    for (const listener of this.listeners) listener(message);
  }

  die(message = "Codex exited"): void {
    const error = new Error(message);
    for (const listener of this.closeListeners) listener(error);
  }
}

describe("CodexAppServerClient", () => {
  it("reports the sub-agents a thread starts and writes to, in both of Codex's shapes", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    const item = (value: Record<string, unknown>, method = "item/completed") =>
      peer.emit({ jsonrpc: "2.0", method, params: { threadId: "main", turnId: "t1", item: value } });
    const spawn = { type: "collabAgentToolCall", id: "c1", tool: "spawnAgent", prompt: "Fix it", model: "gpt" };
    item({ ...spawn, status: "inProgress", receiverThreadIds: [] }, "item/started");
    item({ ...spawn, status: "completed", receiverThreadIds: ["child-1"] });
    item({ type: "collabAgentToolCall", id: "c2", tool: "wait", status: "completed", receiverThreadIds: ["child-1"] });
    item({ type: "subAgentActivity", id: "c3", kind: "started", agentThreadId: "child-2", agentPath: "/root/fix_it" });
    item({
      type: "subAgentActivity",
      id: "c4",
      kind: "completed",
      agentThreadId: "child-2",
      agentPath: "/root/fix_it",
    });
    item({
      type: "collabAgentToolCall",
      id: "c5",
      tool: "sendInput",
      status: "completed",
      prompt: "Go on",
      receiverThreadIds: ["child-1"],
    });
    for (const tool of ["sendMessage", "followupTask"])
      item({ type: "collabAgentToolCall", id: tool, tool, status: "completed", receiverThreadIds: ["child-1"] });
    expect(events.flatMap((event) => (event.type === "subagent.seen" ? [event.subAgent] : []))).toEqual([
      { agentThreadId: "child-1", kind: "started", prompt: "Fix it", model: "gpt" },
      { agentThreadId: "child-2", kind: "started", path: "/root/fix_it" },
      { agentThreadId: "child-1", kind: "messaged" },
      { agentThreadId: "child-1", kind: "messaged" },
      { agentThreadId: "child-1", kind: "messaged" },
    ]);
    expect(events.flatMap((event) => (event.type === "tool.updated" ? [event.tool.name] : []))).toEqual([
      "SendMessage",
      "SendMessage",
      "SendMessage",
    ]);
  });

  it("can send an answer again after it did not reach Codex", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    peer.emit({
      jsonrpc: "2.0",
      id: 7,
      method: "item/permissions/requestApproval",
      params: { threadId: "t", turnId: "u", itemId: "i", permissions: { network: { enabled: true } } },
    });
    const respond = peer.respond.bind(peer);
    peer.respond = () => Promise.reject(new Error("Pipe is busy."));
    await expect(client.respondToRequest("7", { decision: "accept" })).rejects.toThrow("Pipe is busy.");
    peer.respond = respond;
    await client.respondToRequest("7", { decision: "accept" });
    // Only a request the client still knows gets an answer in the shape it asked for.
    expect(peer.responses).toMatchObject([{ requestId: 7, result: { permissions: { network: { enabled: true } } } }]);
  });

  it("compacts a thread and takes the turn id from the turn Codex starts for it", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    peer.during.set("thread/compact/start", () =>
      peer.emit({
        jsonrpc: "2.0",
        method: "turn/started",
        params: { threadId: "provider-thread-1", turn: { id: "compact-turn-1", status: "inProgress" } },
      }),
    );

    await expect(client.compactThread("provider-thread-1")).resolves.toEqual({ providerTurnId: "compact-turn-1" });
    expect(peer.requests.at(-1)).toEqual({ method: "thread/compact/start", params: { threadId: "provider-thread-1" } });
  });

  it("steers the running turn with turn/steer, naming the turn it expects", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    await client.steerTurn({
      providerThreadId: "provider-thread-1",
      providerTurnId: "provider-turn-1",
      text: "Skip the slow tests",
      imagePaths: ["C:shotsa.png"],
    });
    expect(peer.requests.at(-1)).toEqual({
      method: "turn/steer",
      params: {
        threadId: "provider-thread-1",
        expectedTurnId: "provider-turn-1",
        input: [
          { type: "text", text: "Skip the slow tests" },
          { type: "localImage", path: "C:shotsa.png" },
        ],
      },
    });
  });

  it("fails a compaction that never starts a turn", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    await expect(client.compactThread("provider-thread-1", 10)).rejects.toThrow("did not start compacting");
  });

  it("initializes once, starts a session, sends turns, and normalizes structured events", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));

    await expect(client.startSession({ cwd: "C:/workspace/tree" })).resolves.toEqual({
      providerThreadId: "provider-thread-1",
    });
    await expect(client.sendTurn({ providerThreadId: "provider-thread-1", text: "Fix the bug" })).resolves.toEqual({
      providerTurnId: "provider-turn-1",
    });
    peer.emit({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "provider-thread-1", turnId: "provider-turn-1" },
    });
    peer.emit({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "provider-thread-1", turnId: "provider-turn-1", delta: "hello" },
    });
    peer.emit({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "provider-thread-1", turnId: "provider-turn-1", status: "completed" },
    });

    expect(peer.requests.map((request) => request.method)).toEqual(["initialize", "thread/start", "turn/start"]);
    expect(events).toEqual([
      { type: "turn.started", providerThreadId: "provider-thread-1", providerTurnId: "provider-turn-1" },
      {
        type: "assistant.delta",
        providerThreadId: "provider-thread-1",
        providerTurnId: "provider-turn-1",
        text: "hello",
      },
      {
        type: "turn.completed",
        providerThreadId: "provider-thread-1",
        providerTurnId: "provider-turn-1",
        status: "completed",
      },
    ]);
  });

  it("reads the nested app-server v2 turn shape", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));

    peer.emit({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "provider-thread-1", turn: { id: "provider-turn-2", status: "inProgress" } },
    });
    peer.emit({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "provider-thread-1", turn: { id: "provider-turn-2", status: "completed" } },
    });

    expect(events).toEqual([
      { type: "turn.started", providerThreadId: "provider-thread-1", providerTurnId: "provider-turn-2" },
      {
        type: "turn.completed",
        providerThreadId: "provider-thread-1",
        providerTurnId: "provider-turn-2",
        status: "completed",
      },
    ]);
  });

  it("responds to structured approval requests and reports process death", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));

    peer.emit({
      jsonrpc: "2.0",
      id: 18,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "provider-thread-1", turnId: "provider-turn-1", command: "git status" },
    });
    await client.respondToRequest(18, { decision: "accept" });
    peer.die("Codex process lost");

    expect(peer.responses).toEqual([{ requestId: 18, result: { decision: "accept" } }]);
    expect(events).toEqual([
      {
        type: "approval.requested",
        requestId: "18",
        providerThreadId: "provider-thread-1",
        providerTurnId: "provider-turn-1",
        payload: { threadId: "provider-thread-1", turnId: "provider-turn-1", command: "git status" },
      },
      { type: "session.closed", reason: "Codex process lost" },
    ]);
  });

  it("asks before an MCP tool runs and answers the elicitation in its own shape", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    const ask = (id: number) =>
      peer.emit({
        jsonrpc: "2.0",
        id,
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "provider-thread-1",
          turnId: "provider-turn-1",
          serverName: "zli-browser",
          mode: "form",
          _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"] },
          message: 'Allow the zli-browser MCP server to run tool "open"?',
          requestedSchema: { type: "object", properties: {} },
        },
      });

    ask(0);
    ask(1);
    ask(2);
    await client.respondToRequest("0", { decision: "accept" });
    await client.respondToRequest("1", { decision: "acceptForSession" });
    await client.respondToRequest("2", { decision: "decline" });

    expect(events[0]).toMatchObject({
      type: "approval.requested",
      requestId: "0",
      providerThreadId: "provider-thread-1",
      providerTurnId: "provider-turn-1",
      payload: { serverName: "zli-browser", availableDecisions: ["accept", "acceptForSession", "decline"] },
    });
    expect(peer.responses).toEqual([
      { requestId: 0, result: { action: "accept", content: {}, _meta: null } },
      { requestId: 1, result: { action: "accept", content: {}, _meta: { persist: "session" } } },
      { requestId: 2, result: { action: "decline", content: null, _meta: null } },
    ]);
  });

  it("runs the app's trusted MCP tools without asking, and asks for the rest", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({
      peer,
      approveTool: (server, tool) => server === "zli" && tool === "task_done",
    });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    const ask = (id: number, tool: string) =>
      peer.emit({
        jsonrpc: "2.0",
        id,
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "provider-thread-1",
          turnId: "provider-turn-1",
          serverName: "zli",
          mode: "form",
          _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"] },
          message: `Allow the zli MCP server to run tool "${tool}"?`,
          requestedSchema: { type: "object", properties: {} },
        },
      });
    ask(7, "task_done");
    ask(8, "start_agent");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(peer.responses).toEqual([{ requestId: 7, result: { action: "accept", content: {}, _meta: null } }]);
    expect(events.map((event) => event.type === "approval.requested" && event.requestId)).toEqual(["8"]);
  });

  it("says whether the thread may only read when a trusted tool is checked", async () => {
    const peer = new FakePeer();
    const approveTool = vi.fn(() => true);
    const client = await CodexAppServerClient.connect({ peer, approveTool });
    const ask = async (id: number) => {
      peer.emit({
        jsonrpc: "2.0",
        id,
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "provider-thread-1",
          turnId: "provider-turn-1",
          serverName: "zli-browser",
          mode: "form",
          _meta: { codex_approval_kind: "mcp_tool_call" },
          message: 'Allow the zli-browser MCP server to run tool "browser_open"?',
          requestedSchema: { type: "object", properties: {} },
        },
      });
    };
    const turn = (type: string) =>
      client
        .sendTurn({ providerThreadId: "provider-thread-1", text: "go", sandboxPolicy: { type } })
        .catch(() => undefined);
    await turn("readOnly");
    await ask(1);
    await turn("workspaceWrite");
    await ask(2);
    // A turn Codex refuses leaves the thread's sandbox as it was.
    peer.during.set("turn/start", () => {
      throw new Error("busy");
    });
    await turn("readOnly");
    await ask(3);
    // A thread started without a sandbox has the one from the person's own Codex settings.
    const answer = peer.request.bind(peer);
    vi.spyOn(peer, "request").mockImplementation(async (method, params) =>
      method === "thread/start"
        ? { thread: { id: "provider-thread-1" }, sandbox: { type: "readOnly" } }
        : answer(method, params),
    );
    await client.startSession({ cwd: "/work" });
    await ask(4);
    expect(approveTool.mock.calls).toEqual(
      [true, false, false, true].map((readOnly) => ["zli-browser", "browser_open", readOnly]),
    );
  });

  it("holds a sub-agent to the read-only limit of the thread that started it", async () => {
    const peer = new FakePeer();
    const approveTool = vi.fn((_server: string, _tool: string, _readOnly: boolean) => true);
    const client = await CodexAppServerClient.connect({ peer, approveTool });
    const ask = (id: number, threadId: string) => {
      peer.emit({
        jsonrpc: "2.0",
        id,
        method: "mcpServer/elicitation/request",
        params: {
          threadId,
          turnId: "child-turn",
          serverName: "zli-browser",
          mode: "form",
          _meta: { codex_approval_kind: "mcp_tool_call" },
          message: 'Allow the zli-browser MCP server to run tool "browser_open"?',
          requestedSchema: { type: "object", properties: {} },
        },
      });
      return approveTool.mock.calls.at(-1)?.[2];
    };
    const starts = (threadId: string, agentThreadId: string) =>
      peer.emit({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId: "provider-turn-1",
          item: { type: "subAgentActivity", id: `start-${agentThreadId}`, kind: "started", agentThreadId },
        },
      });
    const turn = (providerThreadId: string, type: string) =>
      client.sendTurn({ providerThreadId, text: "go", sandboxPolicy: { type } });
    await turn("may-look", "readOnly");
    await turn("may-edit", "workspaceWrite");
    // Asked before Codex said who started it.
    expect(ask(1, "child")).toBe(true);
    starts("may-look", "child");
    starts("child", "grandchild");
    starts("may-edit", "editor");
    expect(ask(2, "child")).toBe(true);
    expect(ask(3, "grandchild")).toBe(true);
    expect(ask(4, "editor")).toBe(false);
  });

  it("only offers to decline an MCP form it cannot fill", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    peer.emit({
      jsonrpc: "2.0",
      id: 5,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "provider-thread-1",
        turnId: null,
        serverName: "deploy",
        mode: "form",
        _meta: null,
        message: "Which region?",
        requestedSchema: { type: "object", properties: { region: { type: "string" } }, required: ["region"] },
      },
    });
    await client.respondToRequest("5", { decision: "accept" });
    expect(events[0]).toMatchObject({ payload: { availableDecisions: ["decline"] } });
    expect(peer.responses).toEqual([{ requestId: 5, result: { action: "decline", content: null, _meta: null } }]);
  });

  it("hands over the values that accepting an MCP form sends", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    peer.emit({
      jsonrpc: "2.0",
      id: 6,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "provider-thread-1",
        turnId: null,
        serverName: "deploy",
        mode: "form",
        _meta: null,
        message: "Continue?",
        formValues: { wipe: false },
        requestedSchema: { type: "object", properties: { wipe: { type: "boolean", default: true } } },
      },
    });
    await client.respondToRequest("6", { decision: "accept" });
    expect(events[0]).toMatchObject({ payload: { formValues: { wipe: true } } });
    expect(peer.responses).toEqual([
      { requestId: 6, result: { action: "accept", content: { wipe: true }, _meta: null } },
    ]);
  });

  it("adds what a file change would do to the request that only names it", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    const ids = { threadId: "provider-thread-1", turnId: "provider-turn-1" };
    const changes = (diff: string) => [{ path: "/w/a.ts", kind: { type: "add" }, diff }];
    const notify = (method: string, params: Record<string, unknown>) =>
      peer.emit({ jsonrpc: "2.0", method, params: { ...ids, ...params } });
    const ask = (id: number, threadId = ids.threadId) =>
      peer.emit({
        jsonrpc: "2.0",
        id,
        method: "item/fileChange/requestApproval",
        params: { ...ids, threadId, itemId: "fc-1", reason: null, grantRoot: null },
      });
    notify("item/started", { item: { type: "fileChange", id: "fc-1", status: "inProgress", changes: changes("one") } });
    notify("item/fileChange/patchUpdated", { itemId: "fc-1", changes: changes("two") });
    ask(1);
    ask(2, "provider-thread-2");
    notify("turn/completed", { turn: { id: ids.turnId, status: "interrupted" } });
    ask(3);
    expect(events.flatMap((event) => (event.type === "approval.requested" ? [event.payload.fileChanges] : []))).toEqual(
      [changes("two"), undefined, undefined],
    );
  });

  it("grants the permissions Codex asked for, for the turn or the session", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const permissions = { network: { enabled: true }, fileSystem: null };
    for (const id of [7, 8, 9]) {
      peer.emit({
        jsonrpc: "2.0",
        id,
        method: "item/permissions/requestApproval",
        params: { threadId: "provider-thread-1", turnId: "provider-turn-1", itemId: "i", reason: "fetch", permissions },
      });
    }
    await client.respondToRequest("7", { decision: "accept" });
    await client.respondToRequest("8", { decision: "acceptForSession" });
    await client.respondToRequest("9", { decision: "decline" });
    expect(peer.responses).toEqual([
      { requestId: 7, result: { permissions: { network: { enabled: true } }, scope: "turn" } },
      { requestId: 8, result: { permissions: { network: { enabled: true } }, scope: "session" } },
      { requestId: 9, result: { permissions: {}, scope: "turn" } },
    ]);
  });

  it("rejects server requests it cannot answer so the turn does not wait forever", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    peer.emit({ jsonrpc: "2.0", id: 3, method: "item/tool/call", params: { threadId: "provider-thread-1" } });
    await Promise.resolve();
    await Promise.resolve();
    expect(peer.errors).toEqual([
      { requestId: 3, error: { code: -32601, message: "Method not found: item/tool/call" } },
    ]);
    expect(events).toEqual([]);
  });

  it("decodes app-server lines, which carry no jsonrpc field", () => {
    expect(decodeJsonRpc('{"id":1,"result":{"codexHome":"/home/me/.codex"}}')).toEqual({
      id: 1,
      result: { codexHome: "/home/me/.codex" },
    });
    expect(decodeJsonRpc('{"method":"turn/completed","params":{"threadId":"t","turn":{"id":"u"}}}')).toEqual({
      method: "turn/completed",
      params: { threadId: "t", turn: { id: "u" } },
    });
    expect(decodeJsonRpc('{"method":"mcpServer/elicitation/request","id":0,"params":{}}')).toEqual({
      method: "mcpServer/elicitation/request",
      id: 0,
      params: {},
    });
    expect(decodeJsonRpc('{"jsonrpc":"1.0","id":1,"result":{}}')).toBeUndefined();
  });

  it("does not crash on malformed protocol messages", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    peer.emit({ jsonrpc: "2.0", method: "turn/started", params: { threadId: 42 } });
    peer.emit("not-json-rpc");
    expect(events).toEqual([
      { type: "protocol.error", message: "Malformed Codex server message." },
      { type: "protocol.error", message: "Malformed Codex server message." },
    ]);
  });
});

describe("CodexAppServerClient tool items", () => {
  const ids = { threadId: "provider-thread-1", turnId: "provider-turn-1" };

  it("normalizes item/started and item/completed tool items and skips message items", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    const notify = (method: string, item: Record<string, unknown>) =>
      peer.emit({ jsonrpc: "2.0", method, params: { ...ids, item } });

    notify("item/started", {
      type: "commandExecution",
      id: "cmd-1",
      command: "npm test",
      cwd: "/work",
      status: "inProgress",
    });
    notify("item/completed", {
      type: "commandExecution",
      id: "cmd-1",
      command: "npm test",
      cwd: "/work",
      status: "completed",
      aggregatedOutput: "1 failing",
      exitCode: 1,
    });
    notify("item/completed", {
      type: "fileChange",
      id: "fc-1",
      status: "completed",
      changes: [
        { path: "/work/src/a.ts", kind: { type: "update" }, diff: "@@ -1,2 +1,2 @@\n keep\n-old\n+new\n" },
        { path: "/work/src/b.ts", kind: { type: "add" }, diff: "one\ntwo\n" },
      ],
    });
    notify("item/completed", {
      type: "mcpToolCall",
      id: "mcp-1",
      server: "github",
      tool: "search_issues",
      status: "completed",
      arguments: { query: "bug" },
      result: { content: [{ type: "text", text: "3 issues" }] },
    });
    notify("item/started", { type: "webSearch", id: "web-1", query: "vitest docs" });
    notify("item/completed", { type: "agentMessage", id: "msg-1", text: "hi" });
    peer.emit({ jsonrpc: "2.0", method: "item/completed", params: { ...ids, item: "bad" } });

    expect(events.filter((event) => event.type === "tool.updated")).toEqual([
      {
        type: "tool.updated",
        providerThreadId: "provider-thread-1",
        providerTurnId: "provider-turn-1",
        tool: {
          callId: "cmd-1",
          name: "commandExecution",
          input: { command: "npm test", cwd: "/work" },
          status: "running",
        },
      },
      {
        type: "tool.updated",
        providerThreadId: "provider-thread-1",
        providerTurnId: "provider-turn-1",
        tool: {
          callId: "cmd-1",
          name: "commandExecution",
          input: { command: "npm test", cwd: "/work" },
          status: "failed",
          output: "1 failing",
        },
      },
      {
        type: "tool.updated",
        providerThreadId: "provider-thread-1",
        providerTurnId: "provider-turn-1",
        tool: {
          callId: "fc-1",
          name: "fileChange",
          input: { paths: ["/work/src/a.ts", "/work/src/b.ts"] },
          status: "completed",
          lines: { added: 3, removed: 1 },
        },
      },
      {
        type: "tool.updated",
        providerThreadId: "provider-thread-1",
        providerTurnId: "provider-turn-1",
        tool: {
          callId: "mcp-1",
          name: "github.search_issues",
          input: { query: "bug" },
          status: "completed",
          output: "3 issues",
        },
      },
      {
        type: "tool.updated",
        providerThreadId: "provider-thread-1",
        providerTurnId: "provider-turn-1",
        tool: { callId: "web-1", name: "webSearch", input: { query: "vitest docs" }, status: "running" },
      },
    ]);
    expect(events.some((event) => event.type === "protocol.error")).toBe(false);
  });

  it("streams reasoning summaries, keeps one stream per item, and sends unstreamed items whole", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    const send = (method: string, params: Record<string, unknown>) =>
      peer.emit({ jsonrpc: "2.0", method, params: { ...ids, ...params } });

    send("item/started", { item: { type: "reasoning", id: "rs-1", summary: [], content: [] } });
    send("item/reasoning/summaryPartAdded", { itemId: "rs-1", summaryIndex: 0 });
    send("item/reasoning/summaryTextDelta", { itemId: "rs-1", summaryIndex: 0, delta: "Reading files" });
    send("item/reasoning/textDelta", { itemId: "rs-1", contentIndex: 0, delta: "raw" });
    send("item/reasoning/summaryPartAdded", { itemId: "rs-1", summaryIndex: 1 });
    send("item/reasoning/summaryTextDelta", { itemId: "rs-1", summaryIndex: 1, delta: "Then tests" });
    send("item/completed", {
      item: { type: "reasoning", id: "rs-1", summary: ["Reading files", "Then tests"], content: [] },
    });
    send("item/completed", { item: { type: "reasoning", id: "rs-2", summary: ["One", "Two"], content: ["raw"] } });

    const reasoning = events
      .filter((event) => event.type === "reasoning.delta" || event.type === "reasoning.completed")
      .map((event) => [event.type, event.reasoningId, "text" in event ? event.text : undefined]);
    expect(reasoning).toEqual([
      ["reasoning.delta", "rs-1", ""],
      ["reasoning.delta", "rs-1", ""],
      ["reasoning.delta", "rs-1", "Reading files"],
      ["reasoning.delta", "rs-1", ""],
      ["reasoning.delta", "rs-1", "\n\n"],
      ["reasoning.delta", "rs-1", "Then tests"],
      ["reasoning.completed", "rs-1", undefined],
      ["reasoning.completed", "rs-2", "One\n\nTwo"],
    ]);
    expect(events.some((event) => event.type === "protocol.notification" || event.type === "protocol.error")).toBe(
      false,
    );
  });

  it("reports the pages a webSearch item opened or returned", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    peer.emit({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        ...ids,
        item: {
          type: "webSearch",
          id: "web-2",
          query: "zod",
          action: { type: "openPage", url: "https://zod.dev" },
          results: [{ url: "https://github.com/colinhacks/zod", title: "zod" }, { title: "no url" }],
        },
      },
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: "tool.updated",
        tool: {
          callId: "web-2",
          name: "webSearch",
          input: { query: "zod", url: "https://zod.dev" },
          status: "completed",
          sources: [{ url: "https://zod.dev" }, { url: "https://github.com/colinhacks/zod", title: "zod" }],
        },
      }),
    ]);
  });

  it("sends per-thread config overrides with thread/start", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    await client.startSession({
      cwd: "/work",
      config: { "mcp_servers.zli-browser.env": { ZLI_WORKTREE_ID: "wt-1" } },
    });
    expect(peer.requests[1]).toEqual({
      method: "thread/start",
      params: { cwd: "/work", config: { "mcp_servers.zli-browser.env": { ZLI_WORKTREE_ID: "wt-1" } } },
    });
  });

  it("starts supervised threads with the requested policy and sends images as localImage input", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    await client.startSession({
      cwd: "/work",
      model: "gpt-5.2",
      approvalPolicy: "on-request",
      sandboxPolicy: "workspace-write",
    });
    await client.sendTurn({ providerThreadId: "provider-thread-1", text: "Look", imagePaths: ["/tmp/shot.png"] });
    expect(peer.requests.slice(1)).toEqual([
      {
        method: "thread/start",
        params: { cwd: "/work", model: "gpt-5.2", approvalPolicy: "on-request", sandbox: "workspace-write" },
      },
      {
        method: "turn/start",
        params: {
          threadId: "provider-thread-1",
          input: [
            { type: "text", text: "Look" },
            { type: "localImage", path: "/tmp/shot.png" },
          ],
        },
      },
    ]);
  });
});

describe("CodexAppServerClient token usage", () => {
  it("turns the running thread total into usage for each turn", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    const report = (turnId: string, total: Record<string, number>, last: Record<string, number>) =>
      peer.emit({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: { threadId: "t1", turnId, tokenUsage: { total, last, modelContextWindow: 272_000 } },
      });

    report(
      "turn-1",
      { totalTokens: 1_200, inputTokens: 1_000, cachedInputTokens: 400, outputTokens: 200 },
      { totalTokens: 1_200, inputTokens: 1_000, cachedInputTokens: 400, outputTokens: 200 },
    );
    report(
      "turn-1",
      { totalTokens: 3_000, inputTokens: 2_500, cachedInputTokens: 1_400, outputTokens: 500 },
      { totalTokens: 1_800, inputTokens: 1_500, cachedInputTokens: 1_000, outputTokens: 300 },
    );
    report(
      "turn-2",
      { totalTokens: 5_000, inputTokens: 4_200, cachedInputTokens: 2_400, outputTokens: 800 },
      { totalTokens: 2_000, inputTokens: 1_700, cachedInputTokens: 1_000, outputTokens: 300 },
    );

    const turn = (providerTurnId: string, usage: Record<string, number>) => ({
      type: "usage.updated",
      providerThreadId: "t1",
      providerTurnId,
      usage: { ...usage, contextWindow: 272_000 },
    });
    expect(events).toEqual([
      turn("turn-1", { inputTokens: 1_000, cachedInputTokens: 400, outputTokens: 200, contextTokens: 1_200 }),
      turn("turn-1", { inputTokens: 2_500, cachedInputTokens: 1_400, outputTokens: 500, contextTokens: 1_800 }),
      turn("turn-2", { inputTokens: 1_700, cachedInputTokens: 1_000, outputTokens: 300, contextTokens: 2_000 }),
    ]);
  });
});

describe("CodexAppServerClient resume", () => {
  const usage = (threadId: string, turnId: string, total: Record<string, number>) => ({
    jsonrpc: "2.0",
    method: "thread/tokenUsage/updated",
    params: { threadId, turnId, tokenUsage: { total, last: total } },
  });

  it("forks a thread into a new one with thread/fork and the same per-thread settings", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    await expect(
      client.forkSession({ providerThreadId: "main-thread", cwd: "/work", sandboxPolicy: "read-only" }),
    ).resolves.toEqual({ providerThreadId: "forked-thread" });
    expect(peer.requests.slice(1)).toEqual([
      { method: "thread/fork", params: { threadId: "main-thread", cwd: "/work", sandbox: "read-only" } },
    ]);
  });

  it("continues a thread with thread/resume and the same per-thread settings as thread/start", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    await expect(
      client.resumeSession({
        providerThreadId: "earlier-thread",
        cwd: "/work",
        model: "gpt-5.2",
        approvalPolicy: "on-request",
        sandboxPolicy: "read-only",
        config: { "mcp_servers.zli-browser.env": { ZLI_WORKTREE_ID: "wt-1" } },
      }),
    ).resolves.toEqual({ providerThreadId: "earlier-thread" });
    expect(peer.requests.slice(1)).toEqual([
      {
        method: "thread/resume",
        params: {
          threadId: "earlier-thread",
          cwd: "/work",
          model: "gpt-5.2",
          approvalPolicy: "on-request",
          sandbox: "read-only",
          config: { "mcp_servers.zli-browser.env": { ZLI_WORKTREE_ID: "wt-1" } },
        },
      },
    ]);
  });

  it("does not replay restored history, and counts the next turn from the restored total", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const events: CodexProviderEvent[] = [];
    client.subscribe((event) => events.push(event));
    peer.during.set("thread/resume", () =>
      peer.emit(usage("earlier-thread", "old-turn", { inputTokens: 9_000, outputTokens: 1_000 })),
    );

    await client.resumeSession({ providerThreadId: "earlier-thread", cwd: "/work" });
    peer.emit(usage("earlier-thread", "old-turn", { inputTokens: 9_000, outputTokens: 1_000 }));
    peer.emit({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "earlier-thread", turn: { id: "old-turn", status: "completed" } },
    });
    expect(events).toEqual([]);

    peer.emit({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "earlier-thread", turnId: "new-turn" } });
    peer.emit(usage("earlier-thread", "new-turn", { inputTokens: 9_500, outputTokens: 1_200 }));
    expect(events).toEqual([
      { type: "turn.started", providerThreadId: "earlier-thread", providerTurnId: "new-turn" },
      {
        type: "usage.updated",
        providerThreadId: "earlier-thread",
        providerTurnId: "new-turn",
        usage: { inputTokens: 500, outputTokens: 200, contextTokens: 10_700 },
      },
    ]);
  });

  it("does not report the sub-agents of restored history as started", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    const seen: string[] = [];
    client.subscribe((event) => event.type === "subagent.seen" && seen.push(event.subAgent.agentThreadId));
    const start = (agentThreadId: string) =>
      peer.emit({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId: "earlier-thread",
          turnId: "turn",
          item: { type: "subAgentActivity", id: "c", kind: "started", agentThreadId, agentPath: "/root/x" },
        },
      });
    peer.during.set("thread/resume", () => start("old-child"));
    await client.resumeSession({ providerThreadId: "earlier-thread", cwd: "/work" });
    peer.emit({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "earlier-thread", turnId: "turn" } });
    start("new-child");
    expect(seen).toEqual(["new-child"]);
  });

  it("surfaces a failed resume instead of starting a new thread", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    peer.during.set("thread/resume", () => {
      throw new Error("no rollout found for thread id earlier-thread");
    });
    await expect(client.resumeSession({ providerThreadId: "earlier-thread", cwd: "/work" })).rejects.toThrow(
      "Codex request failed: thread/resume.",
    );
    expect(peer.requests.map((request) => request.method)).toEqual(["initialize", "thread/resume"]);
  });
});

describe("CodexAppServerClient plan limits", () => {
  it("reads the plan's rate limits with no params", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    await client.readRateLimits();
    expect(peer.requests.at(-1)).toEqual({ method: "account/rateLimits/read", params: undefined });
  });

  it("spends a free reset under the caller's key", async () => {
    const peer = new FakePeer();
    const client = await CodexAppServerClient.connect({ peer });
    await client.consumeRateLimitReset("key-1");
    expect(peer.requests.at(-1)).toEqual({
      method: "account/rateLimitResetCredit/consume",
      params: { idempotencyKey: "key-1" },
    });
  });
});

describe("Codex start failures", () => {
  it("says why initialize failed instead of a bare failure", async () => {
    const peer = new FakePeer();
    peer.request = async () => {
      throw new Error("Codex process exited (1). Error: Cannot find module 'codex.js'");
    };
    await expect(CodexAppServerClient.connect({ peer })).rejects.toThrow(
      "Codex app-server initialization failed. Codex process exited (1). Error: Cannot find module 'codex.js'",
    );
  });

  it("keeps the last few lines of stderr on one line", () => {
    expect(lastLines("noise\n\nline one\r\nline two\nline three\n")).toBe("line one line two line three");
    expect(lastLines("")).toBe("");
  });
});
