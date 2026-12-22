import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { loginShellPath, readShellPath } from "./loginShellPath.js";

const DOCK_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

describe("loginShellPath", () => {
  it("takes the terminal's PATH in the shell's order, keeping a folder only the launcher knew first", async () => {
    const asked: string[] = [];
    const readPath = async (shell: string) => {
      asked.push(shell);
      return `/Users/dev/.nvm/versions/node/v24/bin:/opt/homebrew/bin:${DOCK_PATH}:.`;
    };
    await expect(
      loginShellPath(
        { SHELL: "/bin/zsh", PATH: `/zli/node/bin:${DOCK_PATH}` },
        { platform: "darwin", readShellPath: readPath },
      ),
    ).resolves.toBe(`/zli/node/bin:/Users/dev/.nvm/versions/node/v24/bin:/opt/homebrew/bin:${DOCK_PATH}`);
    expect(asked).toEqual(["/bin/zsh"]);
  });

  it("adds the tool folders that exist when the shell cannot be asked", async () => {
    const present = new Set([
      "/snap/bin",
      "/home/dev/.volta/bin",
      "/home/dev/.local/share/mise/shims",
      "/home/dev/.nvm/versions/node/v22.3.0/bin",
    ]);
    const options = {
      platform: "linux" as const,
      home: "/home/dev",
      folderExists: (path: string) => present.has(path),
      listFolder: (path: string) => (path.endsWith("/.nvm/versions/node") ? ["v9.1.0", "v22.3.0"] : []),
    };
    const expected =
      "/usr/bin:/snap/bin:/home/dev/.local/share/mise/shims:/home/dev/.volta/bin:/home/dev/.nvm/versions/node/v22.3.0/bin";
    await expect(loginShellPath({ SHELL: "/usr/bin/nu", PATH: "/usr/bin" }, options)).resolves.toBe(expected);
    await expect(
      loginShellPath(
        { PATH: "/usr/bin" },
        { ...options, accountShell: () => "/bin/bash", readShellPath: async () => "" },
      ),
    ).resolves.toBe(expected);
  });

  it("leaves PATH alone on Windows and in a process started from a terminal", async () => {
    const readPath = async () => "/elsewhere";
    await expect(
      loginShellPath({ SHELL: "/bin/zsh", PATH: "C:\\a" }, { platform: "win32", readShellPath: readPath }),
    ).resolves.toBeUndefined();
    await expect(
      loginShellPath(
        { SHELL: "/bin/zsh", PATH: "/usr/bin", TERM: "xterm-256color" },
        { platform: "darwin", readShellPath: readPath },
      ),
    ).resolves.toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("readShellPath", () => {
  function fakeShell(body: string): string {
    const shell = join(mkdtempSync(join(tmpdir(), "zli-shell-")), "zsh");
    writeFileSync(shell, `#!/bin/sh\n${body}\n`);
    chmodSync(shell, 0o755);
    return shell;
  }

  it("reads PATH past startup noise and a background job that keeps the pipe open", async () => {
    const shell = fakeShell('echo "Welcome back"\nsleep 3 &\nPATH="/from/shell:$PATH"; export PATH\neval "$2"');
    const env = { PATH: "/usr/bin:/bin", ZLI_RUNTIME_TOKEN: "secret" };
    await expect(readShellPath(shell, env, 2_500)).resolves.toBe("/from/shell:/usr/bin:/bin");
  });

  it("gives up on a shell that waits for the person", async () => {
    await expect(readShellPath(fakeShell("sleep 30"), { PATH: "/usr/bin:/bin" }, 100)).resolves.toBeUndefined();
  });
});
