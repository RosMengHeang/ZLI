import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  type AgentOptions,
  Cursor,
  createFileSystemTools,
  FileCredentialStore,
  type Run,
  type SendOptions,
} from "@cursor/sdk";
import { afterEach, expect, it, vi } from "vitest";
import {
  GrokBuildClient,
  grokBuildAccount,
  grokBuildCatalog,
  grokBuildSignIn,
  grokBuildSignOut,
  packagedHelper,
} from "./grokBuild.js";
import type { CursorPermissionMode } from "./protocol.js";
import type { ProjectFiles } from "./readOnlyTree.js";

function projectFiles(contents: Record<string, string>, hidden: string[] = []): ProjectFiles {
  return {
    cursorFiles: async () => Object.keys(contents).filter((path) => !hidden.includes(path)),
    read: async (_root, path) => ({ content: contents[path], binary: false }),
    readData: async () => ({ dataBase64: "" }),
    cursorVisible: async (_root, paths) =>
      paths.map((path) => (path in contents && !hidden.includes(path) ? path : undefined)),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(process, "resourcesPath");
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
    { dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {}, permissionMode: "full-access", files: projectFiles({}) },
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
  expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ tools: ["read", "grep", "glob", "ls"] }), "session");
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
  const client = new GrokBuildClient(
    { dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {}, permissionMode: "full-access" },
    open,
  );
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
  const client = new GrokBuildClient(
    { dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {}, permissionMode: "full-access" },
    open,
  );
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
  const client = new GrokBuildClient(
    { dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {}, permissionMode: "full-access" },
    open,
  );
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

it("points the SDK at the packaged ripgrep, and never replaces one the person set", async () => {
  const resources = await mkdtemp(join(tmpdir(), "zli-ripgrep-"));
  try {
    const binary =
      process.platform === "win32" ? "sdk-win32-x64/bin/rg.exe" : `sdk-${process.platform}-${process.arch}/bin/rg`;
    const put = async (path: string) => {
      const file = join(resources, "app.asar.unpacked/node_modules/@cursor", path);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "");
      return file;
    };
    const windows = await put("sdk-win32-x64/bin/rg.exe");
    expect(packagedHelper(resources, "rg", { platform: "win32", arch: "arm64" })).toBe(windows);
    expect(packagedHelper(resources, "rg", { platform: "linux", arch: "riscv64" })).toBeUndefined();

    const own = await put(binary);
    vi.spyOn(Agent, "create").mockRejectedValue(new Error("offline"));
    const start = async () => {
      const client = new GrokBuildClient({
        dir: ".",
        cwd: ".",
        apiKey: "fixture",
        mcpServers: {},
        permissionMode: "full-access",
      });
      await client.sendTurn({ text: "Hi", model: "auto" });
      await vi.waitFor(() => expect(client.transcript()).toHaveLength(1));
    };
    await writeFile(join(resources, "app.asar"), "");
    Object.defineProperty(process, "resourcesPath", { value: resources, configurable: true });
    vi.stubEnv("CURSOR_RIPGREP_PATH", "/opt/my/rg");
    await start();
    expect(process.env.CURSOR_RIPGREP_PATH).toBe("/opt/my/rg");
    vi.stubEnv("CURSOR_RIPGREP_PATH", undefined);
    await start();
    expect(process.env.CURSOR_RIPGREP_PATH).toBe(own);
  } finally {
    await rm(resources, { recursive: true, force: true });
  }
});

// Windows has no sandbox, so its chats never ask for one.
it.skipIf(process.platform === "win32")("sandboxes with the packaged helper, and fails without it", async () => {
  const resources = await mkdtemp(join(tmpdir(), "zli-sandbox-"));
  try {
    await writeFile(join(resources, "app.asar"), "");
    Object.defineProperty(process, "resourcesPath", { value: resources, configurable: true });
    vi.stubEnv("CURSOR_SDK_SANDBOX_BINARY", undefined);
    const open = vi.fn<(options: AgentOptions) => Promise<never>>().mockRejectedValue(new Error("offline"));
    const start = async (permissionMode: CursorPermissionMode) => {
      const failed = vi.fn();
      const client = new GrokBuildClient(
        { dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {}, permissionMode },
        open,
      );
      client.subscribe((event) => event.type === "turn.failed" && failed(event.message));
      await client.sendTurn({ text: "Hi", model: "auto" });
      await vi.waitFor(() => expect(failed).toHaveBeenCalled());
      return failed.mock.calls[0]?.[0];
    };

    expect(await start("read-only")).toContain("sandbox is missing");
    expect(open).not.toHaveBeenCalled();

    const helper = join(
      resources,
      `app.asar.unpacked/node_modules/@cursor/sdk-${process.platform}-${process.arch}/bin/cursorsandbox`,
    );
    await mkdir(join(helper, ".."), { recursive: true });
    await writeFile(helper, "");
    for (const mode of ["read-only", "full-access"] as const) {
      await start(mode);
      expect(open.mock.lastCall?.[0].local?.sandboxOptions).toEqual({
        enabled: mode !== "full-access",
        binaryPath: helper,
      });
    }
  } finally {
    await rm(resources, { recursive: true, force: true });
  }
});

it("gives every read-only message a project it can read and search but not change", async () => {
  const run = { async *stream() {}, wait: async () => ({ status: "finished", result: "Done" }) } as unknown as Run;
  const send = vi.fn(async (_prompt: string, _options: SendOptions) => run);
  const open = vi.fn(async () => ({ agentId: "session", send, close: vi.fn() }));
  const root = "/work/app";
  const options = { dir: ".", cwd: root, apiKey: "fixture", mcpServers: {}, permissionMode: "read-only" as const };
  const files = projectFiles({ "src/a.ts": "needle", "secret.env": "needle" }, ["secret.env"]);
  const client = new GrokBuildClient({ ...options, files }, open);
  await client.sendTurn({ text: "Plan", model: "auto" });
  await vi.waitFor(() => expect(client.transcript()).toHaveLength(1));

  const local = send.mock.lastCall?.[1].local;
  if (typeof local?.fs !== "function") throw new Error("The read-only message carried no project tree.");
  const tree = await local.fs({ agentId: "session", sessionId: "session" });
  const tools = createFileSystemTools(tree, { workspace: root });
  expect(local.reportedWorkspacePath).toBe(root);
  const changes = [
    tools.Write.execute({ path: "src/new.ts", contents: "x" }),
    tools.StrReplace.execute({ path: "src/a.ts", old_string: "needle", new_string: "x" }),
    tools.Delete.execute({ path: "src/a.ts" }),
  ];
  for (const change of await Promise.all(changes)) expect(change.result?.status).toBe("error");
  expect((await tools.Read.execute({ path: "src/a.ts" })).result?.status).toBe("success");
  expect((await tools.Read.execute({ path: "secret.env" })).result?.status).toBe("error");
  const found: string[] = [];
  for await (const match of tree.grep({ pattern: "needle" })) found.push(match.path);
  expect(found).toEqual(["/work/app/src/a.ts"]);

  // The approved plan goes on in the same chat, on the real folder.
  await client.sendTurn({ text: "Build it", model: "auto", permissionMode: "full-access" });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.lastCall?.[1].local).toBeUndefined();

  const unguarded = new GrokBuildClient(options, open);
  await unguarded.sendTurn({ text: "Plan", model: "auto" });
  await vi.waitFor(() => expect(unguarded.transcript()[0]?.status).toBe("error"));
  expect(send).toHaveBeenCalledTimes(2);
});

it("refuses a supervised message until the person picks another level", async () => {
  const run = { async *stream() {}, wait: async () => ({ status: "finished", result: "Done" }) } as unknown as Run;
  const open = vi.fn(async () => ({ agentId: "session", send: vi.fn(async () => run), close: vi.fn() }));
  const events = vi.fn();
  const client = new GrokBuildClient(
    { dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {}, permissionMode: "supervised" },
    open,
  );
  client.subscribe(events);
  await client.sendTurn({ text: "Hi", model: "auto" });
  await vi.waitFor(() => expect(client.transcript()).toHaveLength(1));
  expect(events).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "turn.failed",
      message: "Grok Build can't ask before it runs commands. Choose Read only or Full access.",
    }),
  );
  expect(open).not.toHaveBeenCalled();

  await client.sendTurn({ text: "Hi", model: "auto", permissionMode: "full-access" });
  await vi.waitFor(() => expect(client.transcript()[1]?.status).toBe("completed"));
});

it("limits a read-only message's network, but not what ZLI does when one of its events arrives", async () => {
  const fetched = vi.fn(async (_url: unknown) => new Response("ok"));
  vi.stubGlobal("fetch", fetched);
  const refused = vi.fn();
  const run = {
    async *stream() {
      // The SDK's fetch tool, answering what Cursor's server asked for.
      await fetch("http://127.0.0.1:9/private").catch(refused);
      yield { type: "status" };
    },
    wait: async () => ({ status: "finished", result: "Done" }),
  } as unknown as Run;
  const open = vi.fn(async () => ({ agentId: "session", send: vi.fn(async () => run), close: vi.fn() }));
  const client = new GrokBuildClient(
    { dir: ".", cwd: ".", apiKey: "fixture", mcpServers: {}, permissionMode: "read-only", files: projectFiles({}) },
    open,
  );
  client.subscribe((event) => {
    if (event.type === "turn.completed") void Promise.resolve().then(() => fetch("http://127.0.0.1:9/mcp"));
  });
  await client.sendTurn({ text: "Plan", model: "auto" });
  await vi.waitFor(() => expect(fetched).toHaveBeenCalled());
  expect(refused).toHaveBeenCalledOnce();
  expect(fetched.mock.calls.map(([url]) => url)).toEqual(["http://127.0.0.1:9/mcp"]);
});
