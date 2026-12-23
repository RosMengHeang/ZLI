import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  type ProcessHost,
  parseProcesses,
  processTreesStopped,
  type RunningProcess,
  stopTree,
  windowsTreesStopped,
} from "./processTree.js";
import { spawnCli } from "./spawnCommand.js";

type Call = [pid: number, signal: string];

/** A machine with `processes`, where the ones in `stubborn` end only on SIGKILL. `groups` maps an id to its group. */
function machine(groups: Record<number, number>, stubborn: number[] = [], overrides: Partial<ProcessHost> = {}) {
  const alive = new Map(Object.entries(groups).map(([pid, group]) => [Number(pid), group]));
  const calls: Call[] = [];
  let listed: RunningProcess[] = [];
  const host: ProcessHost = {
    platform: "linux",
    signal: (pid, signal) => {
      const hit = [...alive].filter(([id, group]) => (pid < 0 ? group === -pid : id === pid)).map(([id]) => id);
      if (hit.length === 0) throw new Error("ESRCH");
      if (signal === 0) return;
      calls.push([pid, signal]);
      for (const id of hit) if (signal === "SIGKILL" || !stubborn.includes(id)) alive.delete(id);
    },
    list: async () => listed,
    taskkill: async () => true,
    taskkillNow: () => undefined,
    graceMs: 60,
    ...overrides,
  };
  return { host, calls, alive, setList: (processes: RunningProcess[]) => (listed = processes) };
}

const running = (pid: number) => ({ pid, exitCode: null, signalCode: null });
const unused = () => {
  throw new Error("The leader is not signalled on its own.");
};

describe("stopTree", () => {
  it("lists the tree, then asks the group to stop, and does nothing more once it is gone", async () => {
    const order: string[] = [];
    const { host, calls } = machine({ 500: 500, 501: 500 });
    const list = async () => {
      // An agent that ends at once would take what leads to its detached commands with it.
      order.push(calls.length === 0 ? "listed first" : "listed too late");
      return [];
    };
    expect(stopTree(running(500), unused, {}, { ...host, list })).toBe(true);
    await processTreesStopped();
    expect(order).toEqual(["listed first"]);
    expect(calls).toEqual([[-500, "SIGTERM"]]);
  });

  it("asks commands that moved to another group too, and kills what ignored that", async () => {
    const { host, calls, alive, setList } = machine({ 510: 510, 511: 510, 512: 512, 900: 900 }, [511, 512]);
    setList([
      // The leader, a shim, was gone before the list was made, so its child has init as its parent.
      { pid: 511, parent: 1, group: 510, started: "b" },
      { pid: 512, parent: 511, group: 512, started: "c" },
      { pid: 900, parent: 1, group: 900, started: "d" },
    ]);
    stopTree(running(510), unused, {}, host);
    await processTreesStopped();
    expect(calls).toEqual([
      [-510, "SIGTERM"],
      [512, "SIGTERM"],
      [-510, "SIGKILL"],
      [512, "SIGKILL"],
    ]);
    expect([...alive.keys()]).toEqual([900]);
  });

  it("leaves a process and a group that were given the ids of ones that ended", async () => {
    const { host, calls, alive, setList } = machine({ 520: 520, 521: 521 }, [521]);
    setList([
      { pid: 520, parent: 1, group: 520, started: "leader" },
      { pid: 521, parent: 520, group: 521, started: "before" },
    ]);
    stopTree(running(520), unused, {}, host);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    alive.set(777, 520);
    setList([{ pid: 521, parent: 1, group: 521, started: "after" }]);
    await processTreesStopped();
    expect(calls).toEqual([
      [-520, "SIGTERM"],
      [521, "SIGTERM"],
    ]);
  });

  it("does not signal a group that ended while the tree was listed, once its id is another's", async () => {
    let listed = (_processes: RunningProcess[]): void => undefined;
    const { host, calls, alive } = machine({ 550: 550 }, [], {
      list: () =>
        new Promise((resolve) => {
          listed = resolve;
        }),
    });
    stopTree(running(550), unused, {}, host);
    alive.clear();
    await new Promise((resolve) => setTimeout(resolve, 120));
    alive.set(777, 550);
    listed([]);
    await processTreesStopped();
    expect(calls).toEqual([]);
  });

  it("kills commands it already knows moved out too, when there is no time left to wait", async () => {
    const { host, calls, setList } = machine({ 560: 560, 561: 561 }, [560, 561]);
    setList([
      { pid: 560, parent: 1, group: 560, started: "a" },
      { pid: 561, parent: 560, group: 561, started: "b" },
    ]);
    stopTree(running(560), unused, {}, host);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    stopTree(running(560), unused, { force: true }, host);
    expect(calls.slice(2)).toEqual([
      [-560, "SIGKILL"],
      [561, "SIGKILL"],
    ]);
    await processTreesStopped();
  });

  it("signals nothing for a leader that ended, never started, or has an id that means more than one tree", () => {
    const { host, calls } = machine({ 530: 530, 0: 0, 1: 1 });
    expect(stopTree({ pid: 530, exitCode: 0, signalCode: null }, unused, {}, host)).toBe(false);
    expect(stopTree({ pid: 530, exitCode: null, signalCode: "SIGTERM" }, unused, { force: true }, host)).toBe(false);
    expect(stopTree({ pid: undefined, exitCode: null, signalCode: null }, () => false, {}, host)).toBe(false);
    expect(stopTree(running(0), unused, {}, host)).toBe(false);
    expect(stopTree(running(1), unused, { force: true }, host)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("ends the whole tree with taskkill on Windows without blocking, and the process alone if that fails", async () => {
    const asked: number[] = [];
    let finish = (_ended: boolean): void => undefined;
    const { host, calls } = machine({}, [], {
      platform: "win32",
      taskkill: (pid) => {
        asked.push(pid);
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    const killed: string[] = [];
    const killLeader = () => killed.push("leader") > 0;
    expect(stopTree(running(540), killLeader, {}, host)).toBe(true);
    expect(stopTree(running(540), killLeader, {}, host)).toBe(true);
    expect(asked).toEqual([540]);
    let stopped = false;
    const waiting = processTreesStopped().then(() => {
      stopped = true;
    });
    // Deleting a stopped agent's folder waits on Windows alone, where a running process would block it.
    let folderFree = false;
    const freed = windowsTreesStopped("win32").then(() => {
      folderFree = true;
    });
    await windowsTreesStopped("linux");
    await new Promise((resolve) => setImmediate(resolve));
    expect([stopped, folderFree]).toEqual([false, false]);
    finish(true);
    await Promise.all([waiting, freed]);
    expect(killed).toEqual([]);

    stopTree(running(541), killLeader, {}, host);
    finish(false);
    await processTreesStopped();
    expect(killed).toEqual(["leader"]);
    expect(calls).toEqual([]);
  });
});

it("reads ps output with start times", () => {
  expect(parseProcesses("  12     1    12 Mon Dec 22 20:16:00 2026\n bad\n")).toEqual([
    { pid: 12, parent: 1, group: 12, started: "Mon Dec 22 20:16:00 2026" },
  ]);
});

describe.skipIf(process.platform === "win32")("spawnCli", () => {
  const gone = (pid: number) => vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u), 5_000);

  /** A shim, as npm installs: it starts the real CLI, which ends at once on SIGTERM and has a child in its own session. */
  function shim(): { script: string; pids: () => number[] } {
    const file = join(mkdtempSync(join(tmpdir(), "zli-tree-")), "pids");
    const wait = "setInterval(() => {}, 1000);";
    const own = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(wait)}], { detached: true, stdio: "ignore" })`;
    const cli = `const c = ${own}; require("fs").writeFileSync(${JSON.stringify(file)}, process.pid + " " + c.pid); console.log("up"); ${wait}`;
    return {
      script: `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(cli)}], { stdio: "inherit" }); ${wait}`,
      pids: () => readFileSync(file, "utf8").split(" ").map(Number),
    };
  }

  it("stops a shim, its CLI, and that CLI's detached command, but no neighbour", async () => {
    const neighbour = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    onTestFinished(() => void neighbour.kill());
    const { script, pids } = shim();
    const child = spawnCli(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => child.stdout?.once("data", resolve));
    expect(child.kill()).toBe(true);
    await processTreesStopped();
    for (const pid of pids()) await gone(pid);
    expect(neighbour.exitCode ?? neighbour.signalCode).toBeNull();
  }, 15_000);

  it("kills what is still stopping when ZLI itself exits", async () => {
    const { script, pids } = shim();
    const module = new URL("./spawnCommand.ts", import.meta.url).pathname;
    const { build } = await import("esbuild");
    const outfile = join(mkdtempSync(join(tmpdir(), "zli-tree-")), "zli.mjs");
    await build({
      stdin: {
        contents: `import { spawnCli } from ${JSON.stringify(module)};
          const child = spawnCli(process.execPath, ["-e", ${JSON.stringify(script)}], { stdio: ["ignore", "pipe", "ignore"] });
          child.stdout.once("data", () => { child.kill(); process.exit(0); });`,
        resolveDir: ".",
      },
      bundle: true,
      platform: "node",
      format: "esm",
      outfile,
    });
    await new Promise((resolve) => spawn(process.execPath, [outfile], { stdio: "ignore" }).once("exit", resolve));
    const [cli = 0, detached = 0] = pids();
    await gone(cli);
    process.kill(detached, "SIGKILL");
  }, 15_000);
});
