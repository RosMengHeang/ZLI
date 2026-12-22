import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cursor, FileCredentialStore, type Run } from "@cursor/sdk";
import { afterEach, expect, it, vi } from "vitest";
import { GrokBuildClient, grokBuildAccount, grokBuildCatalog, grokBuildSignIn, grokBuildSignOut } from "./grokBuild.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("isolates browser accounts, prefers an explicit key and rejects expired logins", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zli-sdk-"));
  try {
    expect(await grokBuildAccount(dir)).toBeUndefined();
    const show = vi.fn();
    const login = vi.spyOn(Cursor.auth, "login").mockImplementation(async (options) => {
      options?.onLoginUrl?.("https://example.invalid/login");
      const result = { apiKey: "test-browser", apiKeyExpiresAtMs: Date.now() + 60000 };
      await options?.store?.save({
        ...result,
        version: 1,
        backendUrl: "https://example.invalid",
        createdAtMs: Date.now(),
      });
      return result;
    });
    await grokBuildSignIn(dir, new AbortController().signal, show);
    expect(show).toHaveBeenCalledWith("https://example.invalid/login");
    expect(login).toHaveBeenCalledWith(expect.objectContaining({ openBrowser: false }));
    expect(await grokBuildAccount(join(dir, "other"))).toBeUndefined();
    const list = vi.spyOn(Cursor.models, "list").mockResolvedValue([{ id: "auto", displayName: "Auto" }]);
    expect(await grokBuildCatalog(dir)).toEqual({
      login: { status: "signed-in", method: "subscription" },
      models: [{ id: "auto", label: "Auto", isDefault: true }],
    });
    expect(list).toHaveBeenCalledWith({ apiKey: "test-browser" });
    await grokBuildCatalog(dir, "test-override");
    expect(list).toHaveBeenLastCalledWith({ apiKey: "test-override" });
    await grokBuildSignOut(dir);
    expect(await grokBuildAccount(dir)).toBeUndefined();
    await new FileCredentialStore(join(dir, "grok-build.json")).save({
      version: 1,
      backendUrl: "https://example.invalid",
      apiKey: "expired",
      createdAtMs: 1,
      apiKeyExpiresAtMs: 2,
    });
    expect(await grokBuildAccount(dir)).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("streams text and tools and resumes the same agent under tighter permissions", async () => {
  vi.spyOn(Cursor.models, "list").mockResolvedValue([{ id: "auto", displayName: "Auto" }]);
  const run = {
    async *stream() {
      yield { type: "tool_call", name: "read", status: "completed", call_id: "one" };
      yield { type: "assistant", message: { content: [{ type: "text", text: "Hello" }] } };
    },
    wait: async () => ({ status: "finished", result: "Hello" }),
  } as unknown as Run;
  const send = vi.fn(async () => run);
  const close = vi.fn();
  const open = vi.fn(async () => ({ agentId: "session", send, close }));
  const client = new GrokBuildClient(
    { dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {}, permissionMode: "full-access" },
    open,
  );
  const events = vi.fn();
  client.subscribe(events);
  await client.sendTurn({ text: "Read", model: "auto" });
  await vi.waitFor(() => expect(client.transcript()).toHaveLength(1));
  expect(events).toHaveBeenCalledWith({ type: "session.identified", sessionId: "grok-build:session" });
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: "tool.updated" }));
  expect(client.transcript()[0]?.text).toBe("Hello");
  expect(send).toHaveBeenCalledWith("Read", { model: { id: "auto" } });
  await client.sendTurn({ text: "Again", permissionMode: "read-only" });
  await vi.waitFor(() => expect(client.transcript()).toHaveLength(2));
  expect(open).toHaveBeenLastCalledWith(
    expect.objectContaining({ tools: ["read", "grep", "glob", "ls", "readLints"] }),
    "session",
  );
  await client.close();
  expect(close).toHaveBeenCalledTimes(2);
});

it("ends a running sub-agent with a stopped turn", async () => {
  let stop = () => {};
  const stopped = new Promise<void>((done) => {
    stop = done;
  });
  const run = {
    async *stream() {
      yield { type: "tool_call", name: "task", status: "running", call_id: "one" };
      await stopped;
    },
    wait: async () => ({ status: "cancelled" }),
    cancel: async () => stop(),
  } as unknown as Run;
  const open = vi.fn(async () => ({ agentId: "session", send: vi.fn(async () => run), close: vi.fn() }));
  const client = new GrokBuildClient(
    { dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {}, permissionMode: "full-access" },
    open,
  );
  const events = vi.fn();
  client.subscribe(events);
  await client.sendTurn({ text: "Delegate", model: "auto" });
  await vi.waitFor(() => expect(events).toHaveBeenLastCalledWith(expect.objectContaining({ type: "tool.updated" })));
  await client.interruptTurn();
  await vi.waitFor(() => expect(client.transcript()[0]?.status).toBe("interrupted"));
  expect(events.mock.calls.slice(-2)).toMatchObject([
    [{ type: "tool.updated", tool: { callId: "one", status: "failed" } }],
    [{ type: "turn.completed", status: "interrupted" }],
  ]);
});

it("does not start a run after interruption during session creation", async () => {
  const send = vi.fn();
  const close = vi.fn();
  const agent = { agentId: "session", send, close };
  let resolve!: (value: typeof agent) => void;
  const pending = new Promise<typeof agent>((done) => {
    resolve = done;
  });
  const open = vi.fn(() => pending);
  const client = new GrokBuildClient({ dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {} }, open);
  await client.sendTurn({ text: "Read", model: "auto" });
  await vi.waitFor(() => expect(open).toHaveBeenCalled());
  await expect(client.sendTurn({ text: "Overlap" })).rejects.toThrow("busy");
  await client.interruptTurn();
  resolve(agent);
  await vi.waitFor(() => expect(client.transcript()[0]?.status).toBe("interrupted"));
  expect(send).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("runs a chat that names no model on Auto and keeps it after a new permission mode", async () => {
  const list = vi.spyOn(Cursor.models, "list").mockResolvedValue([
    { id: "gpt-5", displayName: "GPT-5" },
    { id: "auto", displayName: "Auto" },
  ]);
  const run = { async *stream() {}, wait: async () => ({ status: "finished", result: "Done" }) } as unknown as Run;
  const send = vi.fn(async () => run);
  const open = vi.fn(async () => ({ agentId: "session", send, close: vi.fn() }));
  const client = new GrokBuildClient({ dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {} }, open);
  await client.sendTurn({ text: "Hi" });
  await vi.waitFor(() => expect(client.transcript()).toHaveLength(1));
  expect(client.transcript()[0]?.status).toBe("completed");
  expect(list).toHaveBeenCalledWith({ apiKey: "fixture" });
  expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ model: { id: "auto" } }), undefined);
  await client.sendTurn({ text: "Again", permissionMode: "read-only" });
  await vi.waitFor(() => expect(client.transcript()).toHaveLength(2));
  expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ model: { id: "auto" } }), "session");
  expect(list).toHaveBeenCalledOnce();
  await client.close();
});

it("falls back to Auto when the model list fails, and goes back to Auto when the person picks Default", async () => {
  vi.spyOn(Cursor.models, "list").mockRejectedValue(new Error("offline"));
  const run = { async *stream() {}, wait: async () => ({ status: "finished", result: "Done" }) } as unknown as Run;
  const send = vi.fn(async () => run);
  const open = vi.fn(async () => ({ agentId: "session", send, close: vi.fn() }));
  const client = new GrokBuildClient({ dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {} }, open);
  await client.sendTurn({ text: "Hi" });
  await vi.waitFor(() => expect(client.transcript()).toHaveLength(1));
  expect(client.transcript()[0]?.status).toBe("completed");
  expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ model: { id: "auto" } }), undefined);
  await client.sendTurn({ text: "Named", model: "gpt-5" });
  await vi.waitFor(() => expect(client.transcript()).toHaveLength(2));
  expect(send).toHaveBeenLastCalledWith("Named", { model: { id: "gpt-5" } });
  await client.sendTurn({ text: "Default" });
  await vi.waitFor(() => expect(client.transcript()).toHaveLength(3));
  expect(send).toHaveBeenLastCalledWith("Default", { model: { id: "auto" } });
  await client.close();
});
