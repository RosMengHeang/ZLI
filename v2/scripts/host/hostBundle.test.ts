import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bundles } from "../bundles.mjs";

const run = promisify(execFile);

let dir: string;
let hostFile: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "zli-host-bundle-"));
  hostFile = join(dir, "zli-host.js");
  const host = bundles.find((bundle) => String(bundle.outfile).endsWith("zli-host.js"));
  if (!host) throw new Error("bundles.mjs has no zli-host.js bundle.");
  await build({ ...host, outfile: hostFile, logLevel: "error" });
}, 60_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function host(args: string[]) {
  try {
    const { stdout, stderr } = await run(process.execPath, [hostFile, ...args], {
      env: { ...process.env, ZLI_REMOTE_HOME: join(dir, "home") },
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

describe("zli-host.js", () => {
  it("runs only the launcher when given a launcher verb", async () => {
    await expect(host([])).resolves.toMatchObject({ code: 2, stderr: expect.stringContaining("Usage: zli-remote") });
    const status = await host(["status"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toEqual({ zliRemote: 1, state: "stopped" });
  });

  it("runs the terminal daemon for its role, which refuses to start without its token", async () => {
    const daemon = await host(["__daemon"]);
    expect(daemon.code).toBe(1);
    expect(daemon.stderr).toContain("Terminal daemon environment is incomplete.");
    expect(daemon.stderr).not.toContain("Usage: zli-remote");
  });
});
