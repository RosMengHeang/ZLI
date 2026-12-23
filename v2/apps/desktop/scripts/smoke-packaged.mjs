// Run by a packaged ZLI, not by Node: ELECTRON_RUN_AS_NODE=1 <ZLI executable> smoke-packaged.mjs <arch>
// Proves the app starts on this architecture and its native add-ons load, which cross-building cannot show.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const expected = process.argv[2];
if (process.arch !== expected) throw new Error(`Expected a ${expected} app, but this one is ${process.arch}.`);

const resources = join(dirname(process.execPath), process.platform === "darwin" ? "../Resources" : "resources");
const require = createRequire(join(resources, "app.asar/package.json"));

const cursor = `@cursor/sdk-${process.platform}-${process.arch}`;
if (existsSync(join(resources, "app.asar.unpacked/node_modules", cursor))) {
  require(`${cursor}/vendor/tree-sitter`);
  console.log(`${cursor} loaded`);
}

const windows = process.platform === "win32";
// Windows on ARM runs the x64 ripgrep, the only one Cursor publishes for Windows.
const ripgrep = join(
  resources,
  "app.asar.unpacked/node_modules/@cursor",
  windows ? "sdk-win32-x64/bin/rg.exe" : `sdk-${process.platform}-${process.arch}/bin/rg`,
);
console.log(execFileSync(ripgrep, ["--version"], { encoding: "utf8" }).split("\n")[0]);

const terminal = require("node-pty").spawn(
  windows ? "cmd.exe" : "/bin/sh",
  windows ? ["/d", "/c", "echo zli-smoke"] : ["-c", "echo zli-smoke"],
  {},
);
let output = "";
terminal.onData((data) => {
  output += data;
});
const timer = setTimeout(() => {
  console.error("The terminal did not finish within 30 seconds.");
  process.exit(1);
}, 30_000);
terminal.onExit(({ exitCode }) => {
  clearTimeout(timer);
  // The last output can arrive just after the exit event.
  setTimeout(() => {
    const passed = exitCode === 0 && output.includes("zli-smoke");
    console.log(
      passed ? `terminal works on ${process.platform}-${process.arch}` : `terminal failed: ${exitCode} ${output}`,
    );
    process.exit(passed ? 0 : 1);
  }, 200);
});
