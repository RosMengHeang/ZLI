import type { ThreadActivityProjection } from "@zli-v2/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BackgroundCommands,
  matchBackgroundCommands,
  normalizeCommand,
  type ProcessInfo,
  parseCim,
  parsePs,
  stopBackgroundCommand,
} from "./backgroundCommands.js";

const ROOT = 100;

function step(id: string, command: string, patch: Partial<ThreadActivityProjection> = {}): ThreadActivityProjection {
  return {
    activityId: id,
    threadId: "th1",
    kind: "command",
    title: `Run ${id}`,
    status: "completed",
    command,
    background: true,
    ...patch,
  } as ThreadActivityProjection;
}

// ZLI (100) runs the agent CLI (200), whose background shell (300) started the app (301, 302).
const processes: ProcessInfo[] = [
  { pid: 1, ppid: 0, commandLine: "init" },
  { pid: ROOT, ppid: 1, commandLine: "node server-entry.js" },
  { pid: 200, ppid: ROOT, commandLine: "claude --output-format stream-json" },
  {
    pid: 300,
    ppid: 200,
    commandLine: `C:\\Program Files\\Git\\bin\\bash.exe -c -l "eval 'cd /d/app && S=\\"C:/tmp\\" pnpm run desktop:dev > \\"$S/dev.log\\"'"`,
  },
  { pid: 301, ppid: 300, commandLine: "node pnpm.cjs run desktop:dev" },
  { pid: 302, ppid: 301, commandLine: "electron.exe main.js" },
  // The same command run outside ZLI is never ZLI's to stop.
  { pid: 900, ppid: 1, commandLine: 'bash -c "pnpm run desktop:dev"' },
];

describe("normalizeCommand", () => {
  it("drops the quoting a shell adds, so a command matches its own command line", () => {
    expect(normalizeCommand(`S="C:/tmp"  pnpm run 'dev'`)).toBe("S=C:/tmp pnpm run dev");
    expect(normalizeCommand(`S=\\"C:/tmp\\" pnpm`)).toBe("S=C:/tmp pnpm");
  });

  it("matches a command of several lines, as ps shows it on macOS and Linux", () => {
    const command = "cd app\n\tvite --open '/é?x'";
    expect(normalizeCommand("cd app\\012\\011vite --open '/é?x'")).toBe(normalizeCommand(command));
    expect(normalizeCommand("cd app??vite --open '/é?x'")).toBe(normalizeCommand(command));
  });
});

describe("matchBackgroundCommands", () => {
  it("finds the shell that runs each background step, only under ZLI", () => {
    const steps = [step("b1", `cd /d/app && S="C:/tmp" pnpm run desktop:dev > "$S/dev.log"`)];
    expect(matchBackgroundCommands(steps, ["th1"], processes, ROOT)).toEqual([
      { pid: 300, command: { threadId: "th1", activityId: "b1", command: steps[0]?.command, title: "Run b1" } },
    ]);
  });

  it("skips steps that ended, ran in the foreground, belong to other chats, or are too short to tell apart", () => {
    const steps = [
      step("gone", "npm run storybook"),
      step("fore", "pnpm run desktop:dev", { background: undefined }),
      step("other", "pnpm run desktop:dev", { threadId: "th2" as ThreadActivityProjection["threadId"] }),
      step("short", "pnpm"),
    ];
    expect(matchBackgroundCommands(steps, ["th1"], processes, ROOT)).toEqual([]);
  });

  it("gives a process to the newest step that ran its command", () => {
    const steps = [step("old", "pnpm run desktop:dev"), step("new", "pnpm run desktop:dev")];
    expect(matchBackgroundCommands(steps, ["th1"], processes, ROOT).map((match) => match.command.activityId)).toEqual([
      "new",
    ]);
  });

  it("matches a background step whose command sits in its title", () => {
    const steps = [step("b2", "pnpm run desktop:dev", { command: undefined, title: "pnpm run desktop:dev" })];
    expect(matchBackgroundCommands(steps, ["th1"], processes, ROOT)).toEqual([
      {
        pid: 300,
        command: { threadId: "th1", activityId: "b2", command: "pnpm run desktop:dev", title: "pnpm run desktop:dev" },
      },
    ]);
  });
});

describe("BackgroundCommands", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const dev = step("b1", "pnpm run desktop:dev");
  const without = (list: ProcessInfo[], ...pids: number[]) => list.filter((info) => !pids.includes(info.pid));
  /** A machine whose listings take `took` ms and show what ran when they began to read. */
  const machine = ({ took = 0, relistMs = 60_000 } = {}) => {
    const state = { running: processes, lists: 0, fail: false };
    const commands = new BackgroundCommands({
      root: ROOT,
      relistMs,
      alive: (pid) => state.running.some((info) => info.pid === pid),
      processes: async () => {
        state.lists += 1;
        const { running, fail } = state;
        if (took > 0) await new Promise((resolve) => setTimeout(resolve, took));
        if (fail) throw new Error("no listing");
        return running;
      },
    });
    const find = async (activities = [dev], threadIds = ["th1"]) =>
      (await commands.find({ activities }, threadIds)).map((command) => command.activityId);
    /** Asks every four seconds, as the card does, and returns each answer. */
    const poll = async (times: number, activities?: ThreadActivityProjection[]) => {
      const answers: string[][] = [];
      for (let index = 0; index < times; index += 1) {
        vi.advanceTimersByTime(4_000);
        answers.push(await find(activities));
      }
      return answers;
    };
    return { state, find, poll };
  };

  it("does not list processes until a chat has a background step", async () => {
    const { state, find } = machine();
    expect(await find([step("b1", "pnpm run desktop:dev", { background: undefined })])).toEqual([]);
    expect(state.lists).toBe(0);
  });

  it("lists once a minute while the found commands live", async () => {
    const { state, find, poll } = machine();
    expect(await find()).toEqual(["b1"]);
    expect(await poll(14)).toEqual(Array(14).fill(["b1"]));
    expect(state.lists).toBe(1);
    await poll(1);
    expect(state.lists).toBe(2);
  });

  it("notices on the next call that a command ended", async () => {
    const { state, find, poll } = machine();
    await find();
    state.running = without(processes, 300, 301, 302);
    expect(await poll(1)).toEqual([[]]);
  });

  it("drops a command whose agent ended, even when its shell lives on", async () => {
    const { state, find, poll } = machine();
    await find();
    state.running = without(processes, 200);
    expect(await poll(1)).toEqual([[]]);
  });

  it("keeps a command whose own child was replaced", async () => {
    const { state, find } = machine();
    await find();
    state.running = [...without(processes, 301, 302), { pid: 303, ppid: 300, commandLine: "node server.js" }];
    expect(await find()).toEqual(["b1"]);
    expect(state.lists).toBe(1);
  });

  it("gives the step to another process that runs its command when the first ends", async () => {
    const { state, find, poll } = machine();
    state.running = [...processes, { pid: 400, ppid: 200, commandLine: 'bash -c "pnpm run desktop:dev"' }];
    await find();
    state.running = without(state.running, 300, 301, 302);
    expect(await poll(1)).toEqual([["b1"]]);
    state.running = without(state.running, 400);
    expect(await poll(1)).toEqual([[]]);
  });

  it("drops a command within a minute when another program took its process id", async () => {
    const { state, find, poll } = machine();
    await find();
    state.running = [...without(processes, 300, 301, 302), { pid: 300, ppid: 1, commandLine: "notepad.exe" }];
    expect((await poll(15)).at(-1)).toEqual([]);
  });

  it("looks again at once for a new step, and when a step changes", async () => {
    const { state, find } = machine();
    await find();
    const story = step("b2", "npm run storybook", { status: "running" });
    expect(await find([dev, story])).toEqual(["b1"]);
    vi.advanceTimersByTime(500);
    state.running = [...processes, { pid: 500, ppid: 200, commandLine: 'bash -c "npm run storybook"' }];
    expect(await find([dev, { ...story, status: "completed" }])).toEqual(["b2", "b1"]);
  });

  it("looks less and less often for a step without a process, and still finds it", async () => {
    const { state, find, poll } = machine();
    const lost = [step("b2", "npm run storybook")];
    await find(lost);
    // The first minute, then ten more.
    await poll(15, lost);
    expect(state.lists).toBeLessThanOrEqual(7);
    const before = state.lists;
    await poll(150, lost);
    expect(state.lists - before).toBeLessThanOrEqual(10);
    state.running = [...processes, { pid: 500, ppid: 200, commandLine: 'bash -c "npm run storybook"' }];
    expect((await poll(15, lost)).at(-1)).toEqual(["b2"]);
  });

  it("shares one listing between calls made together, and between chats that only check again", async () => {
    const { state, find } = machine({ took: 5_000 });
    const other = step("b2", "electron.exe main.js", { threadId: "th2" as ThreadActivityProjection["threadId"] });
    const all = async () => {
      const answers = Promise.all([find(), find([dev, other], ["th2"]), find()]);
      await vi.advanceTimersByTimeAsync(5_000);
      return answers;
    };
    expect(await all()).toEqual([["b1"], ["b2"], ["b1"]]);
    expect(state.lists).toBe(1);
    vi.advanceTimersByTime(60_000);
    const first = find();
    await vi.advanceTimersByTimeAsync(1_500);
    const second = find([other], ["th2"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await Promise.all([first, second])).toEqual([["b1"], ["b2"]]);
    expect(state.lists).toBe(2);
  });

  it("does not take a listing that began before a command ended", async () => {
    const { state, find } = machine({ took: 5_000 });
    const first = find();
    await vi.advanceTimersByTimeAsync(5_000);
    await first;
    vi.advanceTimersByTime(60_000);
    const refresh = find();
    await vi.advanceTimersByTimeAsync(1_000);
    state.running = without(processes, 300, 301, 302);
    const after = find();
    await vi.advanceTimersByTimeAsync(5_000);
    await refresh;
    expect(await after).toEqual([]);
    const last = find();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await last).toEqual([]);
  });

  it("lists again after a listing failed", async () => {
    const { state, find } = machine();
    state.fail = true;
    await expect(find()).rejects.toThrow("no listing");
    state.fail = false;
    expect(await find()).toEqual(["b1"]);
  });

  it("lists on every call where a listing is cheap", async () => {
    const { state, find, poll } = machine({ relistMs: 0 });
    await find();
    await poll(5);
    expect(state.lists).toBe(6);
  });
});

describe("stopBackgroundCommand", () => {
  it("ends the matched shell's tree, and nothing when the command is gone", async () => {
    const kill = vi.fn();
    const projection = { activities: [step("b1", "pnpm run desktop:dev")] };
    expect(await stopBackgroundCommand(projection, "th1", "b1", async () => processes, ROOT, kill)).toBe(true);
    expect(kill).toHaveBeenCalledWith(processes, 300);
    kill.mockClear();
    const ended = processes.filter((info) => info.pid < 300 || info.pid > 302);
    expect(await stopBackgroundCommand(projection, "th1", "b1", async () => ended, ROOT, kill)).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it("ends a command by a new listing, not by the process it had when the card last asked", async () => {
    const kill = vi.fn();
    const projection = { activities: [step("b1", "pnpm run desktop:dev")] };
    const commands = new BackgroundCommands({ root: ROOT, alive: () => true, processes: async () => processes });
    await commands.find(projection, ["th1"]);
    const moved = [...processes.slice(0, 3), { pid: 700, ppid: 200, commandLine: 'bash -c "pnpm run desktop:dev"' }];
    expect(await stopBackgroundCommand(projection, "th1", "b1", async () => moved, ROOT, kill)).toBe(true);
    expect(kill).toHaveBeenCalledWith(moved, 700);
  });
});

describe("process lists", () => {
  it("reads CIM's JSON, one row or many", () => {
    expect(parseCim('{"ProcessId":4,"ParentProcessId":0,"CommandLine":null}')).toEqual([
      { pid: 4, ppid: 0, commandLine: "" },
    ]);
    expect(
      parseCim('[{"ProcessId":5,"ParentProcessId":4,"CommandLine":"a b","CreationDate":"\\/Date(1766412345678)\\/"}]'),
    ).toEqual([{ pid: 5, ppid: 4, started: 1766412345678, commandLine: "a b" }]);
  });

  it("reads ps output", () => {
    expect(
      parsePs(
        "    1     0     1 Tue Dec 22 09:01:51 2026     /sbin/init splash\n  42     1    40 Tue Dec  1 22:01:51 2026 sleep 3600\n",
      ),
    ).toEqual([
      {
        pid: 1,
        ppid: 0,
        pgid: 1,
        started: Date.UTC(2026, 11, 22, 9, 1, 51),
        commandLine: "/sbin/init splash",
      },
      { pid: 42, ppid: 1, pgid: 40, started: Date.UTC(2026, 11, 1, 22, 1, 51), commandLine: "sleep 3600" },
    ]);
  });
});
