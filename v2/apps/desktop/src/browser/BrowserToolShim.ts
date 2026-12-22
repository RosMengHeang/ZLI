import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";

export type BrowserToolPaths = {
  /** The endpoint file BrowserControlServer writes. */
  readonly controlFile: string;
  /** The Electron executable, run with ELECTRON_RUN_AS_NODE=1. */
  readonly command: string;
  /** The bundled zli-browser.js script. */
  readonly script: string;
  /** The bundled zli.js agent tool script. */
  readonly agentScript: string;
  /** The bundled zli-mobile.js mobile device tool script. */
  readonly mobileScript?: string;
  /** The bundled zli-connect.js MCP sign-in bridge script. */
  readonly connectScript: string;
  /** The bundled zli-tool-host.js, which serves the three tool servers to every agent from one process. */
  readonly toolHostScript?: string;
  readonly shimDir: string;
};

/** Environment for the runtime server, which hands it to agent processes. */
export function browserToolEnvironment(paths: BrowserToolPaths): Record<string, string> {
  return {
    ZLI_BROWSER_CONTROL_FILE: paths.controlFile,
    ZLI_BROWSER_TOOL_COMMAND: paths.command,
    ZLI_BROWSER_TOOL_SCRIPT: paths.script,
    ZLI_AGENT_TOOL_SCRIPT: paths.agentScript,
    ...(paths.mobileScript ? { ZLI_MOBILE_TOOL_SCRIPT: paths.mobileScript } : {}),
    ZLI_CONNECT_TOOL_SCRIPT: paths.connectScript,
    ...(paths.toolHostScript ? { ZLI_TOOL_HOST_SCRIPT: paths.toolHostScript } : {}),
    ZLI_BROWSER_SHIM_DIR: paths.shimDir,
  };
}

export function browserToolShims(
  paths: Pick<BrowserToolPaths, "command" | "script" | "agentScript" | "mobileScript" | "shimDir">,
  platform: NodeJS.Platform = process.platform,
): Array<{ name: string; content: string; executable: boolean }> {
  return [
    ...toolShims("zli-browser", paths.command, paths.script, paths.shimDir, platform),
    ...toolShims("zli", paths.command, paths.agentScript, paths.shimDir, platform),
    ...(paths.mobileScript ? toolShims("zli-mobile", paths.command, paths.mobileScript, paths.shimDir, platform) : []),
  ];
}

function toolShims(
  name: string,
  command: string,
  script: string,
  shimDir: string,
  platform: NodeJS.Platform,
): Array<{ name: string; content: string; executable: boolean }> {
  const posixPath = (value: string) => (platform === "win32" ? value.replaceAll("\\", "/") : value);
  const shell = [
    "#!/bin/sh",
    `ELECTRON_RUN_AS_NODE=1 exec ${shellQuote(posixPath(command))} ${shellQuote(posixPath(script))} "$@"`,
    "",
  ].join("\n");
  const shims = [{ name, content: shell, executable: true }];
  if (platform === "win32") {
    shims.push({
      name: `${name}.cmd`,
      content: [
        "@echo off",
        "setlocal",
        "call :find_shim_dir",
        "set ELECTRON_RUN_AS_NODE=1",
        `"${cmdPath(command, shimDir)}" "${cmdPath(script, shimDir)}" %*`,
        "exit /b %ERRORLEVEL%",
        // In a subroutine, because at the top level %~dp0 is wrong when the shim was found on PATH by a quoted name.
        ":find_shim_dir",
        'set "SHIM_DIR=%~dp0"',
        "exit /b",
        "",
      ].join("\r\n"),
      executable: false,
    });
  }
  return shims;
}

/** Writes the shims, touching only files whose content changed. Returns the paths written. */
export async function writeBrowserToolShims(
  paths: BrowserToolPaths,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  await mkdir(paths.shimDir, { recursive: true });
  const written = await Promise.all(
    browserToolShims(paths, platform).map(async (shim) => {
      const target = join(paths.shimDir, shim.name);
      const existing = await readFile(target, "utf8").catch(() => undefined);
      if (existing === shim.content) return undefined;
      await writeFile(target, shim.content, { encoding: "utf8", mode: shim.executable ? 0o755 : 0o644 });
      if (shim.executable && platform !== "win32") await chmod(target, 0o755);
      return target;
    }),
  );
  return written.filter((target) => target !== undefined);
}

/**
 * A path as cmd.exe reads it from a batch file. It reads the file in the system's old code page, so a path under a
 * user name such as José would not be found; such a path is written from the shim's own folder, which skips the name.
 */
function cmdPath(path: string, shimDir: string): string {
  const fromShim = win32.relative(shimDir, path);
  const isAscii = /^[\x20-\x7e]*$/u.test(path);
  return isAscii || win32.isAbsolute(fromShim)
    ? path.replaceAll("%", "%%")
    : `%SHIM_DIR%${fromShim.replaceAll("%", "%%")}`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
