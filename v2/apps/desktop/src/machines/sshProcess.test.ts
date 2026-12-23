import { describe, expect, it } from "vitest";

import { sshToolPath } from "./sshProcess.js";

describe("finding the OpenSSH tools on Windows", () => {
  const builtIn = "C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe";
  const env = { Path: "C:\\Windows;C:\\Tools", SystemRoot: "C:\\Windows" };
  const find = (files: string[], platform: NodeJS.Platform = "win32") =>
    sshToolPath("ssh-keygen", env, platform, (path) => files.includes(path));

  it("falls back to the client Windows installs when an old PATH does not have it yet", () => {
    expect(find([builtIn])).toBe(builtIn);
    expect(find([builtIn, "C:\\Tools\\ssh-keygen.exe"])).toBe("ssh-keygen");
    expect(find([])).toBe("ssh-keygen");
    expect(find([builtIn], "linux")).toBe("ssh-keygen");
  });
});
