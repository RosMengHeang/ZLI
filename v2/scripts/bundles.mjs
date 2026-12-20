import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const desktopDist = resolve(root, "apps/desktop/dist");

const shared = {
  bundle: true,
  sourcemap: true,
  platform: "node",
  target: "node24",
  logLevel: "info",
};

/** The esbuild bundles for the desktop app, shared by build.mjs and dev-hot.mjs. */
export const bundles = [
  {
    ...shared,
    entryPoints: [resolve(root, "apps/desktop/src/main.ts")],
    outfile: resolve(desktopDist, "main.js"),
    format: "esm",
    // electron-updater stays a package in node_modules: it is CommonJS that requires its own files lazily.
    // ssh2 stays a package too: it loads optional native add-ons it ships, when they were built.
    external: ["electron", "electron-updater", "ws", "ssh2"],
    // Squirrel.Mac only installs updates into a signed app, so release builds say whether theirs is.
    define: { __ZLI_MAC_SIGNED__: JSON.stringify(process.env.ZLI_MAC_SIGNED === "1") },
  },

  ...["preload.js", "device-preload.js"].map((name) => ({
    ...shared,
    entryPoints: [resolve(root, "apps/desktop/src/preload.ts")],
    outfile: resolve(desktopDist, name),
    define: { __ZLI_DEVICE_WINDOW__: String(name === "device-preload.js") },
    format: "cjs",
    external: ["electron"],
  })),

  // Agents run this under ELECTRON_RUN_AS_NODE, so it must not import electron.
  {
    ...shared,
    entryPoints: [resolve(root, "apps/desktop/src/browser-tool/zli-browser.ts")],
    outfile: resolve(desktopDist, "zli-browser.js"),
    format: "esm",
  },

  {
    ...shared,
    entryPoints: [resolve(root, "apps/desktop/src/agent-tool/zli.ts")],
    outfile: resolve(desktopDist, "zli.js"),
    format: "esm",
  },

  {
    ...shared,
    entryPoints: [resolve(root, "apps/desktop/src/mobile-tool/zli-mobile.ts")],
    outfile: resolve(desktopDist, "zli-mobile.js"),
    format: "esm",
  },

  // One process serving ZLI's MCP servers to every agent over HTTP; also run under ELECTRON_RUN_AS_NODE.
  {
    ...shared,
    entryPoints: [resolve(root, "apps/desktop/src/tool-host/zli-tool-host.ts")],
    outfile: resolve(desktopDist, "zli-tool-host.js"),
    format: "esm",
  },

  // The MCP sign-in bridge agents launch; also run under ELECTRON_RUN_AS_NODE.
  {
    ...shared,
    entryPoints: [resolve(root, "apps/server/src/connect-entry.ts")],
    outfile: resolve(desktopDist, "zli-connect.js"),
    format: "esm",
  },

  {
    ...shared,
    entryPoints: [resolve(root, "apps/server/src/main.ts")],
    outfile: resolve(desktopDist, "server-entry.js"),
    format: "esm",
    external: ["node-pty", "ws", "@cursor/sdk"],
  },

  {
    ...shared,
    entryPoints: [resolve(root, "apps/server/src/daemon-entry.ts")],
    outfile: resolve(desktopDist, "daemon-entry.js"),
    format: "esm",
    external: ["node-pty", "@cursor/sdk"],
  },

  // The launcher a remote Linux host runs as `zli-remote`, next to server-entry.js and daemon-entry.js there.
  {
    ...shared,
    entryPoints: [resolve(root, "apps/server/src/remote-entry.ts")],
    outfile: resolve(desktopDist, "zli-remote.js"),
    format: "esm",
    external: ["ws"],
  },

  // Self-hosted blind end-to-end encrypted relay for ZLI-to-ZLI peer sharing across NATs/internet.
  {
    ...shared,
    entryPoints: [resolve(root, "apps/desktop/src/machines/peer/relayCli.ts")],
    outfile: resolve(desktopDist, "zli-relay.js"),
    format: "esm",
    external: ["bufferutil", "utf-8-validate"],
    banner: {
      js: [
        'import { createRequire as __zliCreateRequire } from "node:module";',
        "const require = __zliCreateRequire(import.meta.url);",
      ].join("\n"),
    },
  },

  // The one file ZLI installs on a remote Linux host: launcher, runtime, and terminal daemon, with ws and node-pty's
  // JavaScript inside. node-pty's Linux add-on goes next to it at build/Release/pty.node, where node-pty looks.
  {
    ...shared,
    entryPoints: [resolve(root, "apps/server/src/host-entry.ts")],
    outfile: resolve(desktopDist, "host/zli-host.js"),
    format: "esm",
    sourcemap: false,
    // ws loads these speedups only when installed; the host never has them.
    external: ["bufferutil", "utf-8-validate", "@cursor/sdk"],
    define: { __ZLI_HOST_BUNDLE__: "true" },
    // node-pty and ws are CommonJS that call require and read __dirname, which an ES module does not have.
    banner: {
      js: [
        'import { createRequire as __zliCreateRequire } from "node:module";',
        'import { fileURLToPath as __zliFileURLToPath } from "node:url";',
        'import { dirname as __zliDirname } from "node:path";',
        "const require = __zliCreateRequire(import.meta.url);",
        "const __filename = __zliFileURLToPath(import.meta.url);",
        "const __dirname = __zliDirname(__filename);",
      ].join("\n"),
    },
  },
];
