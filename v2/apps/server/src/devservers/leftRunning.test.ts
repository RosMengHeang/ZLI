import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ThreadActivityProjection } from "@zli-v2/contracts";
import { describe, expect, it, onTestFinished } from "vitest";

import { LeftRunning, parseLsof, parseNetstat, readProcListeners } from "./leftRunning.js";

describe("processes that listen", () => {
  it("reads lsof on macOS", () => {
    expect(parseLsof("p42\nf11\nn*:5173\nf12\nn[::1]:5174\np43\nf9\nn127.0.0.1:3000\n")).toEqual([
      { pid: 42, port: 5173 },
      { pid: 42, port: 5174 },
      { pid: 43, port: 3000 },
    ]);
  });

  it("reads netstat on Windows in any language, without connections or UDP", () => {
    const output = [
      "  Proto  Lokale Adresse         Remoteadresse          Status           PID",
      "  TCP    0.0.0.0:5173           0.0.0.0:0              ABHÖREN          42",
      "  TCP    [::]:5173              [::]:0                 ABHÖREN          43",
      "  TCP    127.0.0.1:3000         127.0.0.1:52100        HERGESTELLT      44",
      "  UDP    0.0.0.0:5353           *:*                                     45",
    ];
    expect(parseNetstat(output.join("\r\n"))).toEqual([
      { pid: 42, port: 5173 },
      { pid: 43, port: 5173 },
    ]);
  });

  it.skipIf(process.platform === "win32")("reads /proc on Linux, without connections", async () => {
    const proc = await mkdtemp(join(tmpdir(), "zli-proc-"));
    onTestFinished(() => rm(proc, { recursive: true, force: true }));
    const row = (address: string, state: string, inode: number) =>
      `   0: ${address} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000 100 0`;
    const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
    await mkdir(join(proc, "net"));
    await writeFile(
      join(proc, "net", "tcp"),
      [header, row("0100007F:1435", "0A", 700), row("0100007F:C350", "01", 701)].join("\n"),
    );
    await writeFile(
      join(proc, "net", "tcp6"),
      [header, row("00000000000000000000000000000000:0BB8", "0A", 702)].join("\n"),
    );
    for (const [pid, inode] of [
      [42, 700],
      [43, 702],
      [44, 701],
    ] as const) {
      await mkdir(join(proc, String(pid), "fd"), { recursive: true });
      await symlink("/dev/null", join(proc, String(pid), "fd", "0"));
      await symlink(`socket:[${inode}]`, join(proc, String(pid), "fd", "3"));
    }
    await mkdir(join(proc, "45"));
    await expect(readProcListeners(proc)).resolves.toEqual([
      { pid: 42, port: 5173 },
      { pid: 43, port: 3000 },
    ]);
  });
});

/** Real agents, as ZLI starts them: `mcp` listens from the start, and `command` runs on the first line of input. */
describe.skipIf(process.platform === "win32")(
  "LeftRunning",
  () => {
    const listen = `require("net").createServer().listen(0, "127.0.0.1")`;
    const node = `'${process.execPath}'`;

    async function agent(options: { mcp?: boolean; command?: string }) {
      const run = (args: string) => `require("child_process").spawn(${args}, { stdio: "ignore" });`;
      const script = `${options.mcp ? run(`process.execPath, ["-e", ${JSON.stringify(listen)}]`) : ""}
      process.stdin.once("data", () => { ${options.command ? run(`"/bin/bash", ["-c", ${JSON.stringify(options.command)}]`) : ""} console.log("ran"); });
      setInterval(() => {}, 1000); console.log("up");`;
      const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["pipe", "pipe", "ignore"] });
      onTestFinished(() => void process.kill(-(child.pid ?? Number.NaN), "SIGKILL"));
      const line = () => new Promise((resolve) => child.stdout.once("data", resolve));
      await line();
      // Past the slack allowed for start times, as the model's first answer usually is.
      if (options.mcp) await new Promise((resolve) => setTimeout(resolve, 3_200));
      const firstCommandAt = Date.now();
      child.stdin.write("go\n");
      await line();
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { pid: child.pid ?? 0, firstCommandAt };
    }

    const step = (command: string, background?: true) =>
      ({
        activityId: "s1",
        threadId: "chat",
        kind: "command",
        title: "Run",
        command,
        status: "completed",
        background,
      }) as ThreadActivityProjection;

    it.each([
      ["a silent server started with &", `${node} -e '${listen}' > /dev/null 2>&1 &`],
      ["a server whose shell it replaced", `PORT=3000 exec ${node} -e '${listen}'`],
    ])("counts %s", async (_name, command) => {
      const found = await agent({ command });
      await expect(new LeftRunning().check({ activities: [step(command)] }, "chat", found)).resolves.toBe(true);
    });

    it("counts a background command of several lines that listens on nothing", async () => {
      const command = "cd /tmp\n\tsleep 30 # café\n:";
      const found = await agent({ command });
      await expect(new LeftRunning().check({ activities: [step(command, true)] }, "chat", found)).resolves.toBe(true);
    });

    it("does not count an MCP server that listens since the agent started", async () => {
      const found = await agent({ mcp: true, command: "echo done" });
      await expect(new LeftRunning().check({ activities: [step("echo done")] }, "chat", found)).resolves.toBe(false);
    });
  },
  20_000,
);
