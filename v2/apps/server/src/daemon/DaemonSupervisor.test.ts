import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DaemonConnection, type DaemonEndpoint, DaemonSupervisor } from "./DaemonSupervisor.js";

const servers: Server[] = [];
const directories: string[] = [];

async function makeDaemon(
  endpointPath: string,
  token: string,
  protocolVersion = 1,
  daemonVersion = "test-daemon",
  pid = process.pid,
  onShutdown?: (socket: Socket) => void,
): Promise<DaemonEndpoint> {
  const server = createServer((socket) => {
    let input = "";
    socket.on("data", (chunk) => {
      input += chunk.toString("utf8");
      const newline = input.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(input.slice(0, newline)) as { type: string; token?: string; protocolVersion?: number };
      input = input.slice(newline + 1);
      if (request.type === "shutdown" && onShutdown) return onShutdown(socket);
      if (request.type === "hello" && request.token === token && request.protocolVersion === protocolVersion) {
        socket.write(`${JSON.stringify({ type: "hello", protocolVersion })}\n`);
      } else {
        socket.write(`${JSON.stringify({ type: "error", message: "unauthorized" })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  const endpoint: DaemonEndpoint = {
    protocolVersion,
    daemonVersion,
    pid,
    host: "127.0.0.1",
    port: address.port,
    token,
  };
  await writeFile(endpointPath, JSON.stringify(endpoint), "utf8");
  return endpoint;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("DaemonSupervisor", () => {
  it.each(["silent", "closed"])("rejects a %s daemon handshake without hanging startup", async (behavior) => {
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("data", () => {
        if (behavior === "closed") socket.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing TCP address");
    const supervisor = new DaemonSupervisor({ endpointPath: "unused" });
    await expect(
      supervisor.connect({
        host: "127.0.0.1",
        port: address.port,
        pid: process.pid,
        token: "test",
        protocolVersion: 1,
        daemonVersion: "test-daemon",
      }),
    ).rejects.toThrow();
  });

  it("shares one cold launch across simultaneous terminal restores and rechecks after exit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zli-daemon-test-"));
    directories.push(directory);
    const endpointPath = join(directory, "daemon.json");
    let launches = 0;
    const supervisor = new DaemonSupervisor({
      endpointPath,
      daemonVersion: "test-daemon",
      launch: async ({ token }) => {
        launches++;
        return makeDaemon(endpointPath, token);
      },
    });
    const endpoints = await Promise.all(Array.from({ length: 10 }, () => supervisor.ensure()));
    expect(launches).toBe(1);
    expect(new Set(endpoints.map((endpoint) => endpoint.port)).size).toBe(1);
    const server = servers.pop();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await supervisor.ensure();
    expect(launches).toBe(2);
  });

  it("notifies terminal clients when a daemon socket disconnects", async () => {
    const server = createServer((socket) => socket.once("data", () => socket.end()));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    const socket = createConnection({ host: "127.0.0.1", port: address.port });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const connection = new DaemonConnection(socket);
    const closed = new Promise<void>((resolve) => connection.onClose(resolve));

    await expect(connection.request({ type: "terminal.list" })).rejects.toThrow("Terminal daemon connection closed.");
    await expect(closed).resolves.toBeUndefined();
  });

  it("routes terminal stream frames without consuming a pending request response", async () => {
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", () => {
        socket.write(`${JSON.stringify({ type: "terminal", message: { kind: "chunk" } })}\n`);
        socket.write(`${JSON.stringify({ type: "result", accepted: true })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    const socket = createConnection({ host: "127.0.0.1", port: address.port });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const connection = new DaemonConnection(socket);
    const messages: unknown[] = [];
    connection.onMessage((message) => messages.push(message));

    await expect(connection.request({ type: "terminal.write" })).resolves.toEqual({ type: "result", accepted: true });
    expect(messages).toEqual([{ type: "terminal", message: { kind: "chunk" } }]);
    connection.close();
  });

  it("adopts a compatible daemon endpoint and authenticates it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zli-daemon-test-"));
    directories.push(directory);
    const endpointPath = join(directory, "daemon.json");
    const endpoint = await makeDaemon(endpointPath, "adopt-token");
    let launchCount = 0;
    const supervisor = new DaemonSupervisor({
      endpointPath,
      daemonVersion: "test-daemon",
      launch: async () => {
        launchCount += 1;
        return { pid: endpoint.pid };
      },
    });

    await expect(supervisor.ensure()).resolves.toEqual(endpoint);
    expect(launchCount).toBe(0);
    expect(JSON.parse(await readFile(endpointPath, "utf8"))).toMatchObject({ token: "adopt-token" });
  });

  it("relaunches when the persisted endpoint is incompatible", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zli-daemon-test-"));
    directories.push(directory);
    const endpointPath = join(directory, "daemon.json");
    await makeDaemon(endpointPath, "old-token", 0);
    let launchCount = 0;
    const supervisor = new DaemonSupervisor({
      endpointPath,
      daemonVersion: "test-daemon",
      launch: async ({ token }) => {
        launchCount += 1;
        return makeDaemon(endpointPath, token);
      },
      waitTimeoutMs: 500,
    });

    const endpoint = await supervisor.ensure();
    expect(launchCount).toBe(1);
    expect(endpoint.protocolVersion).toBe(1);
    expect(endpoint.token).not.toBe("old-token");
  });

  it("stops a live daemon from another build instead of adopting it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zli-daemon-test-"));
    directories.push(directory);
    const endpointPath = join(directory, "daemon.json");
    await makeDaemon(endpointPath, "old-token", 1, "test-daemon/1", 4242);
    const stopped: number[] = [];
    const supervisor = new DaemonSupervisor({
      endpointPath,
      daemonVersion: "test-daemon/2",
      launch: async ({ token }) => makeDaemon(endpointPath, token, 1, "test-daemon/2"),
      stopProcess: (pid) => stopped.push(pid),
      waitTimeoutMs: 500,
    });

    const endpoint = await supervisor.ensure();
    expect(stopped).toEqual([4242]);
    expect(endpoint.daemonVersion).toBe("test-daemon/2");
    expect(endpoint.token).not.toBe("old-token");
  });

  it("leaves a stale endpoint's pid alone when nothing answers on its port", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zli-daemon-test-"));
    directories.push(directory);
    const endpointPath = join(directory, "daemon.json");
    const stale = await makeDaemon(endpointPath, "old-token", 1, "test-daemon/1", 4242);
    const server = servers.pop();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    const stopped: number[] = [];
    const supervisor = new DaemonSupervisor({
      endpointPath,
      daemonVersion: "test-daemon/2",
      launch: async ({ token }) => makeDaemon(endpointPath, token, 1, "test-daemon/2"),
      stopProcess: (pid) => stopped.push(pid),
      waitTimeoutMs: 500,
    });

    await expect(supervisor.ensure()).resolves.toMatchObject({ daemonVersion: "test-daemon/2" });
    expect(stopped).toEqual([]);
    expect(stale.pid).toBe(4242);
  });

  describe("shutdown", () => {
    const fixture = async (onShutdown: (socket: Socket) => void) => {
      const directory = await mkdtemp(join(tmpdir(), "zli-daemon-test-"));
      directories.push(directory);
      const endpointPath = join(directory, "daemon.json");
      const endpoint = await makeDaemon(endpointPath, "token", 1, "test-daemon", 4242, onShutdown);
      const stopped: number[] = [];
      const supervisor = new DaemonSupervisor({ endpointPath, stopProcess: (pid) => stopped.push(pid) });
      return { supervisor, stopped, endpoint, endpointPath };
    };

    it("lets a daemon that agrees end by itself", async () => {
      const { supervisor, stopped } = await fixture((socket) => {
        socket.write(`${JSON.stringify({ type: "result", accepted: true })}\n`);
        setTimeout(() => socket.end(), 20);
      });
      await supervisor.shutdown();
      expect(stopped).toEqual([]);
    });

    it("stops the process of a daemon that refuses, never answers, or agrees and stays", async () => {
      const refuses = await fixture((socket) => {
        socket.write(`${JSON.stringify({ type: "error", message: "unsupported-request" })}\n`);
      });
      await refuses.supervisor.shutdown();
      expect(refuses.stopped).toEqual([4242]);

      const silent = await fixture(() => undefined);
      await silent.supervisor.shutdown(50);
      expect(silent.stopped).toEqual([4242]);

      const stays = await fixture((socket) => {
        socket.write(`${JSON.stringify({ type: "result", accepted: true })}\n`);
      });
      await stays.supervisor.shutdown(50);
      expect(stays.stopped).toEqual([4242]);
    });

    it("stops nothing when the saved token is not the daemon's, or none was started", async () => {
      const { supervisor, stopped, endpoint, endpointPath } = await fixture(() => undefined);
      await writeFile(endpointPath, JSON.stringify({ ...endpoint, token: "stale" }));
      await supervisor.shutdown(50);
      await rm(endpointPath);
      await supervisor.shutdown(50);
      expect(stopped).toEqual([]);
    });
  });
});
