import type { MachineProblem, RemoteLauncherCommand, SshHostAlias } from "@zli-v2/contracts";

/**
 * What ZLI asks the host's launcher to do. Besides these, ZLI runs only SETUP_COMMAND, which reads one of the two
 * fixed scripts in hostSetup.ts from stdin.
 */
export type LauncherVerb = "status" | "start" | "stop" | "connect";

/** A POSIX shell reading its script from stdin. Two plain words, so every login shell passes them on unchanged. */
export const SETUP_COMMAND = "sh -s";

/**
 * Options that override the person's SSH config for ZLI's connections. Their config still picks the user,
 * key, port, and any jump host; these only switch things off. OpenSSH keeps the first value it reads for an
 * option, and command-line options are read before any config file.
 */
export const SSH_HARDENING_OPTIONS: readonly string[] = [
  // Unknown hosts fail instead of being added, and a changed key fails instead of being replaced.
  "StrictHostKeyChecking=yes",
  "UpdateHostKeys=no",
  "CheckHostIP=no",
  // Never prompt: ZLI has no terminal for a password or passphrase. Keys come from the agent or key files.
  "BatchMode=yes",
  // Nothing from this computer reaches the host: no agent, X11, ports, tunnels, or GSSAPI credentials.
  "ForwardAgent=no",
  "ForwardX11=no",
  "ForwardX11Trusted=no",
  "ClearAllForwardings=yes",
  "Tunnel=no",
  "GSSAPIDelegateCredentials=no",
  "PermitLocalCommand=no",
  // A shared master connection could carry another session's forwardings.
  "ControlMaster=no",
  "ControlPath=none",
  "RequestTTY=no",
  "RemoteCommand=none",
  "ConnectTimeout=15",
  "ServerAliveInterval=15",
  "ServerAliveCountMax=3",
  "LogLevel=ERROR",
];

/** Quotes a path for an ssh_config value. Paths with a double quote are refused rather than escaped. */
function configPath(path: string): string {
  const normalized = path.replace(/\\/gu, "/");
  if (normalized.includes('"')) throw new Error("Known hosts path cannot contain a double quote.");
  return `"${normalized}"`;
}

/**
 * The person's own known_hosts files stay in use; ZLI adds one file of its own for hosts trusted from the
 * app, so trusting a host in ZLI never edits the person's files.
 */
export function knownHostsOption(userKnownHosts: readonly string[], zliKnownHosts: string): string {
  return `UserKnownHostsFile=${[...userKnownHosts, zliKnownHosts].map(configPath).join(" ")}`;
}

export function remoteInvocation(launcher: RemoteLauncherCommand, verb: LauncherVerb): string {
  // Both parts are checked against a strict pattern, so the host's shell sees two plain words.
  return `${launcher} ${verb}`;
}

export function sshArgs(input: {
  host: SshHostAlias;
  knownHosts: string;
  launcher: RemoteLauncherCommand;
  verb: LauncherVerb;
  configFile?: string | undefined;
}): string[] {
  return sshArgsFor({ ...input, command: remoteInvocation(input.launcher, input.verb) });
}

/** The same locked-down ssh invocation, running ZLI's setup shell instead of a launcher verb. */
export function setupSshArgs(input: {
  host: SshHostAlias;
  knownHosts: string;
  configFile?: string | undefined;
}): string[] {
  return sshArgsFor({ ...input, command: SETUP_COMMAND });
}

/**
 * An ssh connection that runs nothing and carries one port of this computer to one port of the host. The port is
 * opened for this computer only.
 */
export function forwardSshArgs(input: {
  host: SshHostAlias;
  knownHosts: string;
  localPort: number;
  remotePort: number;
  configFile?: string | undefined;
}): string[] {
  const port = (value: number) => {
    if (!Number.isInteger(value) || value < 1 || value > 65_535) throw new Error("That is not a port.");
    return value;
  };
  return [
    ...(input.configFile ? ["-F", input.configFile] : []),
    "-N",
    "-T",
    "-a",
    "-x",
    "-k",
    // ClearAllForwardings would drop the forward asked for here too.
    ...SSH_HARDENING_OPTIONS.filter((option) => option !== "ClearAllForwardings=yes").flatMap((option) => [
      "-o",
      option,
    ]),
    "-o",
    "GatewayPorts=no",
    "-o",
    input.knownHosts,
    "-L",
    `127.0.0.1:${port(input.localPort)}:127.0.0.1:${port(input.remotePort)}`,
    "--",
    input.host,
  ];
}

/**
 * `configFile` is ZLI's own SSH config, for a host added by address; it replaces ~/.ssh/config for that call only.
 */
function sshArgsFor(input: {
  host: SshHostAlias;
  knownHosts: string;
  command: string;
  configFile?: string | undefined;
}): string[] {
  return [
    ...(input.configFile ? ["-F", input.configFile] : []),
    "-T",
    "-a",
    "-x",
    "-k",
    ...SSH_HARDENING_OPTIONS.flatMap((option) => ["-o", option]),
    "-o",
    input.knownHosts,
    "--",
    input.host,
    input.command,
  ];
}

/**
 * A connection made only to learn a server's key, which ssh saves to `knownHosts` before it signs in. `-F none`
 * keeps the person's config out of it, and no way to sign in is offered.
 */
export function readHostKeyArgs(input: { hostName: string; port: number; knownHosts: string }): string[] {
  // ssh keeps the first value given for an option, so these come before the shared ones.
  const options = [
    "StrictHostKeyChecking=accept-new",
    knownHostsOption([], input.knownHosts),
    "GlobalKnownHostsFile=none",
    "PreferredAuthentications=none",
    "PubkeyAuthentication=no",
    "IdentityAgent=none",
    "ConnectTimeout=10",
    ...SSH_HARDENING_OPTIONS,
  ];
  return [
    "-F",
    "none",
    "-T",
    "-a",
    "-x",
    "-k",
    ...options.flatMap((option) => ["-o", option]),
    "-l",
    "zli",
    "-p",
    String(input.port),
    "--",
    input.hostName,
    // Ends the session at once on a server that lets anyone in.
    "exit",
  ];
}

/**
 * The environment ssh runs with. Only what ssh needs to find its config, keys, and agent: SendEnv in a config
 * can only send variables that exist, so API keys and tokens in ZLI's own environment never reach the host.
 */
const SSH_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "ComSpec",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SSH_AUTH_SOCK",
  "TEMP",
  "TMP",
  "TMPDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "PROGRAMDATA",
];

export function sshEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of SSH_ENV_ALLOWLIST) {
    const value = env[name];
    if (value !== undefined) result[name] = value;
  }
  result.LANG = "C";
  result.LC_ALL = "C";
  return result;
}

/** Reads why ssh failed from its exit code and error output. Undefined when ssh itself succeeded. */
export function classifySshFailure(exitCode: number | null, stderr: string): MachineProblem | undefined {
  const text = stderr.trim();
  const detail = text.split(/\r?\n/u).filter(Boolean).slice(-3).join(" ").slice(0, 600);
  // ssh itself fails with 255. Any other code is the host's own command, whose words only look like ssh's.
  if (exitCode !== null && exitCode !== 0 && exitCode !== 255 && exitCode !== 127) {
    return { code: "other", message: detail || `The host's launcher exited with code ${String(exitCode)}.` };
  }
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed|host key mismatch/iu.test(text)) {
    return {
      code: "host-key-changed",
      message:
        "The host's key does not match the one you trusted before. ZLI will not connect. Check with the host's owner, then fix known_hosts yourself.",
    };
  }
  if (/No .*host key is known|Host key verification failed/iu.test(text)) {
    return {
      code: "host-unknown",
      message: "This host's key is not trusted yet. Check its fingerprint before connecting.",
    };
  }
  if (/Permission denied|Too many authentication failures|no matching host key type/iu.test(text)) {
    return {
      code: "auth-failed",
      message: `SSH could not sign in. Load your key into ssh-agent or check the Host entry. ${detail}`.trim(),
    };
  }
  if (
    /Could not resolve hostname|Connection refused|timed out|No route to host|Network is unreachable|Connection closed|Connection reset/iu.test(
      text,
    )
  ) {
    return { code: "unreachable", message: `The host could not be reached. ${detail}`.trim() };
  }
  if (exitCode === 127 || /command not found|No such file or directory/iu.test(text)) {
    return {
      code: "not-installed",
      message:
        "ZLI's launcher was not found on the host. Remove this machine and add it again so ZLI can install itself there, or set the launcher's full path.",
    };
  }
  if (exitCode === 0) return undefined;
  if (exitCode === 255) return { code: "unreachable", message: detail || "SSH failed." };
  return { code: "other", message: detail || `The host's launcher exited with code ${String(exitCode)}.` };
}
