import type { ChildProcess } from "node:child_process";

import { describe, expect, it } from "vitest";

import { createNodeProcessRunner } from "./ProcessRunner.js";

const WAIT = ["-e", "setInterval(() => {}, 1000)"];

describe("ending a process", () => {
  it("ends the whole tree on Windows when asked to, and only the process elsewhere", async () => {
    const ended: (number | undefined)[] = [];
    const endTree = (child: ChildProcess) => {
      ended.push(child.pid);
      child.kill();
    };
    const windows = createNodeProcessRunner("win32", endTree);
    const emulator = windows.spawn(process.execPath, WAIT, { killTree: true });
    // Asking again before it is gone, as output past the limit does with every chunk, ends it only once.
    emulator.kill();
    emulator.kill();
    await emulator.exited;
    expect(ended).toEqual([emulator.pid]);

    // adb's server is a child of the first adb command, so ending a plain command must leave its children running.
    const adb = windows.spawn(process.execPath, WAIT);
    const linux = createNodeProcessRunner("linux", endTree).spawn(process.execPath, WAIT, { killTree: true });
    adb.kill();
    linux.kill();
    await Promise.all([adb.exited, linux.exited]);
    expect(ended).toEqual([emulator.pid]);
  });
});
