import { copyFile, mkdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));

/** The Linux architectures CI builds host add-ons for. */
export const HOST_ARCHES = ["x64", "arm64"];

/** Optional macOS targets copied alongside Linux when prebuilt in apps/desktop/host-native. */
export const HOST_TARGETS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"];

/**
 * Copies prebuilt node-pty add-ons from apps/desktop/host-native/<platform>-<arch> next to zli-host.js.
 * A build without a given target still runs; ZLI then reports clearly when that target is unavailable.
 */
export async function copyHostNative(desktopDist) {
  const found = [];
  for (const target of HOST_TARGETS) {
    const source = resolve(root, "apps/desktop/host-native", target, "pty.node");
    if (!(await stat(source).catch(() => undefined))) continue;
    const targetPath = resolve(desktopDist, "host", target, "pty.node");
    await mkdir(resolve(targetPath, ".."), { recursive: true });
    await copyFile(source, targetPath);
    if (target.startsWith("linux-")) found.push(target.slice(6));
  }
  return found;
}
