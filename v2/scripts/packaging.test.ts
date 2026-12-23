import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Arch } from "electron-builder";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { verifyNativeFiles } from "../apps/desktop/scripts/after-pack.mjs";
import { stageLinuxPty } from "../apps/desktop/scripts/before-pack.mjs";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zli-packaging-"));
});

afterEach(() => rm(root, { recursive: true, force: true }));

async function put(path: string, contents = ""): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), contents);
}

describe("the Linux terminal add-on", () => {
  const host = { platform: "linux", arch: "x64" };
  const staged = (arch: string) =>
    readFile(join(root, `node_modules/node-pty/prebuilds/linux-${arch}/pty.node`), "utf8");

  it("comes from the add-ons built for older Linux, for either architecture", async () => {
    await put("node_modules/node-pty/build/Release/pty.node", "build machine");
    for (const arch of ["x64", "arm64"] as const) {
      await put(`host-native/linux-${arch}/pty.node`, arch);
      await stageLinuxPty({ electronPlatformName: "linux", arch: Arch[arch] }, root, host);
      expect(await staged(arch)).toBe(arch);
    }
  });

  it("falls back to the build machine's own only for its architecture", async () => {
    await put("node_modules/node-pty/build/Release/pty.node", "build machine");
    await stageLinuxPty({ electronPlatformName: "linux", arch: Arch.x64 }, root, host);
    expect(await staged("x64")).toBe("build machine");
    await expect(stageLinuxPty({ electronPlatformName: "linux", arch: Arch.arm64 }, root, host)).rejects.toThrow(
      "No node-pty add-on for linux-arm64",
    );
  });
});

describe("a packaged app's native files", () => {
  const modules = "resources/app.asar.unpacked/node_modules";
  const verify = (electronPlatformName: string, arch: Arch) =>
    verifyNativeFiles({ appOutDir: root, electronPlatformName, arch });

  it("must be the ones for its own architecture", async () => {
    await put(`${modules}/node-pty/prebuilds/linux-x64/pty.node`);
    await put(`${modules}/@cursor/sdk-linux-x64/bin/rg`);
    await expect(verify("linux", Arch.x64)).resolves.toBeUndefined();
    await expect(verify("linux", Arch.arm64)).rejects.toThrow("Found: linux-x64");
  });

  it("must not include another architecture's", async () => {
    await put(`${modules}/node-pty/prebuilds/linux-x64/pty.node`);
    await put(`${modules}/node-pty/prebuilds/linux-arm64/pty.node`);
    await expect(verify("linux", Arch.x64)).rejects.toThrow("only its own node-pty add-on");
  });

  it("must include Cursor's package with ripgrep", async () => {
    await put(`${modules}/node-pty/prebuilds/linux-arm64/pty.node`);
    await expect(verify("linux", Arch.arm64)).rejects.toThrow("needs sdk-linux-arm64");
    await put(`${modules}/@cursor/sdk-linux-arm64/package.json`);
    await expect(verify("linux", Arch.arm64)).rejects.toThrow("needs bin/rg from sdk-linux-arm64");
  });

  it("must include only the x64 ripgrep on Windows on ARM, where Cursor has no package", async () => {
    await put(`${modules}/node-pty/prebuilds/win32-arm64/pty.node`);
    await expect(verify("win32", Arch.arm64)).rejects.toThrow("needs sdk-win32-x64");
    await put(`${modules}/@cursor/sdk-win32-x64/bin/rg.exe`);
    await expect(verify("win32", Arch.arm64)).resolves.toBeUndefined();
    await put(`${modules}/@cursor/sdk-win32-x64/bin/cursorsandbox.exe`);
    await expect(verify("win32", Arch.arm64)).rejects.toThrow("needs only bin/rg.exe");
  });
});
