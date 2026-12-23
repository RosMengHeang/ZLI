import { describe, expect, it } from "vitest";

import { interactiveShell } from "./defaultShell.js";

const host = (programs: string[]) => ({ isProgram: (path: string) => programs.includes(path) });

describe("interactiveShell", () => {
  it("opens the account's shell on macOS and Linux", () => {
    const own = { ...host(["/bin/zsh", "/usr/bin/fish", "/bin/bash"]), accountShell: () => "/usr/bin/fish" };
    expect(interactiveShell("/bin/bash", { ...own, platform: "darwin", env: { SHELL: "/bin/zsh" } })).toBe("/bin/zsh");
    expect(interactiveShell("/bin/bash", { ...own, platform: "linux", env: {} })).toBe("/usr/bin/fish");
    // A client that guessed Windows for a Linux host still gets a shell that exists there.
    expect(interactiveShell("powershell.exe", { ...own, platform: "linux", env: {} })).toBe("/usr/bin/fish");
  });

  it("skips a shell that is gone or refuses logins", () => {
    const linux = { platform: "linux" as const, env: { SHELL: "/opt/gone/zsh" }, accountShell: () => "/sbin/nologin" };
    expect(interactiveShell("/bin/bash", { ...linux, ...host(["/sbin/nologin", "/bin/bash"]) })).toBe("/bin/bash");
    expect(interactiveShell("/bin/bash", { ...linux, ...host(["/sbin/nologin", "/bin/sh"]) })).toBe("/bin/sh");
  });

  it("opens PowerShell 7 on Windows when it is installed, and Windows PowerShell otherwise", () => {
    const windows = {
      platform: "win32" as const,
      env: { Path: "C:\\Tools;relative", ProgramFiles: "C:\\Program Files" },
    };
    const installed = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
    expect(interactiveShell("powershell.exe", { ...windows, ...host([installed]) })).toBe(installed);
    expect(interactiveShell("powershell.exe", { ...windows, ...host([installed, "C:\\Tools\\pwsh.exe"]) })).toBe(
      "C:\\Tools\\pwsh.exe",
    );
    expect(interactiveShell("powershell.exe", { ...windows, ...host(["relative\\pwsh.exe"]) })).toBe("powershell.exe");
  });

  it("keeps a shell that was asked for by name", () => {
    expect(interactiveShell("/usr/local/bin/nu", { platform: "linux", env: { SHELL: "/bin/zsh" } })).toBe(
      "/usr/local/bin/nu",
    );
  });
});
