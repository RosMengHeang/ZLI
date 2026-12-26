import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RpcRequest, TERMINAL_DAEMON_VERSION, TerminalId, WorktreeId } from "@zli-v2/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { startRuntime, takeLaunchOptions } from "./main.js";
import { SecretBox } from "./secrets/SecretBox.js";

describe("takeLaunchOptions", () => {
  it("keeps the caller signing key in the runtime and scopes each proof to one worktree and thread", () => {
    const env: NodeJS.ProcessEnv = {
      ZLI_CALLER_KEY: "test-key",
      ZLI_BROWSER_TOOL_COMMAND: "/zli",
      ZLI_BROWSER_TOOL_SCRIPT: "/browser.js",
      ZLI_BROWSER_CONTROL_FILE: "/control",
      ZLI_BROWSER_SHIM_DIR: "/bin",
    };
    const { browserTool } = takeLaunchOptions(env);
    expect(env).not.toHaveProperty("ZLI_CALLER_KEY");
    const sign = browserTool?.callerProof;
    expect(sign?.("w", "a")).toHaveLength(43);
    expect(sign?.("w", "a")).not.toBe(sign?.("w", "b"));
    expect(sign?.("w", "a")).not.toBe(sign?.("x", "a"));
  });
  it("passes the runtime token to the server and deletes it from the environment children inherit", () => {
    const env: NodeJS.ProcessEnv = {
      ZLI_DATABASE_PATH: "/tmp/zli/runtime.sqlite",
      ZLI_RUNTIME_TOKEN: "runtime-token",
      ZLI_BROWSER_USER_SETTINGS: "0",
    };

    expect(takeLaunchOptions(env)).toEqual({
      databasePath: "/tmp/zli/runtime.sqlite",
      token: "runtime-token",
      cleanUpUserSettings: false,
    });
    expect(env).not.toHaveProperty("ZLI_RUNTIME_TOKEN");
    expect(env.ZLI_DATABASE_PATH).toBe("/tmp/zli/runtime.sqlite");
  });

  it("removes the token from process.env itself", () => {
    const previous = process.env.ZLI_RUNTIME_TOKEN;
    process.env.ZLI_RUNTIME_TOKEN = "process-token";
    try {
      expect(takeLaunchOptions(process.env).token).toBe("process-token");
      expect(process.env).not.toHaveProperty("ZLI_RUNTIME_TOKEN");
    } finally {
      if (previous === undefined) delete process.env.ZLI_RUNTIME_TOKEN;
      else process.env.ZLI_RUNTIME_TOKEN = previous;
    }
  });

  it("takes the secrets sealing key out of the environment children inherit, so only this process holds it", () => {
    const env: NodeJS.ProcessEnv = {
      ZLI_DATABASE_PATH: "/tmp/zli/runtime.sqlite",
      ZLI_SECRETS_KEY: randomBytes(32).toString("base64"),
      ZLI_SECRETS_KEYCHAIN_SLOW: "1",
    };

    const options = takeLaunchOptions(env);

    expect(options.secrets).toBeInstanceOf(SecretBox);
    expect(options.keychainSlow).toBe(true);
    expect(env).not.toHaveProperty("ZLI_SECRETS_KEY");
    expect(env).not.toHaveProperty("ZLI_SECRETS_KEYCHAIN_SLOW");
    expect(JSON.stringify(options)).not.toContain("ZLI_SECRETS_KEY");
  });

  it("leaves the token out when the server was started without one", () => {
    expect(takeLaunchOptions({})).not.toHaveProperty("token");
  });
});

describe("startRuntime", () => {
  it("is ready while a restored terminal still waits for the daemon, and keeps a stop that comes before it is back", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zli-restore-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    vi.stubEnv("ZLI_TEST_PROVIDER", "mock");
    onTestFinished(() => void vi.unstubAllEnvs());
    const start = () =>
      startRuntime({
        databasePath: join(directory, "runtime.sqlite"),
        userHome: directory,
        cleanUpUserSettings: false,
      });
    const terminalId = TerminalId.parse("00000000-0000-4000-8000-0000000000f1");
    const worktreeId = WorktreeId.parse("00000000-0000-4000-8000-0000000000f2");

    const first = await start();
    const send = (command: unknown) =>
      first.engine.dispatchPromise({
        protocolVersion: 1,
        commandId: randomUUID(),
        command,
      } as unknown as RpcRequest);
    first.terminalReactor.stop();
    const { result } = await send({ type: "project.register", path: directory });
    await send({
      type: "worktree.import",
      worktreeId,
      projectId: result?.projectId,
      path: directory,
      branch: "main",
      kind: "checkout",
    });
    const created = await send({
      type: "terminal.create",
      terminalId,
      worktreeId,
      cwd: directory,
      shell: "powershell.exe",
      title: "PowerShell",
      cols: 80,
      rows: 24,
    });
    expect(created.error).toBeUndefined();
    await send({ type: "terminal.status", terminalId, status: "running" });
    expect((await first.engine.projection()).terminals).toMatchObject([{ terminalId, status: "running" }]);
    await first.close();

    // A daemon that accepts the connection and then answers a create only when told to.
    const received: string[] = [];
    const sockets = new Set<Socket>();
    let answerCreate: () => void = () => undefined;
    const daemon = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.setEncoding("utf8");
      const reply = (message: unknown) => socket.write(`${JSON.stringify(message)}\n`);
      socket.on("data", (chunk: string) => {
        for (const line of chunk.trim().split("\n")) {
          const { type } = JSON.parse(line) as { type: string };
          if (type !== "hello") received.push(type);
          if (type === "hello") reply({ type: "hello", protocolVersion: 1 });
          else if (type === "terminal.create") answerCreate = () => reply({ terminal: { pid: 4242 } });
          else if (type === "terminal.attach")
            reply({
              type: "terminal.snapshot",
              snapshot: { terminalId, chunks: [], nextSequence: 0, truncated: false },
            });
        }
      });
    });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void daemon.close());
    const address = daemon.address();
    await writeFile(
      join(directory, "runtime.sqlite.daemon.json"),
      JSON.stringify({
        protocolVersion: 1,
        daemonVersion: TERMINAL_DAEMON_VERSION,
        pid: process.pid,
        host: "127.0.0.1",
        port: typeof address === "object" && address ? address.port : 0,
        token: "daemon-token",
      }),
    );

    const second = await start();
    onTestFinished(async () => {
      for (const socket of sockets) socket.destroy();
      await second.close();
    });
    await vi.waitFor(() => expect(received).toEqual(["terminal.create"]));
    const stopped = await second.engine.dispatchPromise({
      protocolVersion: 1,
      commandId: randomUUID(),
      command: { type: "terminal.stop", terminalId },
    } as unknown as RpcRequest);
    expect(stopped.error).toBeUndefined();
    expect((await second.engine.projection()).terminals[0]?.status).not.toBe("failed");

    answerCreate();
    await vi.waitFor(() => expect(received).toEqual(["terminal.create", "terminal.attach", "terminal.stop"]));
    expect((await second.engine.projection()).terminals[0]?.errorMessage).toBeUndefined();
  });
});
