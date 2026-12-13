import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import { PASSWORD_REJECTED, type RemoteMachineConfig, type SshDirectTarget } from "@zli-v2/contracts";
import { Client, type ConnectConfig } from "ssh2";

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
  readonly configPath: string;
  readonly keyPath: string;

  constructor(
    dataDir: string,
    private readonly options: { spawner: SshSpawner; env: NodeJS.ProcessEnv },
  ) {
    this.dir = join(dataDir, "ssh");
    this.configPath = join(this.dir, "config");
    this.keyPath = join(this.dir, "id_ed25519");
  }

  /** The config file a machine's ssh calls read, or undefined for a machine from the person's own SSH config. */
  configFor(machine: Pick<RemoteMachineConfig, "direct">): string | undefined {
    return machine.direct ? this.configPath : undefined;
  }

  /** Rewrites ZLI's SSH config from the machines added by address. */
  async writeConfig(machines: readonly RemoteMachineConfig[]): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const temporary = `${this.configPath}.tmp`;
    await writeFile(temporary, sshConfigText(machines, this.keyPath), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.configPath);
  }

  /** Writes a provider-issued OpenSSH certificate next to ZLI's key so OpenSSH presents it automatically. */
  async writeCertificate(certificate: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const certPath = `${this.keyPath}-cert.pub`;
    const temporary = `${certPath}.tmp`;
    await writeFile(temporary, `${certificate.trim()}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, certPath);
  }

  /** Appends a provider-supplied known_hosts line (such as a @cert-authority line) to ZLI's own known_hosts file. */
  async addKnownHostsLine(knownHostsPath: string, line: string): Promise<void> {
    const clean = line.replace(/[\r\n]+/gu, " ").trim();
    if (!clean) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const current = existsSync(knownHostsPath) ? await readFile(knownHostsPath, "utf8") : "";
    const lines = current.split(/\r?\n/u).filter(Boolean);
    if (lines.includes(clean)) return;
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

export function sshConfigText(machines: readonly RemoteMachineConfig[], keyPath: string): string {
  const blocks = machines.flatMap((machine) =>
    machine.direct
      ? [
          [
            `Host ${machine.host}`,
            `  HostName ${machine.direct.hostName}`,
            `  User ${machine.direct.user}`,
            `  Port ${machine.direct.port}`,
            `  IdentityFile ${configPath(keyPath)}`,
          ].join("\n"),
        ]
      : [],
  );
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

function connectAndRun(config: ConnectConfig, command: string): Promise<{ code: number | null; stderr: string }> {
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
