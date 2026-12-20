import { type ChildProcess, execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";

import { killProcessTree, spawnCli } from "@zli-v2/shared";

import type { AgyRun, AgyRunner } from "./antigravityLimits.js";

const execFileAsync = promisify(execFile);

/** What a limits reader may touch, so tests can swap the network, files, and Keychain. */
export type LimitReaderDeps = {
  fetch: typeof fetch;
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  readFile(path: string): Promise<string>;
  /** The macOS Keychain item's password, or undefined when there is none. */
  keychain(service: string, account?: string): Promise<string | undefined>;
  now(): number;
};

export const READ_TIMEOUT_MS = 15_000;
const CLI_TIMEOUT_MS = 30_000;

/**
 * A password keytar saved: from the Keychain on macOS, from the Credential Manager on Windows,
 * and from the Secret Service on Linux. secret-tool ships in a package many desktops leave out
 * (libsecret-tools on Debian and Ubuntu), so without it the same lookup runs through libsecret's
 * Python bindings, which GNOME desktops ship.
 */
export async function keyringSecret(
  deps: Pick<LimitReaderDeps, "platform" | "keychain">,
  service: string,
  account: string,
  run: SecretRunner = runSecretCommand,
  options?: { refresh?: boolean },
): Promise<string | undefined> {
  if (deps.platform === "darwin") return deps.keychain(service, account);
  if (deps.platform === "win32") return windowsCredential(`${service}/${account}`, options?.refresh === true);
  if (deps.platform !== "linux") return undefined;
  const found = await run("secret-tool", ["lookup", "service", service, "account", account]);
  if (found !== undefined) return found.trim() || undefined;
  return (await run("python3", ["-c", LIBSECRET_LOOKUP_SCRIPT, service, account]))?.trim() || undefined;
}

/** Runs a lookup command; its output, or undefined when it is missing, fails, or times out. */
export type SecretRunner = (command: string, args: readonly string[]) => Promise<string | undefined>;

async function runSecretCommand(command: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(command, [...args], { timeout: 5_000, windowsHide: true });
    return stdout;
  } catch {
    return undefined;
  }
}

/** keytar's own lookup: the generic schema, matched on service and account only. */
const LIBSECRET_LOOKUP_SCRIPT = `
import sys
import gi
gi.require_version("Secret", "1")
from gi.repository import Secret
schema = Secret.Schema.new(
    "org.freedesktop.Secret.Generic",
    Secret.SchemaFlags.DONT_MATCH_NAME,
    {"service": Secret.SchemaAttributeType.STRING, "account": Secret.SchemaAttributeType.STRING},
)
value = Secret.password_lookup_sync(schema, {"service": sys.argv[1], "account": sys.argv[2]}, None)
sys.stdout.write(value or "")
`;

/**
 * Reads a generic credential through CredReadW. PowerShell prints the blob as base64 so no console
 * code page can mangle it; keytar stores the password as UTF-8 bytes.
 */
const CRED_READ_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ZliCredRead {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr credential);
  public static string Read(string target) {
    IntPtr pointer;
    if (!CredReadW(target, 1, 0, out pointer)) return "";
    try {
      var credential = (CREDENTIAL)Marshal.PtrToStructure(pointer, typeof(CREDENTIAL));
      var blob = new byte[credential.CredentialBlobSize];
      Marshal.Copy(credential.CredentialBlob, blob, 0, blob.Length);
      return Convert.ToBase64String(blob);
    } finally { CredFree(pointer); }
  }
}
'@
[Console]::Out.Write([ZliCredRead]::Read($env:ZLI_CREDENTIAL_TARGET))
`;

const windowsCredentialCache = new Map<string, string>();
const windowsCredentialInFlight = new Map<string, Promise<string | undefined>>();

async function windowsCredential(target: string, refresh = false): Promise<string | undefined> {
  if (refresh) {
    windowsCredentialCache.delete(target);
  } else {
    const cached = windowsCredentialCache.get(target);
    if (cached !== undefined) return cached;
  }
  // Cached and refreshed lookups are deduped separately, so a refresh never joins a lookup that
  // may already hold a stale answer, and concurrent refreshes run one Credential Manager read.
  const key = `${refresh ? "+" : ""}${target}`;
  const running = windowsCredentialInFlight.get(key);
  if (running) return running;
  const lookup = (async (): Promise<string | undefined> => {
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", CRED_READ_SCRIPT],
        { timeout: 10_000, windowsHide: true, env: { ...process.env, ZLI_CREDENTIAL_TARGET: target } },
      );
      const blob = stdout.trim();
      const value = blob ? Buffer.from(blob, "base64").toString("utf8") || undefined : undefined;
      if (value !== undefined) windowsCredentialCache.set(target, value);
      return value;
    } catch {
      return undefined;
    }
  })();
  windowsCredentialInFlight.set(key, lookup);
  void lookup.finally(() => {
    if (windowsCredentialInFlight.get(key) === lookup) windowsCredentialInFlight.delete(key);
  });
  return lookup;
}

/** Runs an agent CLI and waits for it, ignoring its output and exit code. */
export async function runCli(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
  await execFileAsync(command, args, { timeout: CLI_TIMEOUT_MS, windowsHide: true, ...(env ? { env } : {}) }).catch(
    () => undefined,
  );
}

/** `agy usage` answers in 5 to 15 s; print mode gives up on its own after 30 s. */
const AGY_TIMEOUT_MS = 35_000;
const AGY_MAX_OUTPUT = 1024 * 1024;

/**
 * Runs Antigravity CLI and keeps stdout apart from stderr, so its JSON stays readable. It runs in the
 * temp folder so no project's agy settings apply, and without its updater, which would print first.
 */
export function agyRunner(command: string): AgyRunner {
  return (args) =>
    new Promise<AgyRun | undefined>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawnCli(command, args, {
          cwd: tmpdir(),
          env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        resolve(undefined);
        return;
      }
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (value: AgyRun | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        // agy.exe can start helper processes of its own, so the whole tree goes, not just agy.
        killProcessTree(child);
        finish({ code: null, stdout, stderr, timedOut: true });
      }, AGY_TIMEOUT_MS);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < AGY_MAX_OUTPUT) stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < AGY_MAX_OUTPUT) stderr += chunk.toString();
      });
      child.once("error", () => finish(undefined));
      child.once("close", (code) => finish({ code, stdout, stderr }));
    });
}

export const defaultLimitReaderDeps = (home: string): LimitReaderDeps => ({
  fetch: (input, init) => fetch(input, init),
  platform: process.platform,
  home,
  env: process.env,
  readFile: (path) => readFile(path, "utf8"),
  keychain: async (service, account) => {
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-s", service, ...(account ? ["-a", account] : []), "-w"],
        { timeout: 5_000, windowsHide: true },
      );
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  },
  now: () => Date.now(),
});

/** The provider's answer, or undefined when it could not be reached in time. */
export async function send(deps: LimitReaderDeps, url: string, init: RequestInit = {}): Promise<Response | undefined> {
  try {
    return await deps.fetch(url, { ...init, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  } catch {
    return undefined;
  }
}

/** The answer's JSON body, or undefined when it is not JSON. */
export async function jsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}
