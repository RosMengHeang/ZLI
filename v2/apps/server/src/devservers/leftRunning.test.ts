import { spawn } from "node:child_process";

import type { ThreadActivityProjection } from "@zli-v2/contracts";
import { describe, expect, it, onTestFinished } from "vitest";

import { LeftRunning, parseLsof, parseNetstat, parseSs } from "./leftRunning.js";

describe("listening ports", () => {
  const expected = new Map([
    [5173, new Set([42, 43])],
    [3000, new Set([44])],
  ]);

  it("reads lsof on macOS", () => {
    expect(parseLsof("p42\nf11\nn*:5173\nf12\nn[::1]:5173\np43\nf9\nn127.0.0.1:5173\np44\nf3\nn*:3000\n")).toEqual(
      expected,
    );
  });

  it("reads ss on Linux, where another user's process has no id", () => {
    const output = [
      'LISTEN 0 511 *:5173 *:* users:(("node",pid=42,fd=20),("node",pid=43,fd=20))',
      'LISTEN 0 128 127.0.0.1:3000 0.0.0.0:* users:(("next",pid=44,fd=7))',
      "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*",
    ];
    expect(parseSs(output.join("\n"))).toEqual(expected);
  });

  it("reads netstat on Windows in any language, without connections or UDP", () => {
    const output = [
      "  Proto  Lokale Adresse         Remoteadresse          Status           PID",
      "  TCP    0.0.0.0:5173           0.0.0.0:0              ABHÖREN          42",
      "  TCP    [::]:5173              [::]:0                 ABHÖREN          43",
      "  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING        44",
      "  TCP    127.0.0.1:3000         127.0.0.1:52100        HERGESTELLT      44",
      "  UDP    0.0.0.0:5353           *:*                                     45",
    ];
    expect(parseNetstat(output.join("\r\n"))).toEqual(expected);
  });
});

it.skipIf(process.platform === "win32")(
  "tells an agent's own server started with & from the same port seen elsewhere",
  async () => {
    const start = (script: string) => {
      const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
      onTestFinished(() => void process.kill(-(child.pid ?? Number.NaN), "SIGKILL"));
      const line = new Promise<string>((resolve) => child.stdout.once("data", (chunk) => resolve(String(chunk))));
      return { pid: child.pid ?? 0, line };
    };
    const server = `require("net").createServer().listen(0, "127.0.0.1", function () { console.log(this.address().port) })`;
    const shell = `require("child_process").spawn("/bin/sh", ["-c", '"$0" -e "$1" &', process.execPath, ${JSON.stringify(server)}], { stdio: "inherit" }); setInterval(() => {}, 1000)`;
    const owner = start(shell);
    const other = start(`console.log("up"); setInterval(() => {}, 1000)`);
    const port = Number(await owner.line);
    await other.line;
    const step = { activityId: "s1", kind: "command", title: "Run", status: "completed" };
    const activities = ["owner", "other"].map((threadId) => ({
      ...step,
      threadId,
      detail: `Local: http://127.0.0.1:${port}/`,
    })) as ThreadActivityProjection[];

    const leftRunning = new LeftRunning();
    await expect(leftRunning.check({ activities }, "owner", owner.pid)).resolves.toBe(true);
    await expect(leftRunning.check({ activities }, "other", other.pid)).resolves.toBe(false);
  },
);
