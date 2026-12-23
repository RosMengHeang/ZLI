import { basename } from "node:path";

import { build } from "esbuild";
import { expect, it } from "vitest";

import { bundles } from "./bundles.mjs";

it("keeps optional panels and notification rendering out of the shell's static imports", async () => {
  const result = await build({
    entryPoints: ["apps/web/src/shell/AppShell.tsx"],
    bundle: true,
    packages: "external",
    loader: { ".css": "empty" },
    write: false,
    metafile: true,
    plugins: [
      {
        name: "static-imports-only",
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ kind }) =>
            kind === "dynamic-import" ? { external: true } : undefined,
          );
        },
      },
    ],
  });
  const eager = Object.keys(result.metafile.inputs).map((path) => basename(path));
  for (const component of ["AgentDialogs", "BrowserPane", "BuddiesPane", "NewAgentDialog", "TeamView"]) {
    expect(eager).not.toContain(`${component}.tsx`);
  }
  expect(eager).not.toContain("buddyIcon.ts");
});

it.each(["main.js", "preload.js", "server-entry.js"])("%s loads only the default validation locale", async (name) => {
  const bundle = bundles.find((entry) => basename(entry.outfile) === name);
  if (!bundle) throw new Error(`Missing bundle: ${name}`);
  const result = await build({ ...bundle, write: false, sourcemap: false, metafile: true, logLevel: "error" });
  const outputs = Object.values(result.metafile.outputs);
  const inputs = outputs.flatMap((output) => Object.keys(output.inputs));
  expect(inputs.filter((path) => /zod[/\\]v4[/\\]locales[/\\]/u.test(path)).map((path) => basename(path))).toEqual([
    "en.js",
  ]);
  if (name === "main.js") {
    const ssh = outputs.flatMap((output) => output.imports).find((entry) => entry.path === "ssh2");
    expect(ssh?.kind).toBe("dynamic-import");
  }
});

// A contracts barrel import used to initialize the entire chat and RPC schema graph in every helper.
it.each([
  "device-preload.js",
  "zli.js",
  "zli-browser.js",
  "zli-mobile.js",
  "zli-connect.js",
  "zli-tool-host.js",
  "daemon-entry.js",
])("%s does not load the runtime projection or RPC contracts", async (name) => {
  const bundle = bundles.find((entry) => basename(entry.outfile) === name);
  if (!bundle) throw new Error(`Missing bundle: ${name}`);
  const result = await build({ ...bundle, write: false, sourcemap: false, metafile: true, logLevel: "error" });
  const inputs = Object.values(result.metafile.outputs).flatMap((output) => Object.keys(output.inputs));
  expect(inputs.filter((path) => /contracts[/\\]src[/\\](events|projections|rpc)\.ts$/u.test(path))).toEqual([]);
});
