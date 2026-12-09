import { copyFile, mkdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));

/** The Linux machines a remote host can be. Each needs its own build of node-pty's add-on. */
export const HOST_ARCHES = ["x64", "arm64"];

/**
 * Copies node-pty's Linux add-ons, which CI compiles into apps/desktop/host-native/linux-<arch>, next to zli-host.js.
 * A build without one still runs; ZLI then says it cannot set up a host of that kind.
 */
export async function copyHostNative(desktopDist) {
  const found = [];
  for (const arch of HOST_ARCHES) {
    const source = resolve(root, "apps/desktop/host-native", `linux-${arch}`, "pty.node");
    if (!(await stat(source).catch(() => undefined))) continue;
    const target = resolve(desktopDist, "host", `linux-${arch}`, "pty.node");
    await mkdir(resolve(target, ".."), { recursive: true });
    await copyFile(source, target);
    found.push(arch);
  }
  return found;
}
