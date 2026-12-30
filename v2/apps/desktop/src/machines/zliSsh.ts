import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import {
  CLOUD_PROVIDER_PLANS,
  PASSWORD_REJECTED,
  type RemoteMachineConfig,
  type SshDirectTarget,
  SshHostAlias,
} from "@zli-v2/contracts";
import type { ConnectConfig } from "ssh2";

import { fingerprintOf, knownHostsName, parseKeyscan } from "./hostKeys.js";
import { sshEnvironment } from "./sshCommand.js";
import { runToEnd, type SshSpawner } from "./sshProcess.js";

/**
 * What ZLI keeps for hosts added by address (`user@host`): an SSH config file and a key of its own, in the app's
 * data folder. The person's ~/.ssh files are never read for these hosts and never written. The key is used only
 * for these hosts; ZLI adds it to a host's authorized_keys once, with the password typed for that, and from then
 * on signs in with the key alone.
 */
export class ZliSsh {
  readonly dir: string;
  readonly certsDir: string;
  readonly configPath: string;
  readonly keyPath: string;

  constructor(
    dataDir: string,
    private readonly options: { spawner: SshSpawner; env: NodeJS.ProcessEnv },
  ) {
    this.dir = join(dataDir, "ssh");
    this.certsDir = join(this.dir, "certs");
    this.configPath = join(this.dir, "config");
    this.keyPath = join(this.dir, "id_ed25519");
  }

  /** The config file a machine's ssh calls read, or undefined for a machine from the person's own SSH config. */
  configFor(machine: Pick<RemoteMachineConfig, "direct">): string | undefined {
    return machine.direct ? this.configPath : undefined;
  }

  /** Per-machine OpenSSH certificate path so multiple cloud hosts never overwrite each other's certificates. */
  certificatePath(host: string): string {
    const alias = SshHostAlias.parse(host);
    return join(this.certsDir, `${alias}-cert.pub`);
  }

  /** Whether a per-machine OpenSSH certificate file exists on disk for this host alias. */
  hasCertificate(host: string): boolean {
    return existsSync(this.certificatePath(host));
  }

  /**
   * The sign-in name a provider issued for one host when that name is itself the secret, as with Daytona's access
   * token. It lives here, next to ZLI's private key, and never in machines.json.
   */
  loginName(host: string): string | undefined {
    try {
      return readFileSync(this.#loginPath(host), "utf8").trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async writeLoginName(host: string, name: string): Promise<void> {
    if (!LOGIN_NAME.test(name)) throw new Error("Provider returned a malformed SSH access token.");
    await mkdir(this.certsDir, { recursive: true, mode: 0o700 });
    const path = this.#loginPath(host);
    await writeFile(`${path}.tmp`, `${name}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }

  #loginPath(host: string): string {
    return join(this.certsDir, `${SshHostAlias.parse(host)}-login`);
  }

  /** Rewrites ZLI's SSH config from the machines added by address, binding each machine's own CertificateFile. */
  async writeConfig(machines: readonly RemoteMachineConfig[]): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.pruneCertificates(machines);
    const temporary = `${this.configPath}.tmp`;
    const text = sshConfigText(
      machines,
      this.keyPath,
      (machine) => (this.hasCertificate(machine.host) ? this.certificatePath(machine.host) : undefined),
      (machine) => (machine.cloud ? this.loginName(machine.host) : undefined),
    );
    await writeFile(temporary, text, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.configPath);
  }

  /**
   * Writes a provider-issued OpenSSH certificate for one specific host alias into ZLI's per-machine certs folder.
   * Removes any legacy shared `id_ed25519-cert.pub` so OpenSSH never sends one host's cert to another host.
   */
  async writeCertificate(host: string, certificate: string): Promise<string> {
    const clean = certificate.replace(/[\r\n]+/gu, " ").trim();
    if (!clean) throw new Error("Provider returned an empty SSH certificate.");
    await mkdir(this.certsDir, { recursive: true, mode: 0o700 });
    await rm(`${this.keyPath}-cert.pub`, { force: true }).catch(() => undefined);
    const certPath = this.certificatePath(host);
    const temporary = `${certPath}.tmp`;
    await writeFile(temporary, `${clean}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, certPath);
    return certPath;
  }

  /** Removes certificates and sign-in names belonging to hosts that are no longer configured. */
  async pruneCertificates(machines: readonly RemoteMachineConfig[]): Promise<void> {
    if (!existsSync(this.certsDir)) return;
    const keep = new Set(machines.flatMap((machine) => [`${machine.host}-cert.pub`, `${machine.host}-login`]));
    const entries = await readdir(this.certsDir).catch(() => []);
    for (const entry of entries) {
      if ((entry.endsWith("-cert.pub") || entry.endsWith("-login")) && !keep.has(entry)) {
        await rm(join(this.certsDir, entry), { force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * Appends a provider-supplied known_hosts line (such as a @cert-authority CA line or a pinned host key) to ZLI's
   * own known_hosts file. Refuses a conflicting host key for an already-pinned host unless `replace` is set, which
   * drops every key pinned for that host and port.
   */
  async addKnownHostsLine(
    knownHostsPath: string,
    line: string,
    options: { replace?: boolean | undefined } = {},
  ): Promise<void> {
    const clean = validateKnownHostsLine(line);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const current = existsSync(knownHostsPath) ? await readFile(knownHostsPath, "utf8") : "";
    let lines = current.split(/\r?\n/u).filter(Boolean);
    const incoming = parsePinnedHostKey(clean);
    if (incoming && options.replace) {
      lines = lines.filter((entry) => parsePinnedHostKey(entry)?.host !== incoming.host);
    }
    if (lines.includes(clean)) return;
    if (incoming) {
      for (const existingLine of lines) {
        const existing = parsePinnedHostKey(existingLine);
        if (existing && existing.host === incoming.host && existing.type === incoming.type) {
          if (existing.base64 === incoming.base64) return;
          throw new Error(
            `A different ${incoming.type} host key is already pinned for ${incoming.host} in ZLI's known_hosts. Verify the host before removing the old entry.`,
          );
        }
      }
    }
    const temporary = `${knownHostsPath}.tmp`;
    await writeFile(temporary, `${[...lines, clean].join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, knownHostsPath);
  }

  /** ZLI's public key, made the first time it is needed. No passphrase: ZLI has no terminal to ask for one. */
  async publicKey(): Promise<string> {
    if (!existsSync(this.keyPath)) {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const result = await runToEnd(
        this.options.spawner,
        "ssh-keygen",
        ["-q", "-t", "ed25519", "-N", "", "-C", keyComment(), "-f", this.keyPath],
        sshEnvironment(this.options.env),
      );
      if (result.code !== 0) throw new Error(result.stderr.trim() || "ssh-keygen could not make ZLI's key.");
      await chmod(this.keyPath, 0o600).catch(() => undefined);
    }
    const key = (await readFile(`${this.keyPath}.pub`, "utf8")).trim();
    if (!PUBLIC_KEY.test(key)) throw new Error("ZLI's public key file is not an ed25519 key.");
    return key;
  }

  /** Fingerprints of the keys known_hosts already trusts for this host. A password goes only to one of these. */
  async trustedKeys(target: SshDirectTarget, knownHostsFiles: readonly string[]): Promise<TrustedKey[]> {
    const name = knownHostsName({ hostName: target.hostName, port: target.port });
    const found: TrustedKey[] = [];
    for (const file of knownHostsFiles) {
      if (!existsSync(file)) continue;
      const result = await runToEnd(
        this.options.spawner,
        "ssh-keygen",
        ["-F", name, "-f", file],
        sshEnvironment(this.options.env),
      );
      if (result.code === 0) {
        found.push(...parseKeyscan(result.stdout).map(({ type, fingerprint }) => ({ type, fingerprint })));
      }
    }
    return found;
  }
}

/** A host key known_hosts trusts: its type, which picks the algorithm to ask for, and its SHA256 fingerprint. */
export type TrustedKey = { type: string; fingerprint: string };

/**
 * The host key algorithms that prove the host holds one of these keys. A host offers several keys and the client
 * picks one, so the client must ask only for the kinds it trusts, as OpenSSH does from known_hosts.
 */
export function hostKeyAlgorithms(keys: readonly TrustedKey[]): string[] {
  const algorithms = keys.flatMap((key) =>
    key.type === "ssh-rsa" ? ["rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"] : [key.type],
  );
  return [...new Set(algorithms)];
}

/** No space, quote, or `%`, which ssh_config would read as more than a name. */
const LOGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._~+/=:-]{7,1023}$/u;
const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [A-Za-z0-9@._-]{1,100})?$/u;

function keyComment(): string {
  const name = hostname()
    .replace(/[^A-Za-z0-9._-]/gu, "")
    .slice(0, 60);
  return `zli@${name || "desktop"}`;
}

/** ssh_config quoting: forward slashes, double quotes. Paths with a double quote are refused. */
function configPath(path: string): string {
  const normalized = path.replace(/\\/gu, "/");
  if (normalized.includes('"')) throw new Error("ZLI's data folder path cannot contain a double quote.");
  return `"${normalized}"`;
}

const HOST_KEY_TYPE = /^[A-Za-z0-9@._-]+$/u;
const HOST_KEY_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;
const CERT_AUTHORITY_PATTERN = /^[A-Za-z0-9.*:[\]-]+$/u;

function parsePublicKeyMaterial(raw: string, errorMessage: string): { type: string; base64: string } {
  if (/[\r\n]/u.test(raw)) throw new Error(errorMessage);
  const parts = raw.trim().split(/\s+/u);
  const type = parts[0];
  const base64 = parts[1];
  if (!type || !base64 || !HOST_KEY_TYPE.test(type) || !HOST_KEY_BASE64.test(base64)) {
    throw new Error(errorMessage);
  }
  return { type, base64 };
}

/**
 * Formats a provider-supplied OpenSSH public host key (`<type> <base64>[ <comment>]`) into a strict known_hosts
 * line pinned to `hostName` and `port`. Rejects malformed keys or line-injection attempts.
 */
export function formatKnownHostsKeyLine(hostName: string, port: number, hostKey: string): string {
  const { type, base64 } = parsePublicKeyMaterial(hostKey, "Provider returned a malformed SSH host key.");
  const name = knownHostsName({ hostName, port });
  return `${name} ${type} ${base64}`;
}

/**
 * Formats a provider-supplied OpenSSH host CA public key (`<type> <base64>[ <comment>]`) into a strict
 * `@cert-authority` known_hosts line scoped to `hostName` and `port` (`[host]:port` when port is not 22).
 */
export function formatCertAuthorityLine(hostName: string, port: number, publicKey: string): string {
  const { type, base64 } = parsePublicKeyMaterial(publicKey, "Provider returned a malformed SSH CA public key.");
  const name = knownHostsName({ hostName, port });
  return `@cert-authority ${name} ${type} ${base64}`;
}

function validateKnownHostsLine(line: string): string {
  if (/[\r\n]/u.test(line)) throw new Error("Refusing multi-line known_hosts entry.");
  const clean = line.trim();
  const parts = clean.split(/\s+/u);
  if (parts[0] === "@cert-authority") {
    const [, pattern, type, base64] = parts;
    if (
      !pattern ||
      pattern === "*" ||
      !CERT_AUTHORITY_PATTERN.test(pattern) ||
      !type ||
      !base64 ||
      !HOST_KEY_TYPE.test(type) ||
      !HOST_KEY_BASE64.test(base64)
    ) {
      throw new Error("Provider returned a malformed @cert-authority known_hosts line.");
    }
    return `@cert-authority ${pattern} ${type} ${base64}`;
  }
  const [host, type, base64] = parts;
  if (!host || host.startsWith("@") || !type || !base64 || !HOST_KEY_TYPE.test(type) || !HOST_KEY_BASE64.test(base64)) {
    throw new Error("Provider returned a malformed known_hosts line.");
  }
  return `${host} ${type} ${base64}`;
}

function parsePinnedHostKey(line: string): { host: string; type: string; base64: string } | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("@")) return undefined;
  const [host, type, base64] = trimmed.split(/\s+/u);
  if (!host || !type || !base64) return undefined;
  return { host, type, base64 };
}

function hasOwnKeyName({ cloud }: RemoteMachineConfig): boolean {
  if (!cloud) return false;
  const { sshAccess, kind } = CLOUD_PROVIDER_PLANS[cloud.provider];
  return sshAccess === "tunnel" || kind === "server";
}

export function sshConfigText(
  machines: readonly RemoteMachineConfig[],
  keyPath: string,
  certPathFor?: (machine: RemoteMachineConfig) => string | undefined,
  loginNameFor?: (machine: RemoteMachineConfig) => string | undefined,
): string {
  const blocks = machines.flatMap((machine) => {
    if (!machine.direct) return [];
    const certPath = certPathFor?.(machine);
    return [
      [
        `Host ${machine.host}`,
        `  HostName ${machine.direct.hostName}`,
        `  User ${loginNameFor?.(machine) ?? machine.direct.user}`,
        `  Port ${machine.direct.port}`,
        // A tunnel's port and a server's address can belong to another machine later; the alias cannot.
        ...(hasOwnKeyName(machine) ? [`  HostKeyAlias ${machine.host}`] : []),
        `  IdentityFile ${configPath(keyPath)}`,
        ...(certPath ? [`  CertificateFile ${configPath(certPath)}`] : []),
        // Keep ssh-agent keys from consuming MaxAuthTries before ZLI's provisioned key/cert is offered.
        ...(certPath || machine.cloud ? ["  IdentitiesOnly yes"] : []),
      ].join("\n"),
    ];
  });
  return [
    "# Written by ZLI for machines added by address. Edits here are replaced; remove the machine in ZLI instead.",
    ...blocks,
    "",
  ].join("\n\n");
}

/**
 * The one command run with a password: adds ZLI's public key to authorized_keys unless it is there already. The
 * key is checked against a strict pattern first, so it is one quoted word for the host's shell.
 */
export function authorizeKeyCommand(publicKey: string): string {
  if (!PUBLIC_KEY.test(publicKey)) throw new Error("Refusing to send a key that is not ZLI's ed25519 key.");
  return [
    "umask 077",
    "mkdir -p ~/.ssh",
    "touch ~/.ssh/authorized_keys",
    "chmod 700 ~/.ssh",
    "chmod 600 ~/.ssh/authorized_keys",
    `grep -qxF '${publicKey}' ~/.ssh/authorized_keys || printf '%s\\n' '${publicKey}' >> ~/.ssh/authorized_keys`,
  ].join(" && ");
}

export type PasswordSignInDeps = {
  /** Stands in for ssh2 in tests. */
  connect?: (config: ConnectConfig, command: string) => Promise<{ code: number | null; stderr: string }>;
};

export class HostNotTrustedError extends Error {
  constructor() {
    super("The host's key does not match the one ZLI trusts, so the password was not sent.");
  }
}

/**
 * Signs in with the password once and adds ZLI's key. The password is sent only when the host proves it holds a
 * key known_hosts already trusts; otherwise the connection ends before authentication starts.
 */
export async function authorizeWithPassword(
  input: { target: SshDirectTarget; password: string; publicKey: string; trusted: readonly TrustedKey[] },
  deps: PasswordSignInDeps = {},
): Promise<void> {
  if (input.trusted.length === 0) throw new HostNotTrustedError();
  let hostChecked = false;
  let hostTrusted = false;
  const config: ConnectConfig = {
    host: input.target.hostName,
    port: input.target.port,
    username: input.target.user,
    password: input.password,
    tryKeyboard: true,
    readyTimeout: 20_000,
    algorithms: { serverHostKey: hostKeyAlgorithms(input.trusted) as never },
    hostVerifier: (key: Buffer) => {
      hostChecked = true;
      const fingerprint = fingerprintOf(key.toString("base64"));
      hostTrusted = input.trusted.some((trusted) => trusted.fingerprint === fingerprint);
      return hostTrusted;
    },
  };
  const command = authorizeKeyCommand(input.publicKey);
  try {
    const result = await (deps.connect ?? connectAndRun)(config, command);
    if (result.code !== 0) {
      throw new Error(`The host did not accept ZLI's key. ${result.stderr.trim().split("\n").at(-1) ?? ""}`.trim());
    }
  } catch (error) {
    if (hostChecked && !hostTrusted) throw new HostNotTrustedError();
    const message = error instanceof Error ? error.message : String(error);
    if (/authentication methods failed|All configured authentication/iu.test(message)) {
      throw new Error(PASSWORD_REJECTED);
    }
    throw error;
  }
}

async function connectAndRun(config: ConnectConfig, command: string): Promise<{ code: number | null; stderr: string }> {
  const { Client } = await import("ssh2");
  return new Promise((resolve, reject) => {
    const client = new Client();
    let stderr = "";
    client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => {
      // Servers that ask for the password through keyboard-interactive get the same password, once per prompt.
      finish(prompts.map(() => String(config.password ?? "")));
    });
    client.once("ready", () => {
      client.exec(command, (error, stream) => {
        if (error) {
          client.end();
          reject(error);
          return;
        }
        stream.stderr.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString()).slice(-2_000);
        });
        stream.on("data", () => undefined);
        stream.once("close", (code: number | null) => {
          client.end();
          resolve({ code, stderr });
        });
      });
    });
    client.once("error", reject);
    client.connect(config);
  });
}
