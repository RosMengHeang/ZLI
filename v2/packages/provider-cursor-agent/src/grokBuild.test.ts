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
      models: [{ id: "auto", label: "Auto" }],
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
  await client.sendTurn({ text: "Read" });
  await vi.waitFor(() => expect(open).toHaveBeenCalled());
  await expect(client.sendTurn({ text: "Overlap" })).rejects.toThrow("busy");
  await client.interruptTurn();
  resolve(agent);
  await vi.waitFor(() => expect(client.transcript()[0]?.status).toBe("interrupted"));
  expect(send).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
