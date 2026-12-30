import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { ProviderDiscovery, type ProviderModelOption } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  ACP_MODEL_ARGS,
  askCliJson,
  CLAUDE_CODE_MODELS,
  type CliProbe,
  createDefaultCliProbe,
  discoverCliProviders,
  fileLooksExecutable,
  findAntigravityCli,
  forgetCachedCliModels,
  missingReason,
  modelsForPlan,
  parseAcpModelOption,
  parseAntigravityModels,
  parseClaudeCodeModels,
  parseCodexModels,
  parseCursorModels,
  parseDroidModels,
  parseDroidSessionModels,
  parseGrokLogin,
  parseGrokModels,
  parseOpenCodeModels,
  parseOpenCodeVerboseModels,
  readCachedCliModels,
  readCachedCliVersion,
  readCliModels,
  readCliVersion,
  vibeAcpCommand,
} from "./discoverCliProviders.js";
import { ACP_PROVIDERS } from "./registerProviders.js";

const ACP_CLIS = [
  ["opencode", "OpenCode"],
  ["gemini", "Gemini"],
  ["copilot", "GitHub Copilot"],
  ["kimi", "Kimi Code"],
  ["qwen", "Qwen Code"],
  ["goose", "Goose"],
  ["grok", "Grok"],
  ["devin", "Devin"],
  ["antigravity", "Antigravity"],
  ["vibe", "Mistral Vibe"],
] as const;

const acpMissing = ACP_CLIS.map(([provider, displayName]) => ({
  provider,
  displayName,
  status: "missing",
  reason: expect.stringContaining(`${displayName} CLI was not found on PATH or in known install locations.`),
}));

function probe(overrides: Partial<CliProbe> & Pick<CliProbe, "fileExists">): CliProbe {
  return {
    pathEntries: [],
    platform: "linux",
    ...overrides,
  };
}

describe("discoverCliProviders", () => {
  it("keeps an ACP catalog past 400 through discovery and wire validation", async () => {
    const options = Array.from({ length: 509 }, (_, index) => ({ value: `openai/model-${index}` }));
    const models = parseAcpModelOption({
      configOptions: [{ id: "model", options, currentValue: options.at(-1)?.value }],
    });
    const [entry] = await discoverCliProviders(
      probe({ pathEntries: ["/bin"], fileExists: () => true, readModels: async () => models }),
      { only: "opencode" },
    );
    const result = ProviderDiscovery.parse(entry);
    expect(result.status === "found" && result.models?.length).toBe(509);
    expect(result.status === "found" && result.models?.at(-1)).toMatchObject({
      id: "openai/model-508",
      isDefault: true,
    });
  });

  it("uses legacy ACP models when the model selector is empty", () => {
    expect(
      parseAcpModelOption({
        configOptions: [{ id: "model", options: [] }],
        models: { availableModels: [{ modelId: "new-model" }] },
      }),
    ).toMatchObject([{ id: "new-model" }]);
  });

  it("shows one Grok Build and only uses an authenticated unified CLI catalog", async () => {
    const cli = probe({
      pathEntries: ["/bin"],
      fileExists: (file) => file === "/bin/grok" || file === "/bin/cursor-agent",
      readVersion: async () => "grok 2.0.9 [unified]",
      grokBuild: async () => ({
        provider: "cursor-agent",
        displayName: "Grok Build",
        bundled: true,
        status: "found",
        path: "Bundled SDK",
        login: { status: "signed-out" },
      }),
    });
    const entries = await discoverCliProviders(cli);
    expect(entries.filter((entry) => entry.status === "found")).toEqual([await cli.grokBuild?.()]);
    expect(entries.some((entry) => entry.provider === "grok")).toBe(false);
    cli.grokModelOutput = async () =>
      "You are logged in with cursor.com.\nAvailable models:\n  * grok-4.7 (default)\n  - composer-2.5";
    expect((await discoverCliProviders(cli)).filter((entry) => entry.status === "found")).toMatchObject([
      {
        provider: "cursor-agent",
        displayName: "Grok Build",
        grokCli: true,
        login: { status: "signed-in" },
        models: [{ id: "grok-4.7", isDefault: true }, { id: "composer-2.5" }],
      },
    ]);
    const old = await discoverCliProviders({ ...cli, readVersion: async () => "grok 1.0.112" });
    expect(old.filter((entry) => entry.status === "found")).toEqual([await cli.grokBuild?.()]);
    cli.grokModelOutput = async () => "You are not authenticated.\nAvailable models:\n * default (default)";
    expect((await discoverCliProviders(cli)).filter((entry) => entry.status === "found")).toEqual([
      await cli.grokBuild?.(),
    ]);
    const legacy = await discoverCliProviders({ ...cli, legacyGrok: true });
    expect(legacy.find((entry) => entry.provider === "grok")?.displayName).toBe("Grok CLI (legacy)");
  });

  it.each([
    ["grok 1.0.112 (87734434fd21)", "Grok"],
    ["grok 2.0.9 (a43f92cc35ed, public 1.0.100) [unified]", "Grok Build"],
  ])("distinguishes %s from a separate Cursor installation", async (version, displayName) => {
    const entries = await discoverCliProviders(
      probe({
        pathEntries: ["/bin"],
        fileExists: (file) => ["/bin/grok", "/bin/cursor-agent"].includes(file),
        readVersion: async (file) => (file === "/bin/grok" ? version : "2026.12.10-bbb5732"),
        readLogin: async (provider) =>
          provider === "grok" ? { status: "signed-in", method: "subscription" } : { status: "signed-out" },
        readModels: async (provider) =>
          provider === "grok"
            ? [
                { id: "grok-4.7", label: "Grok 4.7" },
                { id: "auto", label: "Auto" },
              ]
            : undefined,
      }),
    );
    expect(entries.find((entry) => entry.provider === "grok")).toMatchObject({
      displayName,
      login: { status: "signed-in" },
      models: [{ id: "grok-4.7" }, { id: "auto" }],
    });
    expect(entries.find((entry) => entry.provider === "cursor-agent")).toMatchObject({
      displayName: "Grok Build",
      login: { status: "signed-out" },
    });
  });

  it("skips the copilot shim VS Code puts on PATH and finds the real Copilot CLI after it", async () => {
    const shim = "/Users/kim/Microsoft VS Code/bin/copilot-shim";
    const onlyShim = await discoverCliProviders(
      probe({ pathEntries: [shim], fileExists: (filePath) => filePath === `${shim}/copilot` }),
      { models: false, version: false, only: "copilot" },
    );
    expect(onlyShim[0]).toMatchObject({ provider: "copilot", status: "missing" });
    const both = await discoverCliProviders(
      probe({
        pathEntries: [shim, "/usr/local/bin"],
        fileExists: (filePath) => filePath === `${shim}/copilot` || filePath === "/usr/local/bin/copilot",
      }),
      { models: false, version: false, only: "copilot" },
    );
    expect(both[0]).toMatchObject({ provider: "copilot", status: "found", path: "/usr/local/bin/copilot" });
  });

  it("reports a CLI found on PATH, including a version when the probe returns one", async () => {
    const versionCalls: string[] = [];
    const discovery = await discoverCliProviders(
      probe({
        pathEntries: ["/tools", "/later"],
        fileExists: (filePath) => filePath === "/tools/claude" || filePath === "/later/codex",
        readVersion: async (command) => {
          versionCalls.push(command);
          return command.endsWith("/claude") ? "claude 2.1.0\nextra" : undefined;
        },
      }),
    );

    expect(discovery).toEqual([
      {
        provider: "codex",
        displayName: "Codex",
        status: "found",
        path: "/later/codex",
      },
      {
        provider: "claude-code",
        displayName: "Claude Code",
        status: "found",
        path: "/tools/claude",
        version: "claude 2.1.0",
      },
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
      ...acpMissing,
    ]);
    expect(versionCalls).toEqual(["/later/codex", "/tools/claude"]);
  });

  it("reports every listed CLI missing without reading versions", async () => {
    const versionCalls: string[] = [];
    const discovery = await discoverCliProviders(
      probe({
        pathEntries: ["/empty"],
        homeDir: "/home/dev",
        fileExists: () => false,
        readVersion: async (command) => {
          versionCalls.push(command);
          return "should-not-run";
        },
      }),
    );

    expect(discovery.map((entry) => entry.status)).toEqual(Array(14).fill("missing"));
    expect(discovery.map((entry) => ("reason" in entry ? entry.reason : ""))).toEqual([
      expect.stringContaining("Codex CLI was not found on PATH or in known install locations."),
      expect.stringContaining("Claude Code CLI was not found on PATH or in known install locations."),
      expect.stringContaining("Grok Build CLI was not found on PATH or in known install locations."),
      expect.stringContaining("Droid CLI was not found on PATH or in known install locations."),
      ...acpMissing.map((entry) => entry.reason),
    ]);
    expect(versionCalls).toEqual([]);
  });

  it("prefers PATH and falls back to known install locations", async () => {
    const discovery = await discoverCliProviders(
      probe({
        pathEntries: ["/usr/bin"],
        homeDir: "/home/dev",
        fileExists: (filePath) =>
          filePath === "/usr/bin/codex" ||
          filePath === "/home/dev/.local/bin/codex" ||
          filePath === "/home/dev/.claude/local/claude" ||
          filePath === "/opt/homebrew/bin/cursor-agent" ||
          filePath === "/home/dev/bin/droid",
      }),
    );

    expect(discovery.slice(0, 4)).toEqual([
      { provider: "codex", displayName: "Codex", status: "found", path: "/usr/bin/codex" },
      { provider: "claude-code", displayName: "Claude Code", status: "found", path: "/home/dev/.claude/local/claude" },
      { provider: "cursor-agent", displayName: "Grok Build", status: "found", path: "/opt/homebrew/bin/cursor-agent" },
      { provider: "droid", displayName: "Droid", status: "found", path: "/home/dev/bin/droid" },
    ]);
  });

  it("accepts a Cursor agent alias only inside a Cursor install directory", async () => {
    const onPath = await discoverCliProviders(
      probe({
        pathEntries: ["/usr/bin"],
        fileExists: (filePath) => filePath.endsWith("/agent"),
      }),
    );
    expect(onPath.find((entry) => entry.provider === "cursor-agent")).toMatchObject({ status: "missing" });

    const installed = await discoverCliProviders(
      probe({
        homeDir: "/home/dev",
        fileExists: (filePath) => filePath === "/home/dev/.cursor/bin/agent",
      }),
    );
    expect(installed.find((entry) => entry.provider === "cursor-agent")).toEqual({
      provider: "cursor-agent",
      displayName: "Grok Build",
      status: "found",
      path: "/home/dev/.cursor/bin/agent",
    });
  });

  it("finds Windows CLI shims by extension without starting them", async () => {
    const claudeCmd = win32.join("C:\\Tools", "claude.cmd");
    const discovery = await discoverCliProviders(
      probe({
        platform: "win32",
        pathEntries: ["C:\\Tools"],
        homeDir: "C:\\Users\\dev",
        localAppData: "C:\\Users\\dev\\AppData\\Local",
        fileExists: (filePath) =>
          filePath === claudeCmd ||
          filePath === "C:\\Users\\dev\\AppData\\Local\\cursor-agent\\agent.exe" ||
          filePath === "C:\\Users\\dev\\AppData\\Local\\devin\\cli\\bin\\devin.exe" ||
          filePath === "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe" ||
          filePath === "C:\\Users\\dev\\bin\\droid.exe",
      }),
    );

    expect(discovery.find((entry) => entry.provider === "claude-code")).toEqual({
      provider: "claude-code",
      displayName: "Claude Code",
      status: "found",
      path: claudeCmd,
    });
    expect(discovery.find((entry) => entry.provider === "cursor-agent")).toMatchObject({
      status: "found",
      path: "C:\\Users\\dev\\AppData\\Local\\cursor-agent\\agent.exe",
    });
    expect(discovery.find((entry) => entry.provider === "devin")).toMatchObject({
      status: "found",
      path: "C:\\Users\\dev\\AppData\\Local\\devin\\cli\\bin\\devin.exe",
    });
    expect(discovery.find((entry) => entry.provider === "antigravity")).toMatchObject({
      status: "found",
      path: "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe",
    });
    expect(discovery.find((entry) => entry.provider === "droid")).toMatchObject({
      status: "found",
      path: "C:\\Users\\dev\\bin\\droid.exe",
    });
  });

  it("finds ACP agent CLIs in their installer, bun, and npm directories on Windows", async () => {
    const found = new Set([
      "C:\\Users\\dev\\.bun\\bin\\opencode.exe",
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\gemini.cmd",
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\copilot.cmd",
      "C:\\Users\\dev\\.kimi-code\\bin\\kimi.exe",
      "C:\\Users\\dev\\.bun\\bin\\qwen.exe",
      "C:\\Users\\dev\\.local\\bin\\goose.exe",
      "C:\\Users\\dev\\.local\\bin\\grok.exe",
      "C:\\Users\\dev\\.local\\bin\\devin.exe",
      "C:\\Users\\dev\\.local\\bin\\agy.exe",
      "C:\\Users\\dev\\.local\\bin\\vibe.exe",
    ]);
    const discovery = await discoverCliProviders(
      probe({
        platform: "win32",
        homeDir: "C:\\Users\\dev",
        appData: "C:\\Users\\dev\\AppData\\Roaming",
        fileExists: (filePath) => found.has(filePath),
      }),
    );
    expect(discovery.slice(4)).toEqual([
      {
        provider: "opencode",
        displayName: "OpenCode",
        status: "found",
        path: "C:\\Users\\dev\\.bun\\bin\\opencode.exe",
      },
      {
        provider: "gemini",
        displayName: "Gemini",
        status: "found",
        path: "C:\\Users\\dev\\AppData\\Roaming\\npm\\gemini.cmd",
      },
      {
        provider: "copilot",
        displayName: "GitHub Copilot",
        status: "found",
        path: "C:\\Users\\dev\\AppData\\Roaming\\npm\\copilot.cmd",
      },
      {
        provider: "kimi",
        displayName: "Kimi Code",
        status: "found",
        path: "C:\\Users\\dev\\.kimi-code\\bin\\kimi.exe",
      },
      { provider: "qwen", displayName: "Qwen Code", status: "found", path: "C:\\Users\\dev\\.bun\\bin\\qwen.exe" },
      { provider: "goose", displayName: "Goose", status: "found", path: "C:\\Users\\dev\\.local\\bin\\goose.exe" },
      { provider: "grok", displayName: "Grok", status: "found", path: "C:\\Users\\dev\\.local\\bin\\grok.exe" },
      { provider: "devin", displayName: "Devin", status: "found", path: "C:\\Users\\dev\\.local\\bin\\devin.exe" },
      {
        provider: "antigravity",
        displayName: "Antigravity",
        status: "found",
        path: "C:\\Users\\dev\\.local\\bin\\agy.exe",
      },
      {
        provider: "vibe",
        displayName: "Mistral Vibe",
        status: "found",
        path: "C:\\Users\\dev\\.local\\bin\\vibe.exe",
      },
    ]);
  });

  it.each([
    ["claude-code", "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe"],
    ["codex", "C:\\Users\\dev\\AppData\\Local\\pnpm\\codex.cmd"],
    ["gemini", "C:\\Users\\dev\\AppData\\Local\\Volta\\bin\\gemini.exe"],
    ["opencode", "C:\\Users\\dev\\scoop\\shims\\opencode.exe"],
    ["codex", "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd"],
  ] as const)("finds %s installed while ZLI was open on Windows at %s", async (provider, path) => {
    const [entry] = await discoverCliProviders(
      probe({
        platform: "win32",
        homeDir: "C:\\Users\\dev",
        localAppData: "C:\\Users\\dev\\AppData\\Local",
        appData: "C:\\Users\\dev\\AppData\\Roaming",
        fileExists: (filePath) => filePath === path,
      }),
      { only: provider },
    );
    expect(entry).toMatchObject({ status: "found", path });
  });

  it("looks for CLIs only once the login shell's PATH is in place", async () => {
    let entries: string[] = [];
    const found = await discoverCliProviders(
      {
        ready: async () => {
          entries = ["/home/dev/.nvm/versions/node/v24/bin"];
        },
        get pathEntries() {
          return entries;
        },
        platform: "linux",
        fileExists: (filePath) => filePath === "/home/dev/.nvm/versions/node/v24/bin/codex",
      },
      { only: "codex" },
    );
    expect(found[0]).toMatchObject({ status: "found", path: "/home/dev/.nvm/versions/node/v24/bin/codex" });
  });

  it("finds OpenCode in its own installer directory on unix", async () => {
    const discovery = await discoverCliProviders(
      probe({ homeDir: "/home/dev", fileExists: (filePath) => filePath === "/home/dev/.opencode/bin/opencode" }),
    );
    expect(discovery.find((entry) => entry.provider === "opencode")).toMatchObject({
      status: "found",
      path: "/home/dev/.opencode/bin/opencode",
    });
  });

  it("keeps a found CLI when the version probe fails", async () => {
    const discovery = await discoverCliProviders(
      probe({
        pathEntries: ["/tools"],
        fileExists: (filePath) => filePath === "/tools/codex",
        readVersion: async () => {
          throw new Error("version probe failed");
        },
      }),
    );
    expect(discovery[0]).toEqual({ provider: "codex", displayName: "Codex", status: "found", path: "/tools/codex" });
  });
});

describe("CLI probe helpers", () => {
  it("splits PATH with the platform delimiter and home directory", () => {
    const cli = createDefaultCliProbe({ PATH: "C:\\a;C:\\b", USERPROFILE: "C:\\Users\\dev" }, "win32");
    expect(cli.pathEntries).toEqual(["C:\\a", "C:\\b"]);
    expect(cli.homeDir).toBe("C:\\Users\\dev");
    expect(createDefaultCliProbe({ APPDATA: "C:\\Users\\dev\\AppData\\Roaming" }, "win32").appData).toBe(
      "C:\\Users\\dev\\AppData\\Roaming",
    );
    expect(createDefaultCliProbe({ APPDATA: "/ignored" }, "linux").appData).toBeUndefined();
  });

  it("reports a synthetic Codex CLI when the mock provider is selected", async () => {
    const linux = await discoverCliProviders(createDefaultCliProbe({ ZLI_TEST_PROVIDER: "mock" }, "linux"));
    expect(linux.slice(4)).toEqual(acpMissing);
    expect(linux.slice(0, 4)).toEqual([
      {
        provider: "codex",
        displayName: "Codex",
        status: "found",
        path: "/zli/mock-provider/codex",
        version: "codex mock",
      },
      {
        provider: "claude-code",
        displayName: "Claude Code",
        status: "missing",
        reason: expect.stringContaining("Claude Code CLI was not found on PATH or in known install locations."),
      },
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

    const windows = await discoverCliProviders(createDefaultCliProbe({ ZLI_TEST_PROVIDER: "mock" }, "win32"));
    expect(windows[0]).toEqual({
      provider: "codex",
      displayName: "Codex",
      status: "found",
      path: "C:\\zli\\mock-provider\\codex.exe",
      version: "codex mock",
    });
    expect(windows.filter((entry) => entry.provider !== "codex").map((entry) => entry.status)).toEqual(
      Array(13).fill("missing"),
    );
  });

  it.skipIf(process.platform === "win32")("requires the executable bit for unix files", () => {
    const dir = mkdtempSync(join(tmpdir(), "zli-cli-"));
    const bin = join(dir, "codex");
    writeFileSync(bin, "");
    chmodSync(bin, 0o644);
    expect(fileLooksExecutable(bin, "linux")).toBe(false);
    chmodSync(bin, 0o755);
    expect(fileLooksExecutable(bin, "linux")).toBe(true);
    expect(fileLooksExecutable(join(dir, "missing"), "linux")).toBe(false);
  });

  it.skipIf(process.platform === "win32")("stops what a CLI shim started along with the shim", async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), "zli-cli-")), "pid");
    const shim = `const child = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
      require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      console.log("ready");`;
    await askCliJson(process.execPath, ["-e", `${shim}console.log("{}");`], [], () => true, { timeoutMs: 4_000 });
    const pid = Number(readFileSync(pidFile, "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u));
  });

  it("reads the first version line and stops a probe that does not exit", async () => {
    await expect(readCliVersion(process.execPath, ["-e", "process.stdout.write('claude 2.0.1\\nrest')"])).resolves.toBe(
      "claude 2.0.1",
    );
    await expect(readCliVersion(process.execPath, ["-e", "setInterval(() => {}, 1000)"], 100)).resolves.toBeUndefined();
  });
});
describe("model discovery", () => {
  it("parses cursor-agent models output, skipping the header, tip, and invisible characters", () => {
    const output = [
      "\u001b[1mAvailable models\u001b[0m",
      "",
      "auto - Auto",
      "gpt-5\u200b - GPT-5   (current)",
      "sonnet-4.5-thinking - Claude 4.5 Sonnet Thinking",
      "gpt-5 - Duplicate",
      "not a model row",
      "Tip: use --model <id> to switch",
    ].join("\r\n");
    expect(parseCursorModels(output)).toEqual([
      { id: "auto", label: "Auto" },
      { id: "gpt-5", label: "GPT-5 (current)" },
      { id: "sonnet-4.5-thinking", label: "Claude 4.5 Sonnet Thinking" },
    ]);
    expect(parseCursorModels("Available models\nTip: none")).toBeUndefined();
    expect(parseCursorModels(undefined)).toBeUndefined();
  });

  it("parses the Available Models section of droid exec --help", () => {
    const output = [
      "Usage: droid exec [options] [prompt]",
      "",
      "Options:",
      "  -m, --model <id>   Model ID to use",
      "",
      "Available Models:",
      "",
      "  gpt-6-sol                  GPT-6 Sol (default)",
      "  claude-opus-4-1            Claude Opus 4.1",
      "",
      "Examples:",
      '  droid exec --auto low  "fix tests"',
    ].join("\n");
    expect(parseDroidModels(output)).toEqual([
      { id: "gpt-6-sol", label: "GPT-6 Sol (default)" },
      { id: "claude-opus-4-1", label: "Claude Opus 4.1" },
    ]);
    expect(parseDroidModels("Usage: droid exec\n\nOptions:\n  -m  Model")).toBeUndefined();
    expect(parseDroidModels(undefined)).toBeUndefined();
  });

  it("adds each droid model's reasoning levels from its Model details rows", () => {
    const output = [
      "Available Models:",
      "  auto                       Auto Model",
      "  gpt-6-sol                  GPT-6 Sol (default)",
      "  claude-opus-5-5            Opus 5.5",
      "  grok-4.5                   Grok 4.5",
      "",
      "Model details:",
      "  - Auto Model: supports reasoning: No; supported: [none]; default: none",
      "  - GPT-6 Sol: supports reasoning: Yes; supported: [none, low, medium, high, xhigh, max]; default: medium",
      "  - Opus 5.5: supports reasoning: Yes; supported: [low, medium, high, xhigh, max]; default: medium",
    ].join("\n");
    expect(parseDroidModels(output)).toEqual([
      { id: "auto", label: "Auto Model", reasoningEfforts: [] },
      {
        id: "gpt-6-sol",
        label: "GPT-6 Sol (default)",
        reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
        defaultReasoningEffort: "medium",
      },
      {
        id: "claude-opus-5-5",
        label: "Opus 5.5",
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultReasoningEffort: "medium",
      },
      { id: "grok-4.5", label: "Grok 4.5" },
    ]);
  });

  it("parses opencode models output and skips ids a terminal launch would reject", () => {
    const output = [
      "opencode/big-pickle",
      "openai/gpt-5",
      "openrouter/~anthropic/claude-opus-latest",
      "openrouter/cohere/north-mini-code:free",
      "openai/gpt-5",
      "not-a-model",
      "",
    ].join("\r\n");
    expect(parseOpenCodeModels(output)).toEqual([
      { id: "opencode/big-pickle", label: "opencode/big-pickle" },
      { id: "openai/gpt-5", label: "openai/gpt-5" },
      { id: "openrouter/cohere/north-mini-code:free", label: "openrouter/cohere/north-mini-code:free" },
    ]);
    expect(parseOpenCodeModels("Error: no providers")).toBeUndefined();
    expect(parseOpenCodeModels("please open an issue:\nhttps://github.com/oven-sh/bun/issues")).toBeUndefined();
    expect(parseOpenCodeModels(undefined)).toBeUndefined();
  });

  it("reads each OpenCode model's reasoning variants from the verbose list", () => {
    const block = (body: object) => JSON.stringify(body, null, 2);
    const output = [
      "opencode/big-pickle",
      block({ id: "big-pickle", capabilities: { reasoning: false } }),
      "openai/gpt-5.2",
      block({ id: "gpt-5.2", variants: { none: {}, low: {}, high: {}, default: {} } }),
      "openai/cut-off",
      '{\n  "id": "cut-off",\n  "variants": {',
    ].join("\n");
    expect(parseOpenCodeVerboseModels(output)).toEqual([
      { id: "opencode/big-pickle", label: "opencode/big-pickle", reasoningEfforts: [] },
      { id: "openai/gpt-5.2", label: "openai/gpt-5.2", reasoningEfforts: ["none", "low", "high"] },
    ]);
    expect(parseOpenCodeVerboseModels("Error: no providers")).toBeUndefined();
    expect(parseOpenCodeVerboseModels(undefined)).toBeUndefined();
  });

  it("reads models from an ACP session's model option and marks the current one", () => {
    const result = {
      sessionId: "s1",
      configOptions: [
        { id: "mode", category: "mode", currentValue: "accept-edits", options: [{ value: "plan", name: "Plan" }] },
        {
          id: "model",
          category: "model",
          currentValue: "claude-opus-5-5-medium",
          options: [
            { value: "swe-2-1-medium", name: "SWE-2.1" },
            { value: "claude-opus-5-5-medium", name: "Claude Opus 5.5" },
            { value: "bad id", name: "Bad" },
          ],
        },
      ],
    };
    expect(parseAcpModelOption(result)).toEqual([
      { id: "swe-2-1-medium", label: "SWE-2.1" },
      { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5", isDefault: true },
    ]);
    expect(parseAcpModelOption({ configOptions: [] })).toBeUndefined();
    expect(parseAcpModelOption(undefined)).toBeUndefined();
  });

  it("flattens grouped ACP model options and falls back to legacy models.availableModels", () => {
    const grouped = {
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-neon",
          options: [
            {
              group: "google",
              name: "Google",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
              ],
            },
          ],
        },
      ],
    };
    expect(parseAcpModelOption(grouped)).toEqual([
      { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
    ]);

    const legacy = {
      models: {
        currentModelId: "gemini-2.5-pro",
        availableModels: [
          { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
          { modelId: "gemini-2.5-flash" },
          { modelId: "invalid id", name: "Skip" },
        ],
      },
      configOptions: [
        {
          id: "effort",
          category: "thought_level",
          currentValue: "medium",
          options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
        },
      ],
    };
    expect(parseAcpModelOption(legacy)).toEqual([
      {
        id: "gemini-2.5-pro",
        label: "Gemini 2.5 Pro",
        isDefault: true,
        reasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "medium",
      },
      { id: "gemini-2.5-flash", label: "gemini-2.5-flash" },
    ]);
  });

  it("queries every registered ACP provider with its exact ACP launch arguments", () => {
    for (const acp of ACP_PROVIDERS) {
      expect(ACP_MODEL_ARGS[acp.provider as keyof typeof ACP_MODEL_ARGS]).toEqual(acp.acpArgs);
    }
  });

  it("attaches thought_level reasoning efforts from an ACP session and skips default", async () => {
    const result = {
      sessionId: "s1",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "claude-opus-5-5",
          options: [
            { value: "swe-2-1", name: "SWE-2.1" },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          ],
        },
        {
          id: "effort",
          category: "thought_level",
          currentValue: "default",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
            { value: "max", name: "Max" },
            { value: "default", name: "Default" },
          ],
        },
      ],
    };
    const parsed = parseAcpModelOption(result);
    expect(parsed).toEqual([
      { id: "swe-2-1", label: "SWE-2.1" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: true, reasoningEfforts: ["low", "high", "max"] },
    ]);

    const withDefaultLevel = {
      ...result,
      configOptions: [
        result.configOptions[0],
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ],
    };
    expect(parseAcpModelOption(withDefaultLevel)).toEqual([
      { id: "swe-2-1", label: "SWE-2.1" },
      {
        id: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        isDefault: true,
        reasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "high",
      },
    ]);

    const offOnly = {
      ...result,
      configOptions: [
        result.configOptions[0],
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "off",
          options: [{ value: "off", name: "Off" }],
        },
      ],
    };
    expect(parseAcpModelOption(offOnly)).toEqual([
      { id: "swe-2-1", label: "SWE-2.1" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: true },
    ]);

    const idOnly = {
      ...result,
      configOptions: [
        result.configOptions[0],
        { id: "thought_level", currentValue: "low", options: [{ value: "low", name: "Low" }] },
      ],
    };
    expect(parseAcpModelOption(idOnly)).toEqual([
      { id: "swe-2-1", label: "SWE-2.1" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", isDefault: true },
    ]);

    const discovery = await discoverCliProviders(
      probe({
        pathEntries: ["/tools"],
        fileExists: (filePath) => filePath === "/tools/devin" || filePath === "/tools/opencode",
        readModels: async () => parsed,
      }),
      { models: true },
    );
    expect(discovery.find((entry) => entry.provider === "devin")).toMatchObject({
      status: "found",
      reasoningEfforts: ["low", "high", "max"],
    });
    expect(discovery.find((entry) => entry.provider === "opencode")).toMatchObject({
      status: "found",
      reasoningEfforts: ["low", "high", "max"],
    });
  });

  it("requires an explicit Grok login, not a built-in model list", () => {
    const listing = "Available models:\n  * grok-4.7 (default)";
    expect(parseGrokLogin(listing)).toBeUndefined();
    expect(parseGrokLogin(`You are not authenticated.\n${listing}`)).toBeUndefined();
    expect(parseGrokLogin(`You are logged in with grok.com.\n${listing}`)).toEqual({
      status: "signed-in",
      method: "subscription",
    });
  });

  it("parses grok models output and marks the default", () => {
    const output = [
      "You are logged in with grok.com.",
      "",
      "Default model: grok-4.7",
      "",
      "Available models:",
      "  * grok-4.7 (default)",
      "  - grok-4.7-build-fast",
      "  - grok-4.6",
      "  - grok 4.5",
      "",
    ].join("\r\n");
    expect(parseGrokModels(output)).toEqual([
      { id: "grok-4.7", label: "grok-4.7", isDefault: true },
      { id: "grok-4.7-build-fast", label: "grok-4.7-build-fast" },
      { id: "grok-4.6", label: "grok-4.6" },
    ]);
    expect(parseGrokModels("Default model: grok-4.7\n- grok-4.6")).toBeUndefined();
    expect(
      parseGrokModels("You are not authenticated.\n\nAvailable models:\n  * grok-4.6 (default)\n  - grok-4.5\n"),
    ).toBeUndefined();
    expect(parseGrokModels(undefined)).toBeUndefined();
  });

  it("reads Antigravity's tab-separated model list", () => {
    const output = [
      "Fetching available models...",
      "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
      "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
      "",
    ].join("\n");
    expect(parseAntigravityModels(output)).toEqual([
      { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
      { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
    ]);
    expect(parseAntigravityModels("Fetching available models...\n")).toBeUndefined();
    expect(parseAntigravityModels(undefined)).toBeUndefined();
  });

  it("returns the static Claude Code aliases and nothing for Codex", async () => {
    await expect(readCliModels("claude-code", "/missing/claude")).resolves.toEqual(CLAUDE_CODE_MODELS);
    await expect(readCliModels("codex", "/missing/codex")).resolves.toBeUndefined();
  });

  it("attaches models to found providers and skips them when asked", async () => {
    const modelCalls: string[] = [];
    const cli = probe({
      pathEntries: ["/tools"],
      fileExists: (filePath) => filePath === "/tools/cursor-agent" || filePath === "/tools/droid",
      readModels: async (provider, command) => {
        modelCalls.push(`${provider}:${command}`);
        if (provider === "droid") throw new Error("help failed");
        return [{ id: "auto", label: "Auto" }];
      },
    });

    const discovery = await discoverCliProviders(cli);
    expect(discovery.find((entry) => entry.provider === "cursor-agent")).toEqual({
      provider: "cursor-agent",
      displayName: "Grok Build",
      status: "found",
      path: "/tools/cursor-agent",
      models: [{ id: "auto", label: "Auto" }],
    });
    expect(discovery.find((entry) => entry.provider === "droid")).toEqual({
      provider: "droid",
      displayName: "Droid",
      status: "found",
      path: "/tools/droid",
    });
    expect(modelCalls.sort()).toEqual(["cursor-agent:/tools/cursor-agent", "droid:/tools/droid"]);

    modelCalls.length = 0;
    const pathsOnly = await discoverCliProviders(cli, { models: false });
    expect(pathsOnly.find((entry) => entry.provider === "cursor-agent")).not.toHaveProperty("models");
    expect(modelCalls).toEqual([]);
  });

  it("reuses a cached listing and retries a failed one sooner", async () => {
    let now = 1_000;
    const clock = () => now;
    const first = readCachedCliModels("claude-code", "/cache-test/claude", clock);
    expect(readCachedCliModels("claude-code", "/cache-test/claude", clock)).toBe(first);
    await first;

    const failed = readCachedCliModels("codex", "/cache-test/codex", clock);
    await failed;
    await Promise.resolve();
    now += 61_000;
    expect(readCachedCliModels("codex", "/cache-test/codex", clock)).not.toBe(failed);
    expect(readCachedCliModels("claude-code", "/cache-test/claude", clock)).toBe(first);

    forgetCachedCliModels("claude-code");
    expect(readCachedCliModels("claude-code", "/cache-test/claude", clock)).not.toBe(first);
  });
});

describe("discovery caches", () => {
  const install = (name: string) => {
    const file = join(mkdtempSync(join(tmpdir(), "zli-cli-")), name);
    writeFileSync(file, "build 1");
    return file;
  };

  it("asks a CLI for its version once per installed build", async () => {
    const codex = install("codex");
    let now = 1_000;
    let asked = 0;
    const version = () =>
      readCachedCliVersion(
        codex,
        () => now,
        async () => `codex ${++asked}`,
      );
    await expect(version()).resolves.toBe("codex 1");
    await expect(version()).resolves.toBe("codex 1");

    writeFileSync(codex, "build number 2");
    await expect(version()).resolves.toBe("codex 2");

    // A Volta or mise shim stays the same file when the CLI behind it updates.
    now += 11 * 60_000;
    await expect(version()).resolves.toBe("codex 3");
    forgetCachedCliModels("codex");
    await expect(version()).resolves.toBe("codex 4");
  });

  it("asks again a minute after a version read that failed", async () => {
    const codex = install("codex");
    let now = 1_000;
    const version = (answer: string | undefined) =>
      readCachedCliVersion(
        codex,
        () => now,
        async () => answer,
      );
    await expect(version(undefined)).resolves.toBeUndefined();
    await expect(version("codex 2")).resolves.toBeUndefined();
    now += 61_000;
    await expect(version("codex 2")).resolves.toBe("codex 2");
  });

  it("answers with an expired model list while the next one loads, but not after an update", async () => {
    const codex = install("codex");
    let now = 1_000;
    const lists: Array<(models: ProviderModelOption[]) => void> = [];
    const models = () =>
      readCachedCliModels(
        "codex",
        codex,
        () => now,
        () => new Promise((resolve) => lists.push(resolve)),
      );
    const first = models();
    lists[0]?.([{ id: "old", label: "Old" }]);
    await first;

    now += 11 * 60_000;
    await expect(models()).resolves.toEqual([{ id: "old", label: "Old" }]);
    expect(lists).toHaveLength(2);
    lists[1]?.([{ id: "new", label: "New" }]);
    await new Promise((resolve) => setImmediate(resolve));
    await expect(models()).resolves.toEqual([{ id: "new", label: "New" }]);
    expect(lists).toHaveLength(2);

    writeFileSync(codex, "build number 2");
    const updated = models();
    lists[2]?.([{ id: "newest", label: "Newest" }]);
    await expect(updated).resolves.toEqual([{ id: "newest", label: "Newest" }]);
  });
});

describe("live model lists", () => {
  it("reads Claude Code's models from its initialize answer, marking the default and fast mode", () => {
    const models = parseClaudeCodeModels({
      models: [
        { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)" },
        {
          value: "opus",
          resolvedModel: "claude-opus-5-5",
          displayName: "Opus 5.5",
          supportsEffort: true,
          supportedEffortLevels: ["low", "high"],
          supportsFastMode: true,
        },
        {
          value: "fable",
          resolvedModel: "claude-fable-5-2",
          displayName: "Fable 5.2",
          supportsEffort: true,
          supportedEffortLevels: ["low"],
        },
        { value: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5" },
      ],
    });
    expect(models).toEqual([
      { id: "opus", label: "Opus 5.5", reasoningEfforts: ["low", "high"], fast: "on", isDefault: true },
      { id: "fable", label: "Fable 5.2", reasoningEfforts: ["low"] },
      { id: "claude-haiku-4-5-20251001", label: "Haiku 4.5", reasoningEfforts: [] },
    ]);
    expect(parseClaudeCodeModels({})).toBeUndefined();
  });

  it("reads Codex's model/list, leaving hidden models out and finding a fast service tier", () => {
    const models = parseCodexModels({
      data: [
        {
          id: "gpt-6-luna",
          model: "gpt-6-luna",
          displayName: "GPT-6-Luna",
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }],
          serviceTiers: [{ id: "priority", name: "Fast", description: "Quicker" }],
        },
        { id: "secret", model: "secret", displayName: "Secret", hidden: true },
      ],
    });
    expect(models).toEqual([
      {
        id: "gpt-6-luna",
        label: "GPT-6-Luna",
        reasoningEfforts: ["low", "medium"],
        defaultReasoningEffort: "medium",
        isDefault: true,
        fast: "priority",
      },
    ]);
    expect(parseCodexModels(undefined)).toBeUndefined();
  });

  it("reads Droid's live initialize_session availableModels, including feature-flagged models and default", () => {
    const models = parseDroidSessionModels({
      settings: { modelId: "claude-opus-5-5" },
      availableModels: [
        {
          id: "auto",
          displayName: "Auto Model",
          supportedReasoningEfforts: ["none"],
          defaultReasoningEffort: "none",
        },
        {
          id: "claude-opus-5-5",
          displayName: "Opus 5.5",
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
          defaultReasoningEffort: "medium",
        },
        {
          id: "gemini-4-neon",
          modelId: "gemini-4-neon",
          displayName: "Gemini 4 Neon",
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
          defaultReasoningEffort: "high",
        },
        {
          modelId: "gemini-4-carbon",
          shortDisplayName: "Gemini 4 Carbon",
          supportedReasoningEfforts: ["low", "medium", "high"],
          defaultReasoningEffort: "medium",
        },
        { id: "bad id", displayName: "Invalid" },
      ],
    });
    expect(models).toEqual([
      { id: "auto", label: "Auto Model", reasoningEfforts: [] },
      {
        id: "claude-opus-5-5",
        label: "Opus 5.5",
        isDefault: true,
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultReasoningEffort: "medium",
      },
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        reasoningEfforts: ["low", "medium", "high", "xhigh"],
        defaultReasoningEffort: "high",
      },
      {
        id: "gemini-4-carbon",
        label: "Gemini 4 Carbon",
        reasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "medium",
      },
    ]);
    expect(parseDroidSessionModels({})).toBeUndefined();
    expect(parseDroidSessionModels(undefined)).toBeUndefined();
  });

  it("exposes reasoning efforts for Droid live sessions and all ACP providers", async () => {
    const sample = [{ id: "m1", label: "M1", isDefault: true, reasoningEfforts: ["low", "high"] }];
    const discovery = await discoverCliProviders(
      probe({
        pathEntries: ["/tools"],
        fileExists: (filePath) =>
          filePath === "/tools/droid" || filePath === "/tools/gemini" || filePath === "/tools/copilot",
        readModels: async () => sample,
      }),
      { models: true },
    );
    for (const provider of ["droid", "gemini", "copilot"] as const) {
      expect(discovery.find((entry) => entry.provider === provider)).toMatchObject({
        status: "found",
        reasoningEfforts: ["low", "high"],
      });
    }
  });
});

describe("modelsForPlan", () => {
  const claude = [
    { id: "opus", label: "Opus" },
    { id: "fable", label: "Fable 5.2" },
    { id: "opencode/claude-fable-5-2", label: "opencode/claude-fable-5-2" },
    { id: "sonnet", label: "Sonnet" },
  ];
  it("leaves every Fable model out on a Free or Pro Claude plan, whichever agent lists it", () => {
    expect(modelsForPlan(claude, "pro").map((model) => model.id)).toEqual(["opus", "sonnet"]);
    expect(modelsForPlan(claude, "Free").map((model) => model.id)).toEqual(["opus", "sonnet"]);
    expect(modelsForPlan(claude, "max")).toBe(claude);
    expect(modelsForPlan(claude, undefined)).toBe(claude);
  });
});

describe("missingReason", () => {
  it("ends with the install command for the platform", () => {
    expect(missingReason("cursor-agent", "Grok Build", "linux")).toBe(
      "Grok Build CLI was not found on PATH or in known install locations. Install it with `curl https://cursor.com/install -fsS | bash`, then try again.",
    );
    expect(missingReason("droid", "Droid", "win32")).toContain("irm https://app.factory.ai/cli/windows | iex");
    expect(missingReason("claude-code", "Claude Code", "win32")).toContain("irm https://claude.ai/install.ps1 | iex");
    expect(missingReason("codex", "Codex", "darwin")).toContain("npm install -g @openai/codex");
    expect(missingReason("grok", "Grok", "linux")).toContain("curl -fsSL https://x.ai/cli/install.sh | bash");
  });

  it("links the install page when there is no single command", () => {
    expect(missingReason("goose", "Goose", "linux")).toBe(
      "Goose CLI was not found on PATH or in known install locations. Install it from https://github.com/aaif-goose/goose, then try again.",
    );
  });

  it("puts the hint in the discovery reason", async () => {
    const discovered = await discoverCliProviders(
      { pathEntries: [], platform: "linux", fileExists: () => false },
      { models: false },
    );
    const droid = discovered.find((entry) => entry.provider === "droid");
    expect(droid?.status === "missing" ? droid.reason : undefined).toContain(
      "curl -fsSL https://app.factory.ai/cli | sh",
    );
  });
});

describe("findAntigravityCli", () => {
  it("prefers agy on PATH", () => {
    const found = findAntigravityCli(
      probe({
        pathEntries: ["/usr/bin"],
        homeDir: "/home/kim",
        fileExists: (filePath) => filePath === "/usr/bin/agy" || filePath === "/home/kim/.gemini/bin/agy",
      }),
    );
    expect(found).toBe("/usr/bin/agy");
  });

  it("finds agy.exe in ~/.gemini/bin on Windows when it is not on PATH", () => {
    const home = "C:\\Users\\kim";
    const expected = win32.join(home, ".gemini", "bin", "agy.exe");
    const found = findAntigravityCli(
      probe({ platform: "win32", homeDir: home, fileExists: (filePath) => filePath === expected }),
    );
    expect(found).toBe(expected);
  });

  it("is undefined when agy is not installed", () => {
    expect(findAntigravityCli(probe({ homeDir: "/home/kim", fileExists: () => false }))).toBeUndefined();
  });
});

describe("vibeAcpCommand", () => {
  it("starts vibe-acp from beside the vibe that was found, keeping its extension", () => {
    expect(vibeAcpCommand("/home/dev/.local/bin/vibe")).toBe("/home/dev/.local/bin/vibe-acp");
    expect(vibeAcpCommand(win32.join("C:", "Users", "dev", ".local", "bin", "vibe.exe"))).toBe(
      win32.join("C:", "Users", "dev", ".local", "bin", "vibe-acp.exe"),
    );
    expect(vibeAcpCommand("vibe")).toBe("vibe-acp");
    // Only the file name changes, never a folder that happens to be called vibe.
    expect(vibeAcpCommand("/opt/vibe/bin/vibe")).toBe("/opt/vibe/bin/vibe-acp");
  });
});
