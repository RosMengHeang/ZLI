import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { contextCarry, ThreadId } from "@zli-v2/contracts";
import { AcpClient } from "@zli-v2/provider-acp";
import { ClaudeCodeClient } from "@zli-v2/provider-claude-code";
import { CodexAppServerClient } from "@zli-v2/provider-codex";
import { CursorAgentClient } from "@zli-v2/provider-cursor-agent";
import { DroidClient } from "@zli-v2/provider-droid";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { McpServerSpec } from "../browser-tool/browserTool.js";
import { projectMcpFileContents } from "../browser-tool/mcpSettingsFiles.js";
import type { CliProbe } from "./discoverCliProviders.js";
import {
  ACP_PROVIDERS,
  createProviderRegistry,
  resolveAcpCommand,
  resolveClaudeCommand,
  resolveCodexCommand,
  resolveCursorCommand,
  resolveDroidCommand,
} from "./registerProviders.js";

describe("createProviderRegistry", () => {
  it("registers Codex, Claude Code, Cursor, Droid, and the ACP agents", () => {
    const registry = createProviderRegistry({});
    expect(registry.list().map((adapter) => adapter.provider)).toEqual([
      "codex",
      "claude-code",
      "cursor-agent",
      "droid",
      "opencode",
      "gemini",
      "copilot",
      "kimi",
      "qwen",
      "goose",
      "grok",
      "devin",
      "antigravity",
      "vibe",
    ]);
    const acp = {
      exactResume: false,
      structuredApproval: true,
      structuredUserInput: false,
      conversationRollback: false,
      modelSwitch: "in-session",
      permissionSwitch: "in-session",
    };
    // Native compaction where Orca drives the agent's own command; Gemini keeps ZLI's summary way.
    expect(registry.get("gemini")?.capabilities).toEqual(acp);
    for (const provider of ["opencode", "goose", "grok", "devin"] as const) {
      expect(registry.get(provider)?.capabilities).toEqual({ ...acp, compaction: "native" });
    }
    for (const provider of ["copilot", "kimi", "qwen", "antigravity", "vibe"] as const) {
      expect(registry.get(provider)?.capabilities).toEqual({
        ...acp,
        compaction: "native",
        compactionInstructions: true,
      });
    }
    expect(ACP_PROVIDERS.find((config) => config.provider === "qwen")?.compaction?.command).toBe("/compress");
    expect(registry.get("codex")?.capabilities).toMatchObject({
      exactResume: true,
      structuredApproval: true,
      conversationRollback: true,
      compaction: "native",
      steering: "native",
    });
    expect(registry.get("claude-code")?.capabilities).toEqual({
      exactResume: false,
      structuredApproval: true,
      structuredUserInput: true,
      conversationRollback: false,
      modelSwitch: "in-session",
      permissionSwitch: "in-session",
      compaction: "native",
      compactionInstructions: true,
      steering: "native",
    });
    expect(registry.get("droid")?.capabilities).toEqual({
      exactResume: false,
      structuredApproval: true,
      structuredUserInput: true,
      conversationRollback: false,
      modelSwitch: "in-session",
      permissionSwitch: "in-session",
      compaction: "native",
      compactionInstructions: true,
    });
    expect(registry.get("cursor-agent")?.capabilities).toEqual({
      exactResume: false,
      structuredApproval: false,
      structuredUserInput: false,
      conversationRollback: false,
      modelSwitch: "in-session",
      permissionSwitch: "in-session",
    });
  });

  it("gives every registered agent a way to compact, and says whether focus text reaches it", () => {
    const registry = createProviderRegistry({});
    const carry = Object.fromEntries(
      registry.list().map((adapter) => [adapter.provider, contextCarry(adapter.capabilities)]),
    );
    const native = { compaction: "native", compactionFocus: true };
    const nativeNoFocus = { compaction: "native", compactionFocus: false };
    const summary = { compaction: "summary", compactionFocus: true };
    expect(carry).toEqual({
      codex: nativeNoFocus,
      "claude-code": native,
      "cursor-agent": summary,
      droid: native,
      opencode: nativeNoFocus,
      gemini: summary,
      copilot: native,
      kimi: native,
      qwen: native,
      goose: nativeNoFocus,
      grok: nativeNoFocus,
      devin: nativeNoFocus,
      antigravity: native,
      vibe: native,
    });
  });

  it("keeps the integration harness on the mock provider", () => {
    const registry = createProviderRegistry({ ZLI_TEST_PROVIDER: "mock" });
    expect(registry.list().map((adapter) => adapter.provider)).toEqual(["codex"]);
  });
});

describe("Cursor and Droid chats", () => {
  const path = process.env.PATH;
  const temps: string[] = [];
  afterEach(async () => {
    process.env.PATH = path;
    vi.restoreAllMocks();
    for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const spec: McpServerSpec = { name: "docs", command: "docs-mcp", args: [], env: {} };
  const client = {
    sendTurn: vi.fn(),
    interruptTurn: vi.fn(),
    transcript: () => [],
    subscribe: () => () => {},
    close: vi.fn(),
  };

  /** Stand-in CLIs on PATH, so discovery finds them; the clients themselves are replaced. */
  async function fakeClis(names = ["cursor-agent", "droid"]): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "zli-fake-cli-"));
    temps.push(dir);
    for (const name of names) {
      const file = join(dir, process.platform === "win32" ? `${name}.exe` : name);
      await writeFile(file, "#!/bin/sh\nexit 0\n");
      await chmod(file, 0o755);
    }
    process.env.PATH = dir;
    return dir;
  }

  it("binds shared project files to each launching Droid, Claude and Cursor process without writing the proof", async () => {
    const cwd = await fakeClis(["droid", "claude", "cursor-agent"]);
    const writes: string[] = [];
    const registry = createProviderRegistry(
      {},
      {
        browserTool: {
          command: "/zli",
          script: "/browser.js",
          agentScript: "/agent.js",
          controlFile: "/control",
          shimDir: "/bin",
          mcpConfigDir: cwd,
          toolHost: { endpoint: async () => ({ url: "http://127.0.0.1:1234", token: "test-token" }) },
          callerProof: (wt, id) => `proof-${wt}-${id}`,
        },
        mcpServers: async (context) => [
          {
            transport: "http",
            name: "composio",
            url: "http://127.0.0.1:4000/composio",
            headers: { Authorization: context.appsDirect ? "Bearer relay-token" : "not asked for" },
          },
        ],
        writeWorktreeFile: async (_path, _rel, contents) => {
          writes.push(contents ?? "");
          return true;
        },
        writeMcpConfig: async (_dir, _kind, _wt, specs) => {
          writes.push(JSON.stringify(specs));
          return join(cwd, "test.json");
        },
      },
    );
    const droid = vi.spyOn(DroidClient, "start").mockResolvedValue(client as never);
    const claude = vi.spyOn(ClaudeCodeClient, "start").mockResolvedValue(client as never);
    const cursor = vi.spyOn(CursorAgentClient, "start").mockResolvedValue(client as never);
    const apps = ["ZLI_MCP_HEADER_2", "ZLI_MCP_HEADER_0", "ZLI_MCP_HEADER_2"];
    for (const suffix of ["1", "2"]) {
      const threadId = ThreadId.parse(`33333333-3333-4333-8333-33333333333${suffix}`);
      for (const provider of ["droid", "claude-code", "cursor-agent"] as const)
        await registry.get(provider)?.startSession({ threadId, cwd, worktreeId: "wt" });
      expect(droid.mock.lastCall?.[0]?.env?.ZLI_MCP_HEADER_1).toBe(`proof-wt-${threadId}`);
      expect(claude.mock.lastCall?.[0]?.env?.ZLI_AGENT_PROOF).toBe(`proof-wt-${threadId}`);
      expect(cursor.mock.lastCall?.[0]?.env?.ZLI_MCP_HEADER_1).toBe(`proof-wt-${threadId}`);
      for (const [index, start] of [droid, claude, cursor].entries())
        expect(start.mock.lastCall?.[0]?.env?.[apps[index] ?? ""]).toBe("Bearer relay-token");
    }
    expect(writes).toHaveLength(6);
    expect(writes.slice(0, 3)).toEqual(writes.slice(3));
    expect(writes.join("")).not.toContain("proof-wt-");
    expect(writes.join("")).not.toContain("relay-token");
    for (const [index, name] of apps.entries()) expect(writes[index]).toContain(name);
    expect(writes[0]).toContain("X-Zli-Caller");
    expect(writes[1]).toContain("ZLI_AGENT_PROOF");
  });

  it("starts a judging chat without ZLI's servers, the person's, or a way to reach either", async () => {
    const cwd = await fakeClis(["claude", "codex"]);
    const asked = vi.fn(async () => [spec]);
    const writeMcpConfig = vi.fn(async () => join(cwd, "test.json"));
    const registry = createProviderRegistry(
      { CODEX_HOME: cwd },
      {
        browserTool: {
          command: "/zli",
          script: "/browser.js",
          agentScript: "/agent.js",
          controlFile: "/control",
          shimDir: "/bin",
          mcpConfigDir: cwd,
          callerProof: () => "proof",
        },
        mcpServers: asked,
        writeMcpConfig,
        instructionsDir: cwd,
      },
    );
    await writeFile(join(cwd, "config.toml"), '[mcp_servers.linear]\nurl = "https://example.com"\n');
    const claude = vi.spyOn(ClaudeCodeClient, "start").mockResolvedValue(client as never);
    const startSession = vi.fn(async (_input: { config?: unknown }) => ({ providerThreadId: "t" }));
    vi.spyOn(CodexAppServerClient, "connect").mockResolvedValue({ ...client, startSession } as never);
    const input = {
      threadId: ThreadId.parse("33333333-3333-4333-8333-333333333333"),
      cwd,
      worktreeId: "wt",
      permissionMode: "read-only" as const,
      unattended: true,
      judging: true,
      ephemeral: true,
    };
    await registry.get("claude-code")?.startSession(input);
    await registry.get("codex")?.startSession(input);
    expect(asked).not.toHaveBeenCalled();
    expect(writeMcpConfig).not.toHaveBeenCalled();
    const started = claude.mock.lastCall?.[0];
    expect(started).toMatchObject({ judging: true, unattended: true, permissionMode: "read-only" });
    for (const key of ["mcpConfig", "env", "appendSystemPromptFile"]) expect(started).not.toHaveProperty(key);
    expect(startSession.mock.lastCall?.[0]).toMatchObject({ ephemeral: true });
    expect(startSession.mock.lastCall?.[0]?.config).toMatchObject({
      "features.shell_tool": false,
      "mcp_servers.linear.enabled": false,
    });
    expect(JSON.stringify(startSession.mock.lastCall)).not.toContain("proof");
  });

  it("gives a Grok Build chat its own proof", async () => {
    const cwd = await fakeClis([]);
    const registry = createProviderRegistry(
      {},
      {
        grokBuildDir: cwd,
        browserTool: {
          command: "/zli",
          script: "/browser.js",
          agentScript: "/agent.js",
          controlFile: "/control",
          shimDir: "/bin",
          mcpConfigDir: cwd,
          callerProof: (wt, id) => `proof-${wt}-${id}`,
        },
      },
    );
    const adapter = registry.get("cursor-agent") as unknown as {
      startSession(input: object): Promise<unknown>;
      sessions: Map<string, { client: { options: { mcpServers: Record<string, unknown> } } }>;
    };
    const threadId = ThreadId.parse("33333333-3333-4333-8333-333333333333");
    await adapter.startSession({ threadId, cwd, worktreeId: "wt" });
    expect(adapter.sessions.get(threadId)?.client.options.mcpServers.zli).toMatchObject({
      env: { ZLI_AGENT_PROOF: `proof-wt-${threadId}` },
    });
  });

  it("lets Droid run ZLI's tools without asking only when the project MCP file is ZLI's", async () => {
    const cwd = await fakeClis(["droid"]);
    let ours = true;
    const registry = createProviderRegistry(
      {},
      { mcpServers: async () => [spec], writeWorktreeFile: async () => ours },
    );
    const droid = vi.spyOn(DroidClient, "start").mockResolvedValue(client as never);
    const threadId = ThreadId.parse("33333333-3333-4333-8333-333333333333");
    await registry.get("droid")?.startSession({ threadId, cwd, worktreeId: "wt" });
    expect(droid.mock.lastCall?.[0]).toHaveProperty("approveTool");
    ours = false;
    await registry.get("droid")?.startSession({ threadId, cwd, worktreeId: "wt" });
    expect(droid.mock.lastCall?.[0]).not.toHaveProperty("approveTool");
  });

  it.skipIf(process.platform === "win32")(
    "write ZLI's project MCP file in the worktree before the chat starts, and approve only that file",
    async () => {
      const worktree = await fakeClis();
      const writes: Array<[string, string, string | undefined]> = [];
      let ours = true;
      const registry = createProviderRegistry(
        {},
        {
          mcpServers: async () => [spec],
          writeWorktreeFile: async (worktreePath, relPath, contents) => {
            writes.push([worktreePath, relPath, contents]);
            return ours;
          },
        },
      );
      const cursorStart = vi.spyOn(CursorAgentClient, "start").mockResolvedValue(client as never);
      const droidStart = vi.spyOn(DroidClient, "start").mockResolvedValue(client as never);
      const threadId = ThreadId.parse("33333333-3333-4333-8333-333333333333");

      await registry.get("cursor-agent")?.startSession({ threadId, cwd: worktree, worktreeId: "wt-1" });
      await registry.get("droid")?.startSession({ threadId, cwd: worktree, worktreeId: "wt-1" });
      expect(writes).toEqual([
        [worktree, ".cursor/mcp.json", projectMcpFileContents("cursor-agent", [spec])],
        [worktree, ".factory/mcp.json", projectMcpFileContents("droid", [spec])],
      ]);
      expect(cursorStart).toHaveBeenLastCalledWith(expect.objectContaining({ approveMcps: true }));
      expect(droidStart).toHaveBeenCalledTimes(1);

      // A .cursor/mcp.json the repository brings is not ZLI's, so its servers are not approved.
      ours = false;
      await registry.get("cursor-agent")?.startSession({ threadId, cwd: worktree, worktreeId: "wt-1" });
      expect(cursorStart.mock.lastCall?.[0]).not.toHaveProperty("approveMcps");
    },
  );

  it.skipIf(process.platform === "win32")(
    "keep HTTP header tokens out of Droid's project file and hand them over in its environment",
    async () => {
      const worktree = await fakeClis(["droid"]);
      const writes: Array<string | undefined> = [];
      const http: McpServerSpec = {
        transport: "http",
        name: "remote",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer secret-token" },
      };
      const registry = createProviderRegistry(
        {},
        {
          mcpServers: async () => [http],
          writeWorktreeFile: async (_path, _rel, contents) => {
            writes.push(contents);
            return true;
          },
        },
      );
      const droidStart = vi.spyOn(DroidClient, "start").mockResolvedValue(client as never);
      const threadId = ThreadId.parse("33333333-3333-4333-8333-333333333334");

      await registry.get("droid")?.startSession({ threadId, cwd: worktree, worktreeId: "wt-1" });
      expect(writes[0]).not.toContain("secret-token");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Droid expands this reference itself, so the file holds it literally.
      expect(writes[0]).toContain("${ZLI_MCP_HEADER_0}");
      expect(droidStart).toHaveBeenLastCalledWith(
        expect.objectContaining({ env: expect.objectContaining({ ZLI_MCP_HEADER_0: "Bearer secret-token" }) }),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "shares tools per chat without writing bearer tokens into projects or argv",
    async () => {
      const cwd = await fakeClis(["cursor-agent", "codex"]);
      let projectFile = "";
      const registry = createProviderRegistry(
        {},
        {
          browserTool: {
            command: "/zli",
            script: "/browser.js",
            agentScript: "/agent.js",
            mobileScript: "/mobile.js",
            controlFile: "/control",
            shimDir: "/bin",
            mcpConfigDir: "/configs",
            toolHost: { endpoint: async () => ({ url: "http://127.0.0.1:1234", token: "private-token" }) },
          },
          writeWorktreeFile: async (_, __, contents) => {
            projectFile = contents ?? "";
            return true;
          },
        },
      );
      const cursor = vi.spyOn(CursorAgentClient, "start").mockResolvedValue(client as never);
      const startSession = vi.fn(async () => ({ providerThreadId: "thread" }));
      const codex = vi.spyOn(CodexAppServerClient, "connect").mockResolvedValue({ ...client, startSession } as never);
      const threadId = ThreadId.parse("44444444-4444-4444-8444-444444444444");
      await registry.get("cursor-agent")?.startSession({ threadId, cwd, worktreeId: "wt-1" });
      expect(projectFile).not.toContain("private-token");
      expect(JSON.parse(projectFile).mcpServers.zli.headers.Authorization).toBe(`\${env:ZLI_MCP_HEADER_0}`);
      expect(cursor.mock.lastCall?.[0].env).toMatchObject({ ZLI_MCP_HEADER_0: "Bearer private-token" });
      await registry.get("codex")?.startSession({ threadId, cwd, worktreeId: "wt-2" });
      expect(codex.mock.lastCall?.[0]?.args).toBeUndefined();
      expect(startSession).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            "mcp_servers.zli": {
              url: expect.stringContaining("/mcp/zli/"),
              http_headers: { Authorization: "Bearer private-token" },
            },
          }),
        }),
      );
    },
  );

  it.skipIf(process.platform === "win32")("start each chat agent with its worktree's Metro port", async () => {
    const worktree = await fakeClis(["cursor-agent", "droid", "opencode"]);
    const asked: Array<string | undefined> = [];
    const registry = createProviderRegistry(
      {},
      {
        metroEnv: async (worktreeId) => {
          asked.push(worktreeId);
          return worktreeId === "wt-1" ? { ZLI_METRO_PORT: "8123", RCT_METRO_PORT: "8123" } : {};
        },
      },
    );
    const cursorStart = vi.spyOn(CursorAgentClient, "start").mockResolvedValue(client as never);
    const droidStart = vi.spyOn(DroidClient, "start").mockResolvedValue(client as never);
    const acpStart = vi
      .spyOn(AcpClient, "start")
      .mockResolvedValue({ ...client, respondToPermission: vi.fn() } as never);
    const threadId = ThreadId.parse("44444444-4444-4444-8444-444444444444");
    const metro = { ZLI_METRO_PORT: "8123", RCT_METRO_PORT: "8123" };

    await registry.get("cursor-agent")?.startSession({ threadId, cwd: worktree, worktreeId: "wt-1" });
    await registry.get("droid")?.startSession({ threadId, cwd: worktree, worktreeId: "wt-1" });
    await registry.get("opencode")?.startSession({ threadId, cwd: worktree, worktreeId: "wt-1" });
    expect(cursorStart).toHaveBeenLastCalledWith(expect.objectContaining({ env: expect.objectContaining(metro) }));
    expect(droidStart).toHaveBeenLastCalledWith(expect.objectContaining({ env: expect.objectContaining(metro) }));
    expect(acpStart).toHaveBeenLastCalledWith(expect.objectContaining({ env: expect.objectContaining(metro) }));

    // The project's own checkout keeps Metro's default port, so nothing is added.
    await registry.get("droid")?.startSession({ threadId, cwd: worktree, worktreeId: "checkout" });
    expect(droidStart.mock.lastCall?.[0]).not.toHaveProperty("env");
    expect(asked).toEqual(["wt-1", "wt-1", "wt-1", "checkout"]);
  });
});

describe("resolveClaudeCommand", () => {
  it("returns the discovered Claude path and a typed error when discovery misses it", async () => {
    const found: CliProbe = {
      pathEntries: ["/tools"],
      platform: "linux",
      fileExists: (filePath) => filePath === "/tools/claude",
    };
    const missing: CliProbe = {
      pathEntries: [],
      platform: "linux",
      fileExists: () => false,
    };

    await expect(resolveClaudeCommand(found)).resolves.toBe("/tools/claude");
    await expect(resolveClaudeCommand(missing)).rejects.toMatchObject({
      code: "cli_missing",
      message: expect.stringContaining("Claude Code CLI was not found on PATH or in known install locations."),
    });
  });
});

describe("resolveCodexCommand", () => {
  it("reports a missing Codex CLI as cli_missing", async () => {
    const missing: CliProbe = { pathEntries: [], platform: "linux", fileExists: () => false };

    await expect(resolveCodexCommand(missing)).rejects.toMatchObject({
      code: "cli_missing",
      message: expect.stringContaining("Codex CLI was not found on PATH or in known install locations."),
    });
  });
});

describe("resolveCursorCommand", () => {
  it("returns the discovered Cursor path and a typed error when discovery misses it", async () => {
    const found: CliProbe = {
      pathEntries: ["/tools"],
      platform: "linux",
      fileExists: (filePath) => filePath === "/tools/cursor-agent",
    };
    const missing: CliProbe = {
      pathEntries: [],
      platform: "linux",
      fileExists: () => false,
    };

    await expect(resolveCursorCommand(found)).resolves.toBe("/tools/cursor-agent");
    await expect(resolveCursorCommand(missing)).rejects.toMatchObject({
      code: "cli_missing",
      message: expect.stringContaining("Grok Build CLI was not found on PATH or in known install locations."),
    });
  });
});

describe("resolveAcpCommand", () => {
  it("returns the discovered Kimi Code path and a typed error when discovery misses Goose", async () => {
    const found: CliProbe = {
      pathEntries: [],
      homeDir: "C:\\Users\\dev",
      platform: "win32",
      fileExists: (filePath) => filePath === "C:\\Users\\dev\\.kimi-code\\bin\\kimi.exe",
    };
    await expect(resolveAcpCommand("kimi", found)).resolves.toBe("C:\\Users\\dev\\.kimi-code\\bin\\kimi.exe");
    await expect(resolveAcpCommand("goose", found)).rejects.toMatchObject({
      code: "cli_missing",
      message: expect.stringContaining("Goose CLI was not found on PATH or in known install locations."),
    });
  });
});

describe("resolveDroidCommand", () => {
  it("returns the discovered Droid path from ~/bin and a typed error when discovery misses it", async () => {
    const found: CliProbe = {
      pathEntries: [],
      homeDir: "C:\\Users\\dev",
      platform: "win32",
      fileExists: (filePath) => filePath === "C:\\Users\\dev\\bin\\droid.exe",
    };
    const missing: CliProbe = {
      pathEntries: [],
      platform: "linux",
      fileExists: () => false,
    };

    await expect(resolveDroidCommand(found)).resolves.toBe("C:\\Users\\dev\\bin\\droid.exe");
    await expect(resolveDroidCommand(missing)).rejects.toMatchObject({
      code: "cli_missing",
      message: expect.stringContaining("Droid CLI was not found on PATH or in known install locations."),
    });
  });
});
