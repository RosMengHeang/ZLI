import { access, chmod, readdir } from "node:fs/promises";
import { join } from "node:path";

import { Arch } from "electron-builder";

const macArchitectures = ["darwin-arm64", "darwin-x64"];

export async function ensureMacPtyHelpersExecutable(context, chmodFile = chmod) {
  if (context.electronPlatformName !== "darwin") return;

  const unpackedModules = join(
    context.appOutDir,
    "ZLI.app",
    "Contents",
    "Resources",
    "app.asar.unpacked",
    "node_modules",
    "node-pty",
    "prebuilds",
  );
  const helpers = macArchitectures.map((architecture) => join(unpackedModules, architecture, "spawn-helper"));
  const packagedHelpers = [];

  for (const helper of helpers) {
    try {
      await access(helper);
      packagedHelpers.push(helper);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  if (packagedHelpers.length === 0) {
    throw new Error("Packaged node-pty macOS spawn-helper was not found in app.asar.unpacked.");
  }

  await Promise.all(packagedHelpers.map((helper) => chmodFile(helper, 0o755)));
}

/**
 * One machine packages several architectures, so a wrong or missing native file would only show when someone opens a
 * terminal. This stops the build unless the app holds exactly the files for its own platform.
 */
export async function verifyNativeFiles({ appOutDir, electronPlatformName, arch }) {
  const target = `${electronPlatformName}-${Arch[arch]}`;
  const resources = electronPlatformName === "darwin" ? "ZLI.app/Contents/Resources" : "resources";
  const modules = join(appOutDir, resources, "app.asar.unpacked/node_modules");
  const list = (folder) => readdir(join(modules, folder)).catch(() => []);

  const prebuilds = await list("node-pty/prebuilds");
  if (prebuilds.join() !== target || !(await list(`node-pty/prebuilds/${target}`)).includes("pty.node")) {
    throw new Error(
      `The ${target} app must hold only its own node-pty add-on. Found: ${prebuilds.join(", ") || "none"}.`,
    );
  }

  // Cursor publishes no package for Windows on ARM. That app carries only ripgrep, from the x64 package, because the
  // SDK's search tools need it. The SDK runs there without its sandbox and shell parser.
  const ripgrepOnly = target === "win32-arm64";
  const expected = ripgrepOnly ? "sdk-win32-x64" : `sdk-${target}`;
  const cursor = (await list("@cursor")).filter((name) => name.startsWith("sdk-"));
  if (cursor.join() !== expected) {
    throw new Error(
      `The ${target} app needs ${expected}. Found: ${cursor.join(", ") || "none"}. ` +
        "pnpm installs only this machine's package unless it gets --cpu=x64 --cpu=arm64.",
    );
  }
  const ripgrep = electronPlatformName === "win32" ? "rg.exe" : "rg";
  const files = [await list(`@cursor/${expected}`), await list(`@cursor/${expected}/bin`)];
  if (ripgrepOnly ? files.join("/") !== `bin/${ripgrep}` : !files[1].includes(ripgrep)) {
    throw new Error(`The ${target} app needs ${ripgrepOnly ? "only " : ""}bin/${ripgrep} from ${expected}.`);
  }
}

export default async function afterPack(context) {
  await ensureMacPtyHelpersExecutable(context);
  await verifyNativeFiles(context);
}
