import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The address of a folder's `origin`, or nothing when it has none or is not a repository. */
export async function originOf(path: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["remote", "get-url", "origin"], {
      cwd: path,
      windowsHide: true,
      timeout: 15_000,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}
