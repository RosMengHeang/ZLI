import { describe, expect, it } from "vitest";

import { planSpawn, quoteCmdArgument } from "./spawnCommand.js";

describe("planSpawn", () => {
  it("passes commands through unchanged off Windows", () => {
    expect(planSpawn("/usr/bin/claude", ["-p"], "linux")).toEqual({
      command: "/usr/bin/claude",
      args: ["-p"],
      windowsVerbatimArguments: false,
      wrapped: false,
    });
  });

  it("runs Windows .exe files directly", () => {
    expect(planSpawn("C:\\Tools\\codex.exe", ["app-server"], "win32").wrapped).toBe(false);
  });

  it("wraps .cmd shims in cmd.exe with quoted arguments", () => {
    const plan = planSpawn(
      "C:\\Users\\Dev User\\AppData\\Local\\cursor-agent\\cursor-agent.cmd",
      ["--workspace", "D:\\My Repo"],
      "win32",
      { ComSpec: "C:\\WINDOWS\\system32\\cmd.exe" },
    );
    expect(plan.command).toBe("C:\\WINDOWS\\system32\\cmd.exe");
    expect(plan.windowsVerbatimArguments).toBe(true);
    expect(plan.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(plan.args[3]).toBe(
      '"^"C:\\Users\\Dev^ User\\AppData\\Local\\cursor-agent\\cursor-agent.cmd^" ^"--workspace^" ^"D:\\My^ Repo^""',
    );
  });

  it("escapes operators behind a quote for the shim's own read of its arguments too", () => {
    // What cmd.exe leaves after one read: ^x is x, and quotes that are not escaped switch the escaping off.
    const readOnce = (line: string) => {
      let quoted = false;
      let out = "";
      for (let index = 0; index < line.length; index += 1) {
        const char = line[index] as string;
        if (!quoted && char === "^") {
          index += 1;
          out += line[index] ?? "";
          continue;
        }
        if (char === '"') quoted = !quoted;
        if (!quoted && "&|<>".includes(char)) throw new Error(`cmd.exe would act on ${char}`);
        out += char;
      }
      return out;
    };
    for (const args of [
      ['{"url":"https://x.dev/?a=1&b=2"}'],
      ['say "hi" | more'],
      ["a & b"],
      ['12"', '{"label":"Item (new)"}', "a & b", "--yes"],
    ]) {
      const line = planSpawn("C:\\npm\\npx.cmd", args, "win32").args[3]?.slice(1, -1) ?? "";
      const passedOn = readOnce(readOnce(line));
      expect(passedOn).toBe(["C:\\npm\\npx.cmd", ...args].map((arg) => `"${arg.replaceAll('"', '\\"')}"`).join(" "));
    }
  });

  it("passes a pre-quoted cmd.exe /d /s /c line through verbatim", () => {
    const line = '"echo one > out.txt && echo "two""';
    expect(planSpawn("cmd.exe", ["/d", "/s", "/c", line], "win32")).toEqual({
      command: "cmd.exe",
      args: ["/d", "/s", "/c", line],
      windowsVerbatimArguments: true,
      wrapped: false,
    });
    expect(planSpawn("C:\\WINDOWS\\system32\\cmd.exe", ["/k"], "win32").windowsVerbatimArguments).toBe(false);
  });

  it("runs .ps1 scripts through PowerShell", () => {
    const plan = planSpawn("C:\\Tools\\agent.ps1", ["-p"], "win32");
    expect(plan.command).toBe("powershell.exe");
    expect(plan.args.slice(-3)).toEqual(["-File", "C:\\Tools\\agent.ps1", "-p"]);
  });
});

describe("quoteCmdArgument", () => {
  it("escapes embedded quotes and shell metacharacters", () => {
    expect(quoteCmdArgument('a "b" & c')).toBe('^"a^ \\^"b\\^"^ ^&^ c^"');
  });

  it("doubles trailing backslashes before the closing quote", () => {
    expect(quoteCmdArgument("C:\\dir\\")).toBe('^"C:\\dir\\\\^"');
  });
});
