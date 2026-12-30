import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { type HostKeyScan, type HostKeyTrustInput, SshHostAlias } from "@zli-v2/contracts";

import { readHostKeyArgs, sshEnvironment } from "./sshCommand.js";
import { runToEnd, type SshSpawner } from "./sshProcess.js";

export type ResolvedHost = { hostName: string; port: number; keyAlias?: string };

const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/u;

/** Reads `ssh -G <alias>`: what the person's config resolves the alias to. Nothing connects. */
export function parseSshConfigDump(output: string): ResolvedHost {
  const values = new Map<string, string>();
  for (const line of output.split(/\r?\n/u)) {
    const space = line.indexOf(" ");
    if (space > 0) values.set(line.slice(0, space).toLowerCase(), line.slice(space + 1).trim());
  }
  const hostName = values.get("hostname") ?? "";
  const port = Number(values.get("port") ?? "22");
  if (!HOST_NAME.test(hostName) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("SSH could not resolve this host from your config.");
  }
  const keyAlias = values.get("hostkeyalias");
  return { hostName, port, ...(keyAlias && keyAlias !== "none" && HOST_NAME.test(keyAlias) ? { keyAlias } : {}) };
}

/** The name ssh looks the host up by in known_hosts. */
export function knownHostsName(host: ResolvedHost): string {
  if (host.keyAlias) return host.keyAlias;
  return host.port === 22 ? host.hostName : `[${host.hostName}]:${host.port}`;
}

export type ScannedKey = { type: string; base64: string; fingerprint: string };

/** SHA256 fingerprint as `ssh-keygen -l` prints it. */
export function fingerprintOf(base64: string): string {
  return `SHA256:${createHash("sha256").update(Buffer.from(base64, "base64")).digest("base64").replace(/=+$/u, "")}`;
}

export function parseKeyscan(output: string): ScannedKey[] {
  const keys: ScannedKey[] = [];
  for (const line of output.split(/\r?\n/u)) {
    if (!line || line.startsWith("#")) continue;
    const [, type, base64] = line.trim().split(/\s+/u);
    if (!type || !base64 || !/^[A-Za-z0-9@._-]+$/u.test(type) || !/^[A-Za-z0-9+/]+={0,2}$/u.test(base64)) continue;
    if (keys.some((key) => key.base64 === base64)) continue;
    keys.push({ type, base64, fingerprint: fingerprintOf(base64) });
  }
  return keys;
}

/** Accepts `SHA256:abc`, `abc`, or a pasted `256 SHA256:abc host (ED25519)` line. */
export function normalizeFingerprint(input: string): string | undefined {
  const match = /(?:SHA256:)?([A-Za-z0-9+/]{43})=?/u.exec(input.trim());
  return match ? `SHA256:${match[1]}` : undefined;
}

export class HostKeyTrust {
  constructor(
    private readonly options: {
      spawner: SshSpawner;
      env: NodeJS.ProcessEnv;
      userKnownHosts: readonly string[];
      zliKnownHosts: string;
      /** ZLI's own SSH config for a host added by address, or undefined for one from the person's config. */
      configFor?: (host: string) => string | undefined;
    },
  ) {}

  private async resolve(host: string): Promise<ResolvedHost> {
    const alias = SshHostAlias.parse(host);
    const configFile = this.options.configFor?.(alias);
    const result = await runToEnd(
      this.options.spawner,
      "ssh",
      [...(configFile ? ["-F", configFile] : []), "-G", "--", alias],
      sshEnvironment(this.options.env),
    );
    if (result.code !== 0) throw new Error(result.stderr.trim() || "SSH could not read your config for this host.");
    return parseSshConfigDump(result.stdout);
  }

  private async keys(resolved: ResolvedHost): Promise<ScannedKey[]> {
    const result = await runToEnd(
      this.options.spawner,
      "ssh-keyscan",
      ["-T", "10", "-p", String(resolved.port), "-t", "ed25519,ecdsa,rsa", "--", resolved.hostName],
      sshEnvironment(this.options.env),
    );
    const keys = parseKeyscan(result.stdout);
    if (keys.length > 0) return keys;
    // The "# host SSH-2.0-…" line means a server did answer. Without one, ssh would only wait out the same timeout.
    const answered = /^# .*SSH-/mu.test(result.stderr);
    const read = answered ? await this.keyFromSsh(resolved) : { keys, stderr: result.stderr };
    if (read.keys.length > 0) return read.keys;
    const reason = read.stderr
      .split(/\r?\n/u)
      .filter((line) => line.trim() && !line.startsWith("#"))
      .at(-1)
      ?.trim()
      .slice(0, 300);
    throw new Error(`The host did not offer a key. Check that it is running SSH.${reason ? ` (${reason})` : ""}`);
  }

  /**
   * Reads the server's key with ssh itself. The ssh-keyscan in Windows gives up on a server that offers the
   * sntrup761 key exchange, as OpenSSH servers do by default since 9.0, while the ssh next to it picks another one.
   */
  private async keyFromSsh(resolved: ResolvedHost): Promise<{ keys: ScannedKey[]; stderr: string }> {
    const dir = await mkdtemp(join(tmpdir(), "zli-host-key-"));
    try {
      const knownHosts = join(dir, "known_hosts");
      // The exit code says nothing here: a server that gave its key still refuses the sign-in.
      const { stderr } = await runToEnd(
        this.options.spawner,
        "ssh",
        readHostKeyArgs({ hostName: resolved.hostName, port: resolved.port, knownHosts }),
        sshEnvironment(this.options.env),
      );
      const saved = existsSync(knownHosts) ? await readFile(knownHosts, "utf8") : "";
      return { keys: parseKeyscan(saved), stderr };
    } finally {
      // Windows can hold the file for a moment after ssh is stopped.
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  }

  /** Whether any known_hosts file already names this host. ZLI never replaces a key that is there. */
  private async alreadyKnown(name: string): Promise<boolean> {
    for (const file of [...this.options.userKnownHosts, this.options.zliKnownHosts]) {
      if (!existsSync(file)) continue;
      const result = await runToEnd(
        this.options.spawner,
        "ssh-keygen",
        ["-F", name, "-f", file],
        sshEnvironment(this.options.env),
      );
      if (result.code === 0 && result.stdout.trim()) return true;
    }
    return false;
  }

  /** Whether a key for this host is trusted already. */
  async isKnown(host: string): Promise<boolean> {
    return this.alreadyKnown(knownHostsName(await this.resolve(host)));
  }

  /** Fetches the host's keys so the person can compare a fingerprint. Trusts nothing. */
  async scan(host: string): Promise<HostKeyScan> {
    const resolved = await this.resolve(host);
    const keys = await this.keys(resolved);
    return {
      host: SshHostAlias.parse(host),
      hostName: resolved.hostName,
      port: resolved.port,
      keys: keys.map(({ type, fingerprint }) => ({ type, fingerprint })),
    };
  }

  /**
   * Records the key of a sandbox reached through its provider's encrypted connection, under `alias`. That
   * connection has already proved which sandbox this is, so a key that changed when the provider moved the sandbox
   * replaces the old one.
   */
  async pin(alias: string, at: { hostName: string; port: number }): Promise<void> {
    const name = SshHostAlias.parse(alias);
    const keys = await this.keys(at);
    const path = this.options.zliKnownHosts;
    const current = existsSync(path) ? await readFile(path, "utf8") : "";
    const kept = current.split(/\r?\n/u).filter((line) => line && line.split(" ", 1)[0] !== name);
    const added = keys.map(({ type, base64 }) => `${name} ${type} ${base64}`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(`${path}.tmp`, `${[...kept, ...added].join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }

  /**
   * Adds the host's key to ZLI's own known_hosts, only when the fingerprint the person checked on the host
   * matches a key the host offers now, and only when no known_hosts file names the host yet.
   */
  async trust(input: HostKeyTrustInput): Promise<{ type: string; fingerprint: string }> {
    const wanted = normalizeFingerprint(input.fingerprint);
    if (!wanted) throw new Error("That is not a SHA256 fingerprint. It looks like SHA256: and 43 more characters.");
    const resolved = await this.resolve(input.host);
    const name = knownHostsName(resolved);
    if (await this.alreadyKnown(name)) {
      throw new Error(
        "A key for this host is already in known_hosts. ZLI does not replace keys; if it changed, fix known_hosts yourself.",
      );
    }
    const match = (await this.keys(resolved)).find((key) => key.fingerprint === wanted);
    if (!match) {
      throw new Error(
        "The host offered no key with that fingerprint. Nothing was trusted. Check the fingerprint on the host.",
      );
    }
    await mkdir(dirname(this.options.zliKnownHosts), { recursive: true });
    await appendFile(this.options.zliKnownHosts, `${name} ${match.type} ${match.base64}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return { type: match.type, fingerprint: match.fingerprint };
  }
}
