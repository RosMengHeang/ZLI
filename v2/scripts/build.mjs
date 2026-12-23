import { mkdir, rm } from "node:fs/promises";
import { build } from "esbuild";

import { bundles, desktopDist } from "./bundles.mjs";
import { copyHostNative, HOST_ARCHES } from "./host/copyNative.mjs";

await rm(desktopDist, { recursive: true, force: true });
await mkdir(desktopDist, { recursive: true });

await Promise.all(bundles.map((bundle) => build({ ...bundle, minify: true })));

const hostArches = await copyHostNative(desktopDist);
const missing = HOST_ARCHES.filter((arch) => !hostArches.includes(arch));
if (missing.length > 0) {
  console.warn(
    `No Linux terminal add-on for ${missing.join(", ")}: this build cannot set up those remote hosts. ` +
      "Build them with scripts/host/build-pty.sh into apps/desktop/host-native/linux-<arch>.",
  );
}
