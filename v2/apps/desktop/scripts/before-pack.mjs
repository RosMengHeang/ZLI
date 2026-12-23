import { copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Arch } from "electron-builder";

const desktopRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * node-pty publishes no Linux add-on, so this puts one where node-pty looks for a published one. The add-ons CI
 * compiles for remote hosts cover both architectures and load on older Linux than one compiled on the build machine.
 * That one is only the fallback for a local build, and only for the architecture it was compiled for.
 */
export async function stageLinuxPty({ electronPlatformName, arch }, root = desktopRoot, host = process) {
  if (electronPlatformName !== "linux") return;
  const target = `linux-${Arch[arch]}`;
  const nodePty = join(root, "node_modules/node-pty");
  const sources = [join(root, "host-native", target, "pty.node")];
  if (target === `${host.platform}-${host.arch}`) sources.push(join(nodePty, "build/Release/pty.node"));
  for (const source of sources) {
    if (!(await stat(source).catch(() => undefined))) continue;
    const destination = join(nodePty, "prebuilds", target, "pty.node");
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
    return;
  }
  throw new Error(`No node-pty add-on for ${target}. Build it with scripts/host/build-pty.sh into ${sources[0]}.`);
}

export default async function beforePack(context) {
  await stageLinuxPty(context);
}
