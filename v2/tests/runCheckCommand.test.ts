import { spawnSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import { checkTerminalCommand, readCheckOutput } from "../apps/web/src/sessions/runChecks.js";

const worktree = { worktreeId: "w", path: "." };

describe("the check command", () => {
  const windows = process.platform === "win32";
  const run = (command: string) => {
    const { shell, args } = checkTerminalCommand(command, worktree, 1, windows);
    const result = spawnSync(shell, args, { encoding: "utf8", windowsVerbatimArguments: windows });
    return readCheckOutput(result.stdout).kind;
  };

  it("reports how the real shell command ended", () => {
    expect(run("echo fine")).toBe("passed");
    expect(run("echo a && no_such_command_here")).toBe("failed");
    expect(run('node -e "process.exit(3)"')).toBe("failed");
    expect(run("no_such_command_here")).toBe("failed");
  });
});
