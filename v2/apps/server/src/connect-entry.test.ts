import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

let folder = "";
let script = "";

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "zli-connect-"));
  script = join(folder, "zli-connect.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./connect-entry.ts", import.meta.url))],
    outfile: script,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
    external: ["@cursor/sdk"],
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  });
});

afterAll(() => rm(folder, { recursive: true, force: true }));

// Agents that ZLI starts have settings of their own under these names, and the tests may run in one.
const outside = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^ZLI_(?:MCP|CONNECT)_/u.test(name)),
);

function connect(args: string[], env: Record<string, string>): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [script, ...args], { env: { ...outside, ...env } }, (_e, stdout, stderr) =>
      resolve({ stdout, stderr }),
    );
    child.stdin?.end();
  });
}

it("starts a local server from its environment variable and keeps other servers' settings from it", async () => {
  const report = "console.log(JSON.stringify({ token: process.env.TOKEN, names: Object.keys(process.env) }))";
  const { stdout } = await connect(["stdio", "--name", "github", "--spec-env", "ZLI_MCP_SPEC_0"], {
    ZLI_MCP_SPEC_0: JSON.stringify({ command: process.execPath, args: ["-e", report], env: { TOKEN: "t" } }),
    ZLI_MCP_SPEC_1: JSON.stringify({ command: "other", args: [], env: { OTHER: "secret" } }),
    ZLI_MCP_HEADER_2: "secret",
    ZLI_CONNECT_SIGN_IN_linear: "secret",
    ZLI_CONNECT_HEADERS: "secret",
  });
  const seen = JSON.parse(stdout) as { token: string; names: string[] };
  expect(seen.token).toBe("t");
  expect(seen.names.filter((name) => /^ZLI_(?:MCP|CONNECT)_/u.test(name))).toEqual([]);
});

it.skipIf(process.platform === "win32")(
  "keeps its server in the agent's process group, so both end together",
  async () => {
    // Reports its id and then ignores that its input closed, as some servers do.
    const server = "console.log(process.pid); setInterval(() => {}, 1000)";
    const relay = spawn(process.execPath, [script, "stdio", "--name", "github", "--spec-env", "ZLI_MCP_SPEC_0"], {
      env: {
        ...process.env,
        ZLI_MCP_SPEC_0: JSON.stringify({ command: process.execPath, args: ["-e", server], env: {} }),
      },
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    });
    const pid = Number(await new Promise((resolve) => relay.stdout.once("data", resolve)));
    onTestFinished(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone, as it should be.
      }
    });
    process.kill(-(relay.pid ?? Number.NaN), "SIGHUP");
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u), 3_000);
  },
);

it("does not print a broken value", async () => {
  const { stderr } = await connect(["stdio", "--name", "github", "--spec-env", "ZLI_MCP_SPEC_0"], {
    ZLI_MCP_SPEC_0: "secret-value",
  });
  expect(stderr).toContain("The server settings for github in ZLI_MCP_SPEC_0 are not valid.");
  expect(stderr).not.toContain("secret-value");
});
