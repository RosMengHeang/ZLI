import { mkdir, rm } from "node:fs/promises";
import { build } from "esbuild";

import { bundles, desktopDist } from "./bundles.mjs";

await rm(desktopDist, { recursive: true, force: true });
await mkdir(desktopDist, { recursive: true });

await Promise.all(bundles.map((bundle) => build(bundle)));
