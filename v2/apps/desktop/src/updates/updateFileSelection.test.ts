import { createRequire } from "node:module";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * Every release carries installers for two architectures per OS. These run electron-updater's own selection code on
 * the file lists a release publishes, so an upgrade that changes how it picks a file fails here first.
 */
type ReleaseFile = { url: URL; info: { url: string; sha512: string } };
type ProviderModule = {
  findFile(files: ReleaseFile[], extension: string, not?: string[]): ReleaseFile;
  resolveFiles(info: { files: { url: string; sha512: string }[] }, baseUrl: URL): ReleaseFile[];
  Provider: { prototype: { getDefaultChannelName(): string } };
};
type MacUpdaterModule = {
  MacUpdater: { filterFilesForArch(files: ReleaseFile[], isArm64Mac: boolean): ReleaseFile[] };
};

const RELEASE = new URL("https://github.com/RosMengHeang/ZLI/releases/download/v1.2.3/");
const WINDOWS = ["ZLI-1.2.3-win-x64.exe", "ZLI-1.2.3-win-arm64.exe"];
const MAC = ["ZLI-1.2.3-mac-x64.zip", "ZLI-1.2.3-mac-arm64.zip", "ZLI-1.2.3-mac-x64.dmg", "ZLI-1.2.3-mac-arm64.dmg"];

let provider: ProviderModule;
let mac: MacUpdaterModule;
const realArch = process.arch;

beforeAll(() => {
  const require = createRequire(import.meta.url);
  // electron-updater loads electron, whose package throws in CI jobs that skip the binary download.
  const electron = createRequire(require.resolve("electron-updater")).resolve("electron");
  require.cache[electron] = Object.assign(new (require("node:module"))(electron), { exports: {}, loaded: true });
  provider = require("electron-updater/out/providers/Provider");
  mac = require("electron-updater/out/MacUpdater");
});

afterEach(() => runAs(realArch));

function runAs(arch: string): void {
  Object.defineProperty(process, "arch", { value: arch });
}

function published(names: string[]): ReleaseFile[] {
  return provider.resolveFiles({ files: names.map((url) => ({ url, sha512: "checksum" })) }, RELEASE);
}

/** MacUpdater.doDownloadUpdate: narrows the list to this Mac's files, then takes the zip. */
function macZip(names: string[], isArm64Mac: boolean): string {
  return provider.findFile(mac.MacUpdater.filterFilesForArch(published(names), isArm64Mac), "zip", ["pkg", "dmg"]).info
    .url;
}

describe("the update each architecture downloads", () => {
  it.each(["x64", "arm64"])("Windows %s gets its own installer, whichever is listed first", (arch) => {
    runAs(arch);
    for (const names of [WINDOWS, WINDOWS.toReversed()]) {
      expect(provider.findFile(published(names), "exe").info.url).toBe(`ZLI-1.2.3-win-${arch}.exe`);
    }
  });

  it.each(["x64", "arm64"])("macOS %s gets its own zip, whichever is listed first", (arch) => {
    runAs(arch);
    for (const names of [MAC, MAC.toReversed()]) {
      expect(macZip(names, arch === "arm64")).toBe(`ZLI-1.2.3-mac-${arch}.zip`);
    }
  });

  it("moves an Intel copy running under Rosetta to the Apple silicon build", () => {
    runAs("x64");
    expect(macZip(MAC, true)).toBe("ZLI-1.2.3-mac-arm64.zip");
  });

  it("offers an Intel Mac nothing when a release has only Apple silicon files", () => {
    runAs("x64");
    const armOnly = MAC.filter((name) => name.includes("arm64"));
    expect(() => macZip(armOnly, false)).toThrow(expect.objectContaining({ code: "ERR_UPDATER_NO_FILES_PROVIDED" }));
  });

  it("reads a separate update file for each Linux architecture", () => {
    const channel = (arch: string) => {
      runAs(arch);
      const linux = Object.assign(Object.create(provider.Provider.prototype), {
        runtimeOptions: { platform: "linux" },
      });
      return linux.getDefaultChannelName();
    };
    expect(channel("x64")).toBe("latest-linux");
    expect(channel("arm64")).toBe("latest-linux-arm64");
  });
});
