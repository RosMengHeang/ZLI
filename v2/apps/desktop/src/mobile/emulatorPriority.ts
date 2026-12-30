import { constants, setPriority } from "node:os";
import { win32 } from "node:path";
import type { ProcessRunner } from "./ProcessRunner.js";

/** The process that listens on a port of this computer, from what `netstat -ano -p tcp` prints. */
export function listeningProcess(netstat: string, port: number): number | undefined {
  for (const line of netstat.split(/\r?\n/u)) {
    // The state is a translated word on some versions of Windows; only a listening socket has remote port 0.
    const [, local, remote, , pid] = line.trim().split(/\s+/u);
    if (local === `127.0.0.1:${port}` && remote?.endsWith(":0") && Number(pid) > 0) return Number(pid);
  }
  return undefined;
}

/**
 * Puts an emulator a little ahead of other work, so its screen keeps moving while builds and tests fill the processor.
 * Windows only: other systems do not let an app raise a priority. Failing changes nothing but the smoothness.
 */
export async function raiseEmulatorPriority(
  runner: ProcessRunner,
  serial: string,
  deps: { platform?: NodeJS.Platform; setPriority?: (pid: number, priority: number) => void } = {},
): Promise<void> {
  const port = Number(/^emulator-(\d+)$/u.exec(serial)?.[1]);
  if ((deps.platform ?? process.platform) !== "win32" || !port) return;
  try {
    // The emulator listens on the port in its serial. emulator.exe only waits for that process, so its pid is no use.
    const netstat = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "netstat.exe");
    const { stdout } = await runner.run(netstat, ["-ano", "-p", "tcp"], { timeoutMs: 10_000 });
    const pid = listeningProcess(stdout.toString("utf8"), port);
    if (pid) (deps.setPriority ?? setPriority)(pid, constants.priority.PRIORITY_ABOVE_NORMAL);
  } catch {}
}
