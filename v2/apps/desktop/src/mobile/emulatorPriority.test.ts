import { constants } from "node:os";
import { describe, expect, it } from "vitest";
import { listeningProcess, raiseEmulatorPriority } from "./emulatorPriority.js";
import { FakeProcessRunner } from "./FakeProcessRunner.js";

const NETSTAT = [
  "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    127.0.0.1:55193        127.0.0.1:5555         ESTABLISHED     31452",
  "  TCP    127.0.0.1:5554         127.0.0.1:61000        ESTABLISHED     77",
  "  TCP    127.0.0.1:5554         0.0.0.0:0              ABHÖREN         33440",
].join("\r\n");

describe("emulator priority", () => {
  it("finds the listening process, whatever language Windows uses", () => {
    expect(listeningProcess(NETSTAT, 5554)).toBe(33440);
    expect(listeningProcess(NETSTAT, 5556)).toBeUndefined();
  });

  it("raises an emulator on Windows and nothing else", async () => {
    const raised: [number, number][] = [];
    const runner = new FakeProcessRunner(() => ({ stdout: NETSTAT }));
    const setPriority = (pid: number, priority: number) => void raised.push([pid, priority]);
    await raiseEmulatorPriority(runner, "emulator-5554", { platform: "linux", setPriority });
    await raiseEmulatorPriority(runner, "192.168.1.20:39457", { platform: "win32", setPriority });
    expect(raised).toEqual([]);
    await raiseEmulatorPriority(runner, "emulator-5554", { platform: "win32", setPriority });
    expect(raised).toEqual([[33440, constants.priority.PRIORITY_ABOVE_NORMAL]]);
  });

  it("carries on when the priority cannot be raised", async () => {
    const runner = new FakeProcessRunner(() => ({ stdout: NETSTAT }));
    const setPriority = () => {
      throw new Error("EPERM");
    };
    await expect(
      raiseEmulatorPriority(runner, "emulator-5554", { platform: "win32", setPriority }),
    ).resolves.toBeUndefined();
  });
});
