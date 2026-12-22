import type { ThreadActivityProjection } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  findBackgroundCommands,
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

describe("findBackgroundCommands", () => {
  it("does not list processes until a chat has a background step", async () => {
    const list = vi.fn(async () => processes);
    const projection = { activities: [step("b1", "pnpm run desktop:dev", { background: undefined })] };
    expect(await findBackgroundCommands(projection, ["th1"], list, ROOT)).toEqual([]);
    expect(list).not.toHaveBeenCalled();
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
        started: new Date(2026, 11, 22, 9, 1, 51).getTime(),
        commandLine: "/sbin/init splash",
      },
      { pid: 42, ppid: 1, pgid: 40, started: new Date(2026, 11, 1, 22, 1, 51).getTime(), commandLine: "sleep 3600" },
    ]);
  });
});
