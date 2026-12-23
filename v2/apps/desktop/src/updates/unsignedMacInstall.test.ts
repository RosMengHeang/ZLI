import { execFileSync, type SpawnOptions, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  assertInstallPaths,
  bundleParentWritable,
  canReplaceMacBundle,
  isTranslocatedMacApp,
  macAppBundle,
  readUnsignedMacInstallError,
  startUnsignedMacInstall,
  UNSIGNED_MAC_UPDATE_SCRIPT,
} from "./unsignedMacInstall.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("mac app bundle", () => {
  // macAppBundle splits on the platform separator. These fixtures are macOS paths, so Windows never splits them.
  it.skipIf(process.platform === "win32")("finds the bundle that contains the executable", () => {
    expect(macAppBundle("/Applications/ZLI.app/Contents/MacOS/ZLI")).toBe("/Applications/ZLI.app");
    expect(macAppBundle("/usr/local/bin/electron")).toBeUndefined();
    expect(isTranslocatedMacApp("/private/var/folders/ab/AppTranslocation/XYZ/d/ZLI.app")).toBe(true);
    expect(isTranslocatedMacApp("/Applications/ZLI.app")).toBe(false);
  });

  it("rejects paths the helper would have to interpret", () => {
    expect(() => assertInstallPaths("ZLI.zip", "/Applications/ZLI.app")).toThrow(/zip file/u);
    expect(() => assertInstallPaths("/tmp/ZLI.zip\n", "/Applications/ZLI.app")).toThrow(/zip file/u);
    expect(() => assertInstallPaths("/tmp/ZLI.zip", "/Applications/Other.app")).toThrow(/installed app/u);
  });

  it("can write a real folder and not a missing one", () => {
    expect(bundleParentWritable("/no/such/zli-parent/ZLI.app")).toBe(false);
    expect(bundleParentWritable(join(tmpdir(), "ZLI.app"))).toBe(true);
  });

  it("only replaces a copy the installer accepts", () => {
    expect(canReplaceMacBundle(join(tmpdir(), "ZLI.app"))).toBe(true);
    expect(canReplaceMacBundle(join(tmpdir(), "ZLI 2.app"))).toBe(false);
    expect(canReplaceMacBundle(join(tmpdir(), "AppTranslocation", "ZLI.app"))).toBe(false);
    expect(canReplaceMacBundle(join(tmpdir(), "no-such-zli-parent", "ZLI.app"))).toBe(false);
  });
});

describe("unsigned macOS install error", () => {
  it("returns the first line once", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zli-update-error-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const errorPath = join(directory, "unsigned-mac-update-error.txt");
    writeFileSync(errorPath, "Could not open the downloaded update.\nmore");
    expect(await readUnsignedMacInstallError(errorPath)).toBe("Could not open the downloaded update.");
    expect(await readUnsignedMacInstallError(errorPath)).toBeUndefined();
  });
});

/**
 * macOS CI sometimes needs more than a few seconds for ditto and mv. The script still has to
 * finish: a timeout here means it did not replace the app. Detached on macOS was still going
 * when a 5s test limit hit, so this waits in-process and surfaces stderr.
 */
const SWAP_SCRIPT_TIMEOUT_MS = 15_000;
const SWAP_TEST_TIMEOUT_MS = 20_000;

describe("unsigned macOS swap", () => {
  it("keeps paths in the environment", () => {
    expect(UNSIGNED_MAC_UPDATE_SCRIPT).toContain("ditto -x -k " + '"$' + "{ZLI_UPDATE_ZIP}" + '"');
    expect(UNSIGNED_MAC_UPDATE_SCRIPT).toContain(
      '"' + "$" + "{ZLI_UPDATE_OPEN:-open}" + '" "' + "$" + "{ZLI_UPDATE_BUNDLE}" + '"',
    );
    expect(UNSIGNED_MAC_UPDATE_SCRIPT).toContain("ZLI_UPDATE_SETTLE_SECONDS:-0.5");
    expect(UNSIGNED_MAC_UPDATE_SCRIPT).toContain("kill -0");
    expect(UNSIGNED_MAC_UPDATE_SCRIPT).not.toContain("/Applications");
  });

  // The installer only accepts absolute macOS paths (/…/ZLI.app). Windows temp paths are not those.
  it.skipIf(process.platform === "win32")(
    "replaces ZLI.app after the process exits and opens the new copy",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "zli-update-swap-"));
      cleanups.push(() => rm(directory, { recursive: true, force: true }));
      const bundle = join(directory, "ZLI.app");
      const marker = join(bundle, "Contents", "MacOS", "marker");
      mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
      writeFileSync(marker, "old");
      const zip = await zipApp(directory, "new");
      const opened = join(directory, "opened");
      const bin = join(directory, "bin");
      writeStubs(bin, opened);

      const errorPath = join(directory, "update-error.txt");
      startUnsignedMacInstall({
        zipPath: zip,
        bundlePath: bundle,
        pid: await reapedPid(),
        logPath: join(directory, "update.log"),
        errorPath,
        pathEnv: `${bin}:/usr/bin:/bin`,
        settleSeconds: 0,
        skipWait: true,
        reopen: true,
        openCommand: join(bin, "open"),
        spawn: spawnAndWait,
      });

      const openedText = await readWhenReady(opened, errorPath);
      expect(openedText).toBe(`${bundle}\n`);
      expect(await readFile(marker, "utf8")).toBe("new");
      expect(await readUnsignedMacInstallError(join(directory, "update-error.txt"))).toBeUndefined();
    },
    SWAP_TEST_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "leaves the installed app in place when the zip has no ZLI.app",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "zli-update-bad-"));
      cleanups.push(() => rm(directory, { recursive: true, force: true }));
      const bundle = join(directory, "ZLI.app");
      const marker = join(bundle, "Contents", "marker");
      mkdirSync(join(bundle, "Contents"), { recursive: true });
      writeFileSync(marker, "old");
      const source = join(directory, "source");
      mkdirSync(join(source, "Other.app"), { recursive: true });
      writeFileSync(join(source, "Other.app", "marker"), "new");
      const zip = join(directory, "update.zip");
      zipDirectory(source, zip);
      const bin = join(directory, "bin");
      writeStubs(bin, join(directory, "opened"));

      startUnsignedMacInstall({
        zipPath: zip,
        bundlePath: bundle,
        pid: await reapedPid(),
        logPath: join(directory, "update.log"),
        errorPath: join(directory, "update-error.txt"),
        pathEnv: `${bin}:/usr/bin:/bin`,
        settleSeconds: 0,
        skipWait: true,
        reopen: false,
        openCommand: join(bin, "open"),
        spawn: spawnAndWait,
      });

      expect(await readWhenReady(join(directory, "update-error.txt"))).toContain("did not contain ZLI.app");
      expect(await readFile(marker, "utf8")).toBe("old");
    },
    SWAP_TEST_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "leaves ZLI closed after a swap that runs on quit",
    async () => {
      const swap = await swapFixture();
      runSwap(swap, { reopen: false });

      expect(await readFile(swap.marker, "utf8")).toBe("new");
      expect(existsSync(swap.opened)).toBe(false);
    },
    SWAP_TEST_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "records the error, then opens the installed app, when Restart cannot unpack the update",
    async () => {
      const swap = await swapFixture();
      writeFileSync(swap.zip, "not a zip");
      // The new launch reads the error file, so the stub proves it exists by the time open runs.
      writeFileSync(
        join(swap.bin, "open"),
        `#!/bin/sh\ncp ${JSON.stringify(swap.errorPath)} ${JSON.stringify(swap.opened)}\n`,
        {
          mode: 0o755,
        },
      );
      runSwap(swap, { reopen: true });

      expect(await readFile(swap.opened, "utf8")).toContain("Could not open the downloaded update.");
      expect(await readFile(swap.marker, "utf8")).toBe("old");
    },
    SWAP_TEST_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "keeps the installed app when the new one has a broken signature, which macOS would not start",
    async () => {
      const swap = await swapFixture();
      const source = join(swap.directory, "source");
      writeFileSync(join(source, "ZLI.app", "damaged"), "");
      zipDirectory(source, swap.zip);
      runSwap(swap, { reopen: true });

      expect(await readFile(swap.errorPath, "utf8")).toContain("ZLI kept the version you have");
      expect(await readFile(swap.marker, "utf8")).toBe("old");
      expect(await readFile(swap.opened, "utf8")).toBe(`${swap.bundle}\n`);
    },
    SWAP_TEST_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "leaves ZLI closed when a swap on quit fails",
    async () => {
      const swap = await swapFixture();
      writeFileSync(swap.zip, "not a zip");
      runSwap(swap, { reopen: false });

      expect(await readFile(swap.errorPath, "utf8")).toContain("Could not open the downloaded update.");
      expect(existsSync(swap.opened)).toBe(false);
    },
    SWAP_TEST_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "puts the previous app back and opens it when the new app cannot be moved in",
    async () => {
      const swap = await swapFixture();
      writeFailingMove(swap.bin, { failRestore: false });
      runSwap(swap, { reopen: true });

      expect(await readFile(swap.errorPath, "utf8")).toContain("the previous version was put back");
      expect(await readFile(swap.marker, "utf8")).toBe("old");
      expect(existsSync(join(swap.bundle, "partial"))).toBe(false);
      expect(await readFile(swap.opened, "utf8")).toBe(`${swap.bundle}\n`);
    },
    SWAP_TEST_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "says where the previous app is when it cannot be put back",
    async () => {
      const swap = await swapFixture();
      const backup = join(swap.directory, ".ZLI.app.zli-previous");
      writeFailingMove(swap.bin, { failRestore: true });
      runSwap(swap, { reopen: true });

      const message = await readFile(swap.errorPath, "utf8");
      expect(message).not.toContain("was put back");
      expect(message).toContain(backup);
      expect(await readFile(join(backup, "Contents", "MacOS", "marker"), "utf8")).toBe("old");
    },
    SWAP_TEST_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "waits for the app process to exit before replacing it",
    async () => {
      const swap = await swapFixture();
      const app = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      if (app.pid === undefined) throw new Error("app stand-in did not start");
      const exited = new Promise((resolve) => app.once("exit", resolve));
      cleanups.push(async () => {
        app.kill("SIGKILL");
        await exited;
      });

      startUnsignedMacInstall({
        zipPath: swap.zip,
        bundlePath: swap.bundle,
        pid: app.pid,
        logPath: swap.logPath,
        errorPath: swap.errorPath,
        pathEnv: `${swap.bin}:/usr/bin:/bin`,
        settleSeconds: 0,
        reopen: true,
        openCommand: join(swap.bin, "open"),
      });

      await readWhenReady(swap.logPath);
      // Longer than the helper's 0.2 second poll, so a helper that ignored the pid has already swapped.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(await readFile(swap.marker, "utf8")).toBe("old");
      expect(existsSync(swap.opened)).toBe(false);

      app.kill("SIGKILL");
      await exited;
      expect(await readWhenReady(swap.opened, swap.errorPath, SWAP_SCRIPT_TIMEOUT_MS)).toBe(`${swap.bundle}\n`);
      expect(await readFile(swap.marker, "utf8")).toBe("new");
    },
    SWAP_TEST_TIMEOUT_MS,
  );
});

type SwapFixture = {
  directory: string;
  bundle: string;
  marker: string;
  zip: string;
  bin: string;
  opened: string;
  logPath: string;
  errorPath: string;
};

async function swapFixture(): Promise<SwapFixture> {
  const directory = await mkdtemp(join(tmpdir(), "zli-update-swap-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const bundle = join(directory, "ZLI.app");
  const marker = join(bundle, "Contents", "MacOS", "marker");
  mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
  writeFileSync(marker, "old");
  const zip = await zipApp(directory, "new");
  const opened = join(directory, "opened");
  const bin = join(directory, "bin");
  writeStubs(bin, opened);
  return {
    directory,
    bundle,
    marker,
    zip,
    bin,
    opened,
    logPath: join(directory, "update.log"),
    errorPath: join(directory, "update-error.txt"),
  };
}

function runSwap(swap: SwapFixture, options: { reopen: boolean }): void {
  startUnsignedMacInstall({
    zipPath: swap.zip,
    bundlePath: swap.bundle,
    pid: process.pid,
    logPath: swap.logPath,
    errorPath: swap.errorPath,
    pathEnv: `${swap.bin}:/usr/bin:/bin`,
    settleSeconds: 0,
    skipWait: true,
    reopen: options.reopen,
    openCommand: join(swap.bin, "open"),
    spawn: spawnAndWait,
  });
}

/**
 * A mv that leaves a partial copy of the new app behind and fails, as a copy between volumes can.
 * Retries sleep between attempts, so sleep is stubbed too.
 */
function writeFailingMove(bin: string, options: { failRestore: boolean }): void {
  const restore = options.failRestore ? "  *.zli-previous) exit 1 ;;\n" : "";
  writeFileSync(
    join(bin, "mv"),
    `#!/bin/sh
case "$1" in
  */zli-update.*/ZLI.app) mkdir -p "$2/partial"; exit 1 ;;
${restore}esac
exec /bin/mv "$@"
`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

function spawnAndWait(command: string, args: readonly string[], options: SpawnOptions): { unref(): void } {
  const result = spawnSync(command, args, {
    env: options.env,
    encoding: "utf8",
    timeout: SWAP_SCRIPT_TIMEOUT_MS,
  });
  // Exit 1 is the helper's own fail() after it records the error. Anything else did not finish.
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    throw new Error(
      `swap script failed (${result.status ?? "signal"}): ${result.stderr || result.stdout || result.error?.message}`,
    );
  }
  return { unref() {} };
}

/** A pid that has already been reaped, so the helper's kill -0 loop exits on the first check. */
async function reapedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const pid = child.pid;
  if (pid === undefined) throw new Error("sleeper did not start");
  await new Promise<void>((resolve, reject) => {
    child.once("exit", () => resolve());
    child.once("error", reject);
  });
  return pid;
}

async function zipApp(directory: string, contents: string): Promise<string> {
  const source = join(directory, "source");
  mkdirSync(join(source, "ZLI.app", "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(source, "ZLI.app", "Contents", "MacOS", "marker"), contents);
  const zip = join(directory, "update.zip");
  zipDirectory(source, zip);
  return zip;
}

function zipDirectory(source: string, zip: string): void {
  execFileSync("python3", [
    "-c",
    `import os, sys, zipfile
root, dest = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dest, "w") as archive:
    for dirpath, _, names in os.walk(root):
        for name in names:
            full = os.path.join(dirpath, name)
            archive.write(full, os.path.relpath(full, root))
`,
    source,
    zip,
  ]);
}

function writeStubs(bin: string, opened: string): void {
  mkdirSync(bin, { recursive: true });
  // macOS runs the real ditto and xattr, so CI covers what the installed app uses. Linux has neither.
  if (process.platform !== "darwin") {
    writeFileSync(
      join(bin, "ditto"),
      `#!/usr/bin/env python3
import sys, zipfile
if sys.argv[1:3] != ["-x", "-k"]:
    raise SystemExit("unexpected ditto args: " + " ".join(sys.argv[1:]))
zipfile.ZipFile(sys.argv[3]).extractall(sys.argv[4])
`,
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "xattr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(join(bin, "ditto"), 0o755);
    chmodSync(join(bin, "xattr"), 0o755);
  }
  // The fixtures are no real apps, so the real codesign would refuse them all. One with a "damaged" file fails.
  writeFileSync(join(bin, "codesign"), '#!/bin/sh\nfor app; do :; done\n[ ! -e "$app/damaged" ]\n', { mode: 0o755 });
  writeFileSync(join(bin, "open"), `#!/bin/sh\nprintf '%s\\n' "$1" > ${JSON.stringify(opened)}\n`, { mode: 0o755 });
  chmodSync(join(bin, "open"), 0o755);
}

async function readWhenReady(path: string, errorPath?: string, timeoutMs = 4_000): Promise<string> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (errorPath) {
      try {
        const failure = (await readFile(errorPath, "utf8")).trim();
        if (failure) throw new Error(failure);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`timed out waiting for ${path}`);
}
