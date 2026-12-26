import { statSync } from "node:fs";
import { constants } from "node:os";
import { extname, join } from "node:path";

import { spawnCli } from "@zli-v2/shared";

import { SecretMask } from "./secretMask.js";

export type SecretRunIo = {
  readonly stdout: (chunk: Buffer) => void;
  readonly stderr: (chunk: Buffer) => void;
};

/** Runs a command with the secrets in its environment and hides them in what it prints. Resolves with its exit code. */
export function runWithSecrets(
  command: readonly string[],
  secrets: Readonly<Record<string, string>>,
  io: SecretRunIo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const [program = "", ...args] = command;
  const childEnv: NodeJS.ProcessEnv = { ...env, ...secrets };
  // The zli shim sets this for itself; an Electron app the command starts would otherwise run as plain Node.
  delete childEnv.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve, reject) => {
    const child = spawnCli(findProgram(program, env), args, {
      env: childEnv,
      stdio: ["inherit", "pipe", "pipe"],
      // The command stays in the terminal's group, so Ctrl+C and the agent stopping it reach it too.
      detached: false,
      windowsHide: true,
    });
    for (const [stream, write] of [
      [child.stdout, io.stdout],
      [child.stderr, io.stderr],
    ] as const) {
      const mask = new SecretMask(secrets);
      stream?.on("data", (chunk: Buffer) => write(mask.push(chunk)));
      stream?.on("end", () => write(mask.end()));
    }
    const stop = (signal: NodeJS.Signals) => child.kill(signal);
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    const done = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    };
    child.once("error", (cause: NodeJS.ErrnoException) => {
      done();
      reject(
        cause.code === "ENOENT"
          ? new Error(`${program} was not found. Wrap shell commands: zli secret run NAME -- sh -c '...'`)
          : cause,
      );
    });
    child.once("close", (code, signal) => {
      done();
      resolve(code ?? 128 + (signal ? constants.signals[signal] : 1));
    });
  });
}

/** On Windows npm and most tools are .cmd files, which only start by their full name. */
function findProgram(program: string, env: NodeJS.ProcessEnv): string {
  if (process.platform !== "win32" || extname(program)) return program;
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const folders = /[\\/]/u.test(program) ? [""] : path.split(";").filter(Boolean);
  for (const folder of folders)
    for (const extension of [".exe", ".cmd", ".bat"]) {
      const candidate = folder ? join(folder, `${program}${extension}`) : `${program}${extension}`;
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    }
  return program;
}
