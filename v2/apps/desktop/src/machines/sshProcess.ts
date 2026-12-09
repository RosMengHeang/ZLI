import { spawn } from "node:child_process";

/** The parts of a child process the machine code uses, so tests can stand in for OpenSSH. */
export type SshChild = {
  stdin: {
    write(chunk: string): boolean;
    end(chunk?: string): void;
    on?(event: "error", listener: (error: Error) => void): unknown;
  } | null;
  stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  stderr: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  once(event: "close", listener: (code: number | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  kill(): boolean;
};

export type SshTool = "ssh" | "ssh-keyscan" | "ssh-keygen";

export type SshSpawner = (tool: SshTool, args: readonly string[], env: NodeJS.ProcessEnv) => SshChild;

/** Runs the system OpenSSH tools. On Windows that is the OpenSSH client that ships with Windows. */
export const spawnSystemSsh: SshSpawner = (tool, args, env) =>
  spawn(tool, [...args], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });

export type RunResult = { code: number | null; stdout: string; stderr: string };

export function runToEnd(
  spawner: SshSpawner,
  tool: SshTool,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 30_000,
  /** Written to the tool's stdin before it is closed. */
  input?: string,
): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child: SshChild;
    try {
      child = spawner(tool, args, env);
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    const finish = (code: number | null, extra = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr: `${stderr}${extra}` });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null, "\nConnection timed out.");
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8_000);
    });
    // A host that closes the session before reading all of stdin makes the pipe fail; the exit code reports it.
    child.stdin?.on?.("error", () => undefined);
    child.stdin?.end(input);
    child.once("error", (error) =>
      finish(
        null,
        `\n${(error as NodeJS.ErrnoException).code === "ENOENT" ? `${tool} is missing on this computer. Install the OpenSSH client.` : error.message}`,
      ),
    );
    child.once("close", (code) => finish(code));
  });
}
