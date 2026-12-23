import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import {
  checkProviderUpdates,
  compareVersions,
  fullCommandPath,
  latestNpmVersion,
  parseVersion,
  planProviderUpdate,
  runUpdateCommand,
} from "./providerUpdates.js";
import { ACP_PROVIDERS } from "./registerProviders.js";

describe("planProviderUpdate", () => {
  it("updates an npm install on Windows through the npm that owns the shim", () => {
    const plan = planProviderUpdate("codex", "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd", "win32", () => false);
    expect(plan).toMatchObject({
      method: "npm",
      command: "npm.cmd",
      args: ["install", "-g", "--prefix", "C:\\Users\\me\\AppData\\Roaming\\npm", "@openai/codex@latest"],
      npmPackage: "@openai/codex",
    });
  });

  it("runs the npm beside a Node install by its full path", () => {
    const plan = planProviderUpdate("codex", "C:\\nvm4w\\nodejs\\codex.cmd", "win32", () => true);
    expect(plan.command).toBe("C:\\nvm4w\\nodejs\\npm.cmd");
  });

  it("finds a bare Windows command on PATH, so cmd.exe knows where it lives", () => {
    const env = { Path: "D:\\none;C:\\nvm4w\\nodejs" };
    const exists = (path: string) => path === "C:\\nvm4w\\nodejs\\npm.cmd";
    expect(fullCommandPath("npm.cmd", env, "win32", exists)).toBe("C:\\nvm4w\\nodejs\\npm.cmd");
    expect(fullCommandPath("npm.cmd", env, "linux", exists)).toBe("npm.cmd");
    expect(fullCommandPath("C:\\x\\npm.cmd", env, "win32", exists)).toBe("C:\\x\\npm.cmd");
  });

  it("uses bun, pnpm, and volta when they own the path", () => {
    expect(planProviderUpdate("gemini", "/home/me/.bun/bin/gemini", "linux")).toMatchObject({
      method: "bun",
      args: ["add", "-g", "@google/gemini-cli@latest"],
    });
    expect(planProviderUpdate("gemini", "/home/me/.local/share/pnpm/gemini", "linux").method).toBe("pnpm");
    expect(planProviderUpdate("codex", "/home/me/.volta/bin/codex", "linux").method).toBe("volta");
  });

  it("runs the bun beside the agent when bun's folder is not on PATH", () => {
    const plan = planProviderUpdate("gemini", "/home/me/.bun/bin/gemini", "linux", (path) => path.endsWith("/bun"));
    expect(plan).toMatchObject({
      method: "bun",
      command: "/home/me/.bun/bin/bun",
      display: "bun add -g @google/gemini-cli@latest",
    });
  });

  it("tells npm's links in /usr/local/bin from Homebrew's", () => {
    const npm = planProviderUpdate(
      "codex",
      "/usr/local/bin/codex",
      "darwin",
      () => false,
      () => "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
    );
    expect(npm).toMatchObject({
      method: "npm",
      args: ["install", "-g", "--prefix", "/usr/local", "@openai/codex@latest"],
    });
    const brew = planProviderUpdate(
      "codex",
      "/usr/local/bin/codex",
      "darwin",
      () => false,
      () => "/usr/local/Cellar/codex/0.58.0/bin/codex",
    );
    expect(brew.method).toBe("manual");
    expect(brew.command).toBeUndefined();
    expect(brew.display).toBe("brew upgrade codex");
  });

  it("lets Claude Code, Droid, and Devin native installs update themselves across all three OSes", () => {
    const plan = planProviderUpdate("claude-code", "C:\\Users\\me\\.local\\bin\\claude.exe", "win32");
    expect(plan).toMatchObject({ method: "self", args: ["update"], display: "claude update" });
    const devin = planProviderUpdate("devin", "/home/me/.local/bin/devin", "linux");
    expect(devin).toMatchObject({ method: "self", args: ["update"], display: "devin update" });
    expect(planProviderUpdate("droid", "C:\\Users\\me\\bin\\droid.exe", "win32")).toMatchObject({
      method: "self",
      args: ["update"],
      display: "droid update",
    });
    expect(planProviderUpdate("droid", "/Users/me/bin/droid", "darwin")).toMatchObject({
      method: "self",
      args: ["update"],
      display: "droid update",
    });
    expect(planProviderUpdate("droid", "/home/me/.local/bin/droid", "linux")).toMatchObject({
      method: "self",
      args: ["update"],
      display: "droid update",
    });
  });

  it("only shows a command for an install ZLI cannot place", () => {
    const plan = planProviderUpdate("codex", "/opt/tools/codex", "linux");
    expect(plan.method).toBe("manual");
    expect(plan.command).toBeUndefined();
    expect(plan.display).toBe("npm install -g @openai/codex@latest");
  });
});

describe("versions", () => {
  it("reads the number out of a version line", () => {
    expect(parseVersion("2.1.3 (Claude Code)")).toBe("2.1.3");
    expect(parseVersion("codex-cli 0.58.0-alpha.2")).toBe("0.58.0-alpha.2");
    expect(parseVersion("unknown")).toBeUndefined();
  });

  it("orders versions by number, a pre-release before its release", () => {
    expect(compareVersions("1.9.0", "1.10.0")).toBeLessThan(0);
    expect(compareVersions("2.0.0", "2.0.0")).toBe(0);
    expect(compareVersions("2.0.0-beta.1", "2.0.0")).toBeLessThan(0);
  });

  it("caches the registry answer", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return { ok: true, json: async () => ({ version: "9.9.9" }) };
    };
    expect(await latestNpmVersion("zli-test-pkg", fetchImpl, () => 0)).toBe("9.9.9");
    expect(await latestNpmVersion("zli-test-pkg", fetchImpl, () => 1)).toBe("9.9.9");
    expect(calls).toBe(1);
  });
});

describe("checkProviderUpdates", () => {
  it("checks OpenCode 2 against its own package instead of offering the older CLI", async () => {
    const [entry] = await checkProviderUpdates(
      [
        {
          provider: "opencode",
          displayName: "OpenCode",
          status: "found",
          path: "/home/dev/.bun/bin/opencode",
          version: "2.4.6",
        },
      ],
      { platform: "linux", latest: async (pkg) => (pkg === "@opencode/cli" ? "2.5.1" : "1.19.6") },
    );
    expect(entry).toMatchObject({ status: "behind", latest: "2.5.1", method: "self", command: "opencode upgrade" });
  });

  it("checks every ACP CLI, sharing one registry request and keeping interactive upgrades manual", async () => {
    const urls: string[] = [];
    const updates = await checkProviderUpdates(
      ACP_PROVIDERS.map(({ provider, displayName }) => ({
        provider,
        displayName,
        status: "found",
        version: "0.1.0",
        path: `/home/dev/.bun/bin/${provider}`,
      })),
      {
        platform: "linux",
        latest: async (pkg) =>
          [
            "opencode-ai",
            "@google/gemini-cli",
            "@github/copilot",
            "@moonshot-ai/kimi-code",
            "@qwen-code/qwen-code",
            "@xai-official/grok",
          ].includes(pkg)
            ? "2.0.0"
            : undefined,
        fetch: async (url) => {
          urls.push(url);
          return {
            ok: true,
            json: async () =>
              url.includes("google-antigravity/antigravity-cli")
                ? { tag_name: "v1.5.28" }
                : { agents: ["goose", "devin", "mistral-vibe"].map((id) => ({ id, version: "1.0.0" })) },
          };
        },
      },
    );
    expect(updates).toHaveLength(ACP_PROVIDERS.length);
    expect(updates.every((entry) => entry.status === "behind")).toBe(true);
    expect(urls.filter((url) => url.includes("cdn.agentclientprotocol.com"))).toHaveLength(1);
    expect(updates.find((entry) => entry.provider === "antigravity")?.latest).toBe("1.5.28");
    expect(updates.filter((entry) => !entry.canUpdate)).toMatchObject([
      { provider: "vibe", command: "vibe --check-upgrade" },
    ]);
    expect(planProviderUpdate("kimi", "/home/dev/.kimi-code/bin/kimi", "linux").display).toBe("kimi upgrade");
    expect(planProviderUpdate("grok", "/home/dev/.grok/bin/grok", "linux").display).toBe("grok update");
  });

  it("checks the Factory release but updates the standalone Droid ZLI launches", async () => {
    const [update] = await checkProviderUpdates(
      [{ provider: "droid", displayName: "Droid", status: "found", path: "C:\\bin\\droid.exe", version: "1.29.0" }],
      { platform: "win32", latest: async (pkg) => (pkg === "@factory/cli" ? "1.33.0" : undefined) },
    );
    expect(update).toMatchObject({
      status: "behind",
      latest: "1.33.0",
      command: "droid update",
      method: "self",
      canUpdate: true,
    });
  });

  it("marks an agent behind when a newer version is out, and leaves missing agents out", async () => {
    const updates = await checkProviderUpdates(
      [
        {
          provider: "codex",
          displayName: "Codex",
          status: "found",
          path: "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd",
          version: "codex-cli 0.50.0",
        },
        { provider: "gemini", displayName: "Gemini", status: "missing", reason: "Not found" },
        { provider: "goose", displayName: "Goose", status: "found", path: "/usr/bin/goose", version: "1.2.0" },
      ],
      {
        platform: "win32",
        latest: async () => "0.60.0",
        fetch: async () => {
          throw new Error("offline");
        },
      },
    );
    expect(updates).toEqual([
      expect.objectContaining({
        provider: "codex",
        current: "0.50.0",
        latest: "0.60.0",
        status: "behind",
        canUpdate: true,
      }),
      expect.objectContaining({ provider: "goose", status: "unknown", method: "self", canUpdate: true }),
    ]);
  });
});

describe("runUpdateCommand", () => {
  const fake = (code: number, text: string) => () => {
    const child = new EventEmitter() as ChildProcess;
    const stdout = new EventEmitter();
    Object.assign(child, { stdout, stderr: new EventEmitter(), kill: () => true });
    setTimeout(() => {
      stdout.emit("data", text);
      child.emit("close", code);
    }, 0);
    return child;
  };

  it("keeps what the command printed, without color codes", async () => {
    expect(await runUpdateCommand("npm", [], fake(0, "\u001b[32madded 1 package\u001b[0m"))).toEqual({
      ok: true,
      output: "added 1 package",
    });
    expect((await runUpdateCommand("npm", [], fake(1, "EACCES"))).ok).toBe(false);
  });
});
