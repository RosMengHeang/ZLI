import { describe, expect, it, onTestFinished, vi } from "vitest";

import { EnvironmentProcess } from "./EnvironmentProcess.js";

describe("EnvironmentProcess", () => {
  it("waits for the authenticated server descriptor and ignores unrelated stdout", async () => {
    let output: ((chunk: string) => void) | undefined;
    let killed = false;
    const process = new EnvironmentProcess({
      serverEntryPath: "server.js",
      databasePath: "runtime.sqlite",
      launcher: () => ({
        stdout: {
          on: (_event: "data", listener: (chunk: string) => void) => {
            output = listener;
          },
        },
        stderr: { on: () => undefined },
        once: () => undefined,
        kill: () => {
          killed = true;
        },
      }),
      timeoutMs: 500,
    });
    const started = process.start();
    output?.("diagnostic\n");
    output?.('{"url":"ws://127.0.0.1:4321/rpc","token":"secret"}\n');
    await expect(started).resolves.toEqual({ url: "ws://127.0.0.1:4321/rpc", token: "secret" });
    process.stop();
    expect(killed).toBe(true);
  });

  it("gives a slow but live server a minute, and says which step a server that never got ready was on", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const launch = () => {
      let output: ((chunk: string) => void) | undefined;
      const kill = vi.fn();
      const environment = new EnvironmentProcess({
        serverEntryPath: "server.js",
        databasePath: "runtime.sqlite",
        launcher: () => ({
          stdout: {
            on: (_event: "data", listener: (chunk: string) => void) => {
              output = listener;
            },
          },
          stderr: { on: () => undefined },
          once: () => undefined,
          kill,
        }),
      });
      return { environment, kill, print: (line: string) => output?.(`${line}\n`) };
    };

    const slow = launch();
    const started = slow.environment.start();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(slow.kill).not.toHaveBeenCalled();
    slow.print('{"url":"ws://127.0.0.1:4321/rpc","token":"secret"}');
    await expect(started).resolves.toMatchObject({ token: "secret" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(slow.kill).not.toHaveBeenCalled();

    const stuck = launch();
    const failed = expect(stuck.environment.start()).rejects.toThrow(
      "Timed out waiting for the ZLI environment server. It was still loading accounts.",
    );
    stuck.print('{"startup":"opening the database"}');
    stuck.print('{"startup":"loading accounts"}');
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;
    expect(stuck.kill).toHaveBeenCalledOnce();
  });

  it("recreates the environment after a server exit while keeping its runtime token", async () => {
    let output: ((chunk: string) => void) | undefined;
    let close: ((code?: number) => void) | undefined;
    let launches = 0;
    const process = new EnvironmentProcess({
      serverEntryPath: "server.js",
      databasePath: "runtime.sqlite",
      launcher: () => {
        launches += 1;
        return {
          stdout: {
            on: (_event: "data", listener: (chunk: string) => void) => {
              output = listener;
            },
          },
          stderr: { on: () => undefined },
          once: (event: "error" | "close", listener: (...args: unknown[]) => void) => {
            if (event === "close") close = listener as (code?: number) => void;
          },
          kill: () => undefined,
        };
      },
      timeoutMs: 500,
    });

    const first = process.start();
    output?.('{"url":"ws://127.0.0.1:4321/rpc","token":"secret"}\n');
    await expect(first).resolves.toEqual({ url: "ws://127.0.0.1:4321/rpc", token: "secret" });
    close?.(1);

    const second = process.start();
    output?.('{"url":"ws://127.0.0.1:4322/rpc","token":"secret"}\n');
    await expect(second).resolves.toEqual({ url: "ws://127.0.0.1:4322/rpc", token: "secret" });
    expect(launches).toBe(2);
    process.stop();
  });

  it("waits for the environment child to close during an awaited stop", async () => {
    let output: ((chunk: string) => void) | undefined;
    const closeListeners: Array<(...args: unknown[]) => void> = [];
    let killed = false;
    const process = new EnvironmentProcess({
      serverEntryPath: "server.js",
      databasePath: "runtime.sqlite",
      launcher: () => ({
        stdout: {
          on: (_event: "data", listener: (chunk: string) => void) => {
            output = listener;
          },
        },
        stderr: { on: () => undefined },
        once: (event: "error" | "close", listener: (...args: unknown[]) => void) => {
          if (event === "close") closeListeners.push(listener);
        },
        kill: () => {
          killed = true;
        },
      }),
    });
    const started = process.start();
    output?.('{"url":"ws://127.0.0.1:4321/rpc","token":"secret"}\n');
    await started;
    let stopped = false;

    const stopping = process.stopAndWait().then(() => {
      stopped = true;
    });
    await Promise.resolve();

    expect(killed).toBe(true);
    expect(stopped).toBe(false);
    for (const listener of closeListeners) listener(0);
    await stopping;
    expect(stopped).toBe(true);
  });

  it("ends the server's stdin to stop it, and kills it only if it does not exit in time", async () => {
    const launch = (options: { closesOnEnd: boolean }) => {
      let output: ((chunk: string) => void) | undefined;
      const closeListeners: Array<(...args: unknown[]) => void> = [];
      const events: string[] = [];
      const close = () => {
        for (const listener of closeListeners) listener(0);
      };
      const environment = new EnvironmentProcess({
        serverEntryPath: "server.js",
        databasePath: "runtime.sqlite",
        launcher: () => ({
          stdin: {
            end: () => {
              events.push("stdin-end");
              if (options.closesOnEnd) close();
            },
          },
          stdout: {
            on: (_event: "data", listener: (chunk: string) => void) => {
              output = listener;
            },
          },
          stderr: { on: () => undefined },
          once: (event: "error" | "close", listener: (...args: unknown[]) => void) => {
            if (event === "close") closeListeners.push(listener);
          },
          kill: () => {
            events.push("kill");
            close();
          },
        }),
      });
      return { environment, events, ready: () => output?.('{"url":"ws://127.0.0.1:4321/rpc","token":"secret"}\n') };
    };

    const graceful = launch({ closesOnEnd: true });
    const first = graceful.environment.start();
    graceful.ready();
    await first;
    await graceful.environment.shutdown(1_000);
    expect(graceful.events).toEqual(["stdin-end"]);

    const stuck = launch({ closesOnEnd: false });
    const second = stuck.environment.start();
    stuck.ready();
    await second;
    await stuck.environment.shutdown(20);
    expect(stuck.events).toEqual(["stdin-end", "kill"]);
  });
  it("builds the extra environment again for each server it starts, and reports each exit", async () => {
    const seen: (string | undefined)[] = [];
    const closers: (() => void)[] = [];
    let exits = 0;
    let made = 0;
    const process = new EnvironmentProcess({
      serverEntryPath: "server.js",
      databasePath: "runtime.sqlite",
      extraEnv: () => ({ HANDOFF: `file-${++made}` }),
      onExit: () => {
        exits += 1;
      },
      launcher: (input) => {
        seen.push(input.extraEnv?.HANDOFF);
        let output: ((chunk: string) => void) | undefined;
        queueMicrotask(() => output?.('{"url":"ws://127.0.0.1:1/rpc","token":"t"}\n'));
        return {
          stdout: {
            on: (_event: "data", listener: (chunk: string) => void) => {
              output = listener;
            },
          },
          stderr: { on: () => undefined },
          once: (event: "error" | "close", listener: (...args: unknown[]) => void) => {
            if (event === "close") closers.push(() => listener(0));
          },
          kill: () => undefined,
        };
      },
      timeoutMs: 500,
    });
    await process.start();
    closers.shift()?.();
    await process.start();
    expect(seen).toEqual(["file-1", "file-2"]);
    expect(exits).toBe(1);
  });
  it("tries again on the next start when preparing a server's start throws", async () => {
    let calls = 0;
    const process = new EnvironmentProcess({
      serverEntryPath: "server.js",
      databasePath: "runtime.sqlite",
      extraEnv: () => {
        calls += 1;
        if (calls === 1) throw new Error("ENOSPC");
        return {};
      },
      launcher: () => {
        let output: ((chunk: string) => void) | undefined;
        queueMicrotask(() => output?.('{"url":"ws://127.0.0.1:1/rpc","token":"t"}\n'));
        return {
          stdout: {
            on: (_event: "data", listener: (chunk: string) => void) => {
              output = listener;
            },
          },
          stderr: { on: () => undefined },
          once: () => undefined,
          kill: () => undefined,
        };
      },
      timeoutMs: 500,
    });
    await expect(process.start()).rejects.toThrow("ENOSPC");
    await expect(process.start()).resolves.toEqual({ url: "ws://127.0.0.1:1/rpc", token: "t" });
  });
});
