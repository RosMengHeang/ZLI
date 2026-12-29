import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  isLoopbackUrl,
  type LauncherDeps,
  LauncherError,
  type OwnsRuntimeDeps,
  ownsRuntime,
  RemoteLauncher,
  remotePaths,
} from "./RemoteLauncher.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(overrides: Partial<LauncherDeps> = {}, serverArgs?: readonly string[]) {
  const dir = await mkdtemp(join(tmpdir(), "zli-remote-launcher-"));
  dirs.push(dir);
  const paths = remotePaths({ ZLI_REMOTE_HOME: join(dir, "home") }, dir);
  const alive = new Set<number>();
  const spawned: { env: NodeJS.ProcessEnv; serverEntry: string; serverArgs: readonly string[] }[] = [];
  const kills: [number, string][] = [];
  const deps: Partial<LauncherDeps> = {
    async spawnRuntime({ env, serverEntry, serverArgs }) {
      spawned.push({ env, serverEntry, serverArgs });
      const pid = 4000 + spawned.length;
      alive.add(pid);
      // The runtime writes its descriptor once it listens.
      await writeFile(
        env.ZLI_RUNTIME_DESCRIPTOR_PATH as string,
        JSON.stringify({ url: "ws://127.0.0.1:45678/rpc", token: env.ZLI_RUNTIME_TOKEN }),
      );
      return { pid };
    },
    isAlive: (pid) => alive.has(pid),
    ownsRuntime: async (pid, token) => alive.has(pid) && spawned[pid - 4001]?.env.ZLI_RUNTIME_TOKEN === token,
    probe: async () => true,
    kill: (pid, signal) => {
      kills.push([pid, signal]);
      alive.delete(pid);
    },
    sleep: async () => undefined,
    ...overrides,
  };
  const launcher = new RemoteLauncher(paths, {
    serverEntry: "/opt/zli/server-entry.js",
    ...(serverArgs ? { serverArgs } : {}),
    env: {},
    deps,
  });
  return { launcher, paths, alive, spawned, kills };
}

describe("RemoteLauncher", () => {
  it("reports stopped before anything started", async () => {
    const { launcher } = await fixture();
    await expect(launcher.status()).resolves.toEqual({ zliRemote: 1, state: "stopped" });
  });

  it("starts one detached runtime, keeps the token on the host, and reuses it on the next start", async () => {
    const { launcher, paths, spawned } = await fixture();
    const started = await launcher.start();
    expect(started).toMatchObject({ zliRemote: 1, state: "running" });
    expect(JSON.stringify(started)).not.toContain(spawned[0]?.env.ZLI_RUNTIME_TOKEN as string);
    const env = spawned[0]?.env ?? {};
    expect(env.ZLI_REMOTE_MACHINE).toBe("1");
    expect(env.ZLI_BROWSER_USER_SETTINGS).toBe("0");
    expect(env.ZLI_SECRETS_KEYCHAIN_SLOW).toBe("1");
    expect(env.ZLI_RUNTIME_STOP_ON_STDIN_END).toBeUndefined();
    expect(env.ZLI_DATABASE_PATH).toBe(paths.databasePath);

    const again = await launcher.start();
    expect(spawned).toHaveLength(1);
    expect(again.environmentId).toBe(started.environmentId);
    if (process.platform !== "win32") {
      expect((await stat(paths.statePath)).mode & 0o777).toBe(0o600);
      expect((await stat(paths.home)).mode & 0o777).toBe(0o700);
    }
  });

  it("starts the runtime as a role of zli-host.js when given its arguments", async () => {
    const plain = await fixture();
    await plain.launcher.start();
    expect(plain.spawned[0]).toMatchObject({ serverEntry: "/opt/zli/server-entry.js", serverArgs: [] });

    const bundled = await fixture({}, ["__runtime"]);
    await bundled.launcher.start();
    expect(bundled.spawned[0]?.serverArgs).toEqual(["__runtime"]);
  });

  it("keeps the same environment id across restarts, so the desktop recognizes the host", async () => {
    const { launcher, spawned } = await fixture();
    const first = await launcher.start();
    await launcher.stop();
    await expect(launcher.status()).resolves.toMatchObject({ state: "stopped" });
    const second = await launcher.start();
    expect(spawned).toHaveLength(2);
    expect(second.environmentId).toBe(first.environmentId);
  });

  it("stops with SIGTERM and forgets the runtime", async () => {
    const { launcher, paths, kills } = await fixture();
    await launcher.start();
    await launcher.stop();
    expect(kills).toEqual([[4001, "SIGTERM"]]);
    await expect(readFile(paths.statePath, "utf8")).rejects.toThrow();
  });

  it("stops the terminals too, which outlive the runtime in a process of their own", async () => {
    const { launcher, paths, kills } = await fixture();
    await launcher.start();
    const asked: string[] = [];
    const daemon = createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (line: string) => {
        const request = JSON.parse(line) as { type: string; token?: string };
        asked.push(request.type === "hello" ? `hello ${request.token} after ${kills.length} kill` : request.type);
        if (request.type === "hello") socket.write(`${JSON.stringify({ type: "hello", protocolVersion: 1 })}\n`);
        else socket.end(`${JSON.stringify({ type: "result", accepted: true })}\n`);
      });
    });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = daemon.address() as { port: number };
      const endpoint = {
        protocolVersion: 1,
        daemonVersion: "1",
        pid: 999_999_999,
        host: "127.0.0.1",
        port,
        token: "t",
      };
      await writeFile(`${paths.databasePath}.daemon.json`, JSON.stringify(endpoint));
      await launcher.stop();
      // After the runtime, which would start another one for its terminals.
      expect(asked).toEqual(["hello t after 1 kill", "shutdown"]);
    } finally {
      await new Promise((resolve) => daemon.close(resolve));
    }
  });

  it("reports stopped when the recorded process is gone", async () => {
    const { launcher, alive } = await fixture();
    await launcher.start();
    alive.clear();
    await expect(launcher.status()).resolves.toMatchObject({ state: "stopped" });
  });

  it("never signals the new owner of a reused runtime PID", async () => {
    const { launcher, kills } = await fixture({ ownsRuntime: async () => false });
    await launcher.start();
    await launcher.stop();
    expect(kills).toEqual([]);
  });

  it("keeps host log contents off the SSH error channel when startup fails", async () => {
    const { launcher, paths } = await fixture({
      async spawnRuntime() {
        await writeFile(paths.logPath, "Error: node-pty is missing\n");
        return { pid: 9 };
      },
      isAlive: () => false,
    });
    await expect(launcher.start()).rejects.toThrow(
      /^The runtime exited while starting\. Check runtime\.log on the host\.$/u,
    );
  });
});

describe("isLoopbackUrl", () => {
  it("only trusts the loopback WebSocket address", () => {
    expect(isLoopbackUrl("ws://127.0.0.1:1234/rpc")).toBe(true);
    expect(isLoopbackUrl("ws://0.0.0.0:1234/rpc")).toBe(false);
    expect(isLoopbackUrl("ws://10.0.0.2:1234/rpc")).toBe(false);
    expect(isLoopbackUrl("http://127.0.0.1:1234")).toBe(false);
  });
});

describe("ownsRuntime", () => {
  const token = "ab".repeat(32);
  const mac = (ps: OwnsRuntimeDeps["ps"]): OwnsRuntimeDeps => ({
    platform: "darwin",
    readFile: async () => {
      throw new Error("macOS has no /proc");
    },
    ps,
  });
  const linux = (readFile: OwnsRuntimeDeps["readFile"]): OwnsRuntimeDeps => ({
    platform: "linux",
    readFile,
    ps: async () => {
      throw new Error("Linux reads /proc");
    },
  });
  const failing = (code: string) => async () => {
    throw Object.assign(new Error(code), { code });
  };

  it("accepts on macOS only the process whose environment holds the whole token", async () => {
    const command = "/usr/local/bin/node /opt/zli/server-entry.js HOME=/Users/a b";
    const asks = (output: string) =>
      ownsRuntime(
        42,
        token,
        mac(async () => output),
      );
    await expect(asks(`${command} ZLI_RUNTIME_TOKEN=${token} PATH=/bin\n`)).resolves.toBe(true);
    await expect(asks(`${command} ZLI_RUNTIME_TOKEN=${"cd".repeat(32)}\n`)).resolves.toBe(false);
    await expect(asks(`${command} ZLI_RUNTIME_TOKEN=${token}00\n`)).resolves.toBe(false);
    await expect(asks(`${command} OLD_ZLI_RUNTIME_TOKEN=${token}\n`)).resolves.toBe(false);
    // Another user's process shows its command only, and a process that is gone shows nothing.
    await expect(asks("/sbin/launchd\n")).resolves.toBe(false);
    await expect(asks("")).resolves.toBe(false);
  });

  it("refuses to guess when the process cannot be read", async () => {
    await expect(ownsRuntime(42, token, mac(failing("EPERM")))).rejects.toThrow(LauncherError);
    await expect(ownsRuntime(42, token, linux(failing("EACCES")))).rejects.toThrow(LauncherError);
  });

  it("reads /proc on Linux", async () => {
    const environ = `HOME=/home/a\0ZLI_RUNTIME_TOKEN=${token}\0`;
    await expect(
      ownsRuntime(
        42,
        token,
        linux(async () => environ),
      ),
    ).resolves.toBe(true);
    await expect(
      ownsRuntime(
        42,
        "other",
        linux(async () => environ),
      ),
    ).resolves.toBe(false);
    await expect(ownsRuntime(42, token, linux(failing("ENOENT")))).resolves.toBe(false);
  });

  it.skipIf(process.platform === "win32")("recognizes a real process that cleared its token", async () => {
    const script = "delete process.env.ZLI_RUNTIME_TOKEN; console.log('up'); setInterval(() => {}, 1000)";
    const child = spawn(process.execPath, ["-e", script], {
      env: { ...process.env, ZLI_RUNTIME_TOKEN: token },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const pid = child.pid as number;
    try {
      await new Promise((resolve) => child.stdout.once("data", resolve));
      await expect(ownsRuntime(pid, token)).resolves.toBe(true);
      await expect(ownsRuntime(pid, "cd".repeat(32))).resolves.toBe(false);
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    await expect(ownsRuntime(pid, token)).resolves.toBe(false);
  });
});
