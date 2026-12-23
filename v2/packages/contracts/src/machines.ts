import * as z from "zod";

/**
 * Machines: where a runtime runs. "local" is the runtime the desktop app starts on this computer. A remote
 * machine is a Linux host the person already reaches with OpenSSH under a named Host entry; its runtime is
 * started there and reached only through `ssh <alias> zli-remote connect`, so no port is opened anywhere.
 */

export const LOCAL_MACHINE_ID = "local" as const;

/**
 * An SSH alias as written after `Host` in ~/.ssh/config, or a plain host name. A leading dash would read as
 * an ssh option, and spaces, quotes, wildcards, and `@` or `:` are refused so the alias is passed through as
 * one word that names one host.
 */
export const SshHostAlias = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u, "Use the Host name from your SSH config, such as devbox.");
export type SshHostAlias = z.infer<typeof SshHostAlias>;

/** The command on the host that runs ZLI's remote launcher. A path or a name on the login shell's PATH. */
export const RemoteLauncherCommand = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_~./-]{1,200}$/u, "Use a command name or path without spaces or quotes.")
  .refine((value) => !value.startsWith("-"), "The command cannot start with a dash.");
export type RemoteLauncherCommand = z.infer<typeof RemoteLauncherCommand>;

/**
 * The launcher ZLI installs and keeps updated on the host itself, in the person's home folder. A machine whose
 * launcher is anything else was set up by hand, and ZLI never installs over it.
 */
export const MANAGED_REMOTE_LAUNCHER = "~/.zli/bin/zli-remote";

export const DEFAULT_REMOTE_LAUNCHER = MANAGED_REMOTE_LAUNCHER;

export const RemoteMachineId = z.string().regex(/^(?:ssh:[A-Za-z0-9]|peer:[A-Za-z0-9_-])[A-Za-z0-9._-]{0,127}$/u);
export type RemoteMachineId = z.infer<typeof RemoteMachineId>;

export const MachineId = z.union([z.literal(LOCAL_MACHINE_ID), RemoteMachineId]);
export type MachineId = z.infer<typeof MachineId>;

export function remoteMachineId(host: SshHostAlias): RemoteMachineId {
  return `ssh:${SshHostAlias.parse(host)}`;
}

export function peerMachineId(peerId: string): RemoteMachineId {
  return RemoteMachineId.parse(`peer:${peerId}`);
}

/**
 * A host added by address, `user@host` or `user@host:port`, instead of by a Host entry in ~/.ssh/config. ZLI
 * writes these into an SSH config file of its own, so the person never edits theirs.
 */
export const SshDirectTarget = z.object({
  user: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u)
    .refine((value) => !value.startsWith("-")),
  /** A DNS name or IPv4 address. */
  hostName: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/u),
  port: z.number().int().min(1).max(65_535),
});
export type SshDirectTarget = z.infer<typeof SshDirectTarget>;

/** Reads `user@host` or `user@host:port`. Undefined for anything else, such as a Host name from the SSH config. */
export function parseSshAddress(text: string): SshDirectTarget | undefined {
  const match = /^([^@\s]+)@([^:@\s]+)(?::([0-9]{1,5}))?$/u.exec(text.trim());
  if (!match) return undefined;
  const parsed = SshDirectTarget.safeParse({ user: match[1], hostName: match[2], port: Number(match[3] ?? 22) });
  return parsed.success ? parsed.data : undefined;
}

/** How a target is written for people: `user@host`, with the port when it is not 22. */
export function formatSshAddress(target: SshDirectTarget): string {
  return `${target.user}@${target.hostName}${target.port === 22 ? "" : `:${target.port}`}`;
}

/** The Host name ZLI gives a target in its own SSH config. */
export function directHostAlias(target: SshDirectTarget): SshHostAlias {
  return SshHostAlias.parse(target.port === 22 ? target.hostName : `${target.hostName}-${target.port}`);
}

/** A Host name from the SSH config, such as `devbox`, or an address, such as `me@192.168.1.50`. */
export const SshHostOrAddress = z
  .string()
  .trim()
  .refine(
    (value) => SshHostAlias.safeParse(value).success || parseSshAddress(value) !== undefined,
    "Use user@address, such as me@192.168.1.50, or a Host name from your SSH config, such as devbox.",
  );

/** The machine id a Host name or an address gets once added. */
export function remoteMachineIdFor(hostOrAddress: string): RemoteMachineId {
  const target = parseSshAddress(hostOrAddress);
  return remoteMachineId(target ? directHostAlias(target) : hostOrAddress.trim());
}

export const CloudProviderId = z.enum(["instabox", "boat"]);
export type CloudProviderId = z.infer<typeof CloudProviderId>;

export const CloudMachineState = z.enum(["creating", "running", "paused", "stopped", "error", "deleting", "unknown"]);
export type CloudMachineState = z.infer<typeof CloudMachineState>;

export const CloudMachineSpecs = z.object({
  vcpus: z.number().int().positive().optional(),
  memGiB: z.number().positive().optional(),
  diskGiB: z.number().positive().optional(),
});
export type CloudMachineSpecs = z.infer<typeof CloudMachineSpecs>;

/** Non-secret cloud metadata attached to a remote machine provisioned or resumed through a cloud provider. */
export const CloudMachineMeta = z.object({
  provider: CloudProviderId,
  remoteId: z.string().trim().min(1).max(128),
  state: CloudMachineState.default("unknown"),
  templateId: z.string().trim().min(1).max(128).optional(),
  specs: CloudMachineSpecs.optional(),
  autoPauseMinutes: z.number().int().positive().optional(),
  /** ISO-8601 expiry timestamp when the provider issued a short-lived SSH certificate (e.g. InstaBox). */
  sshCertExpiresAt: z.string().optional(),
});
export type CloudMachineMeta = z.infer<typeof CloudMachineMeta>;

export const PeerHostPlatform = z.enum(["macos", "windows", "linux"]);
export type PeerHostPlatform = z.infer<typeof PeerHostPlatform>;

export const PeerProjectPermission = z.enum(["read", "collaborate"]);
export type PeerProjectPermission = z.infer<typeof PeerProjectPermission>;

/**
 * Host-enforced access grant for a paired ZLI desktop peer.
 * - "projects": strictly scoped to the listed projectIds (never exposes terminals or arbitrary filesystem).
 * - "full": explicit trusted full control (all projects, terminals, and remote runtime), for your own computers.
 */
export const PeerGrant = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("projects"),
    projectIds: z.array(z.string().min(1).max(128)).min(1).max(100),
    permission: PeerProjectPermission,
  }),
  z.object({
    mode: z.literal("full"),
  }),
]);
export type PeerGrant = z.infer<typeof PeerGrant>;

/** Said to someone on a shared project who tries to steer a buddy, and shown in place of the message box. */
export const BUDDY_CHAT =
  "This chat belongs to one of the host's buddies. You can read it, but only the host can message or control it.";

/**
 * Whether a chat or terminal agent works for a buddy: the buddy's own chats and jobs, which run unattended, and any
 * agent one of those started, however many steps down. A chat that carries on from one, as after a switch of model,
 * still holds the buddy's conversation and permission, so it counts too.
 */
export function worksForBuddy(
  state: {
    threads: readonly {
      threadId: string;
      startedBy?: string | undefined;
      continues?: string | undefined;
      unattended?: true | undefined;
      forBuddy?: true | undefined;
    }[];
    terminals: readonly { terminalId: string; startedBy?: string | undefined; forBuddy?: true | undefined }[];
  },
  agentId: string,
): boolean {
  const seen = new Set<string>();
  const next = [agentId];
  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const current = id;
    const thread = state.threads.find((entry) => entry.threadId === current);
    // Both are followed: a chat started under a terminal's id must not hide who started that terminal.
    const terminal = state.terminals.find((entry) => entry.terminalId === current);
    if (thread?.unattended || thread?.forBuddy || terminal?.forBuddy) return true;
    for (const id of [thread?.startedBy, thread?.continues, terminal?.startedBy]) if (id) next.push(id);
  }
  return false;
}

export const PeerTransportKind = z.enum(["lan", "relay"]);
export type PeerTransportKind = z.infer<typeof PeerTransportKind>;

/** Non-secret metadata for a paired ZLI desktop peer saved on the client machine. Credentials stay in the OS keychain. */
export const PeerMachineMeta = z.object({
  peerId: z.string().min(1).max(100),
  hostName: z.string().trim().min(1).max(80),
  hostPlatform: PeerHostPlatform,
  serverPublicKey: z.string().min(1).max(100),
  fingerprint: z.string().min(1).max(64),
  hosts: z.array(z.string().min(1).max(253)).max(8).default([]),
  port: z.number().int().min(1).max(65_535).optional(),
  relayUrl: z.string().url().max(512).optional(),
  relayRoom: z.string().min(1).max(128).optional(),
  grant: PeerGrant,
  lastTransport: PeerTransportKind.optional(),
});
export type PeerMachineMeta = z.infer<typeof PeerMachineMeta>;

/** A saved remote machine. Nothing secret: keys, API tokens, and passwords are never written here. */
export const RemoteMachineConfig = z.object({
  machineId: RemoteMachineId,
  host: SshHostAlias,
  label: z.string().trim().min(1).max(60),
  launcher: RemoteLauncherCommand.default(DEFAULT_REMOTE_LAUNCHER),
  /** Set when the machine was added by address; `host` is then the name in ZLI's own SSH config. */
  direct: SshDirectTarget.optional(),
  /** Set when the machine is backed by a cloud sandbox provider such as InstaBox or Boat. */
  cloud: CloudMachineMeta.optional(),
  /** Set when the machine is another ZLI desktop paired via one-time invite and host approval. */
  peer: PeerMachineMeta.optional(),
});
export type RemoteMachineConfig = z.infer<typeof RemoteMachineConfig>;

export const RemoteMachineInput = z.object({
  host: SshHostOrAddress,
  label: z.string().trim().max(60).optional(),
  launcher: RemoteLauncherCommand.optional(),
});
export type RemoteMachineInput = z.infer<typeof RemoteMachineInput>;

/**
 * The SSH link and the runtime are told apart. `disconnected` means the link dropped and the runtime is most
 * likely still running on the host; `stopped` means the host said its runtime is not running.
 */
export const MachineLinkState = z.enum(["idle", "checking", "connecting", "connected", "disconnected", "failed"]);
export type MachineLinkState = z.infer<typeof MachineLinkState>;

export const MachineRuntimeState = z.enum(["unknown", "running", "stopped"]);
export type MachineRuntimeState = z.infer<typeof MachineRuntimeState>;

export const MachineProblemCode = z.enum([
  /** The host's key is not in known_hosts. Nothing ran on the host. */
  "host-unknown",
  /** The host's key differs from the one in known_hosts. ZLI refuses to connect. */
  "host-key-changed",
  "auth-failed",
  "unreachable",
  /** The launcher command is missing on the host. */
  "not-installed",
  /** The host has no Node.js 24 or newer for ZLI to run on. */
  "needs-node",
  /** The host is not a Linux machine ZLI can install itself on. */
  "unsupported-host",
  /** Copying or checking ZLI's files on the host failed. Nothing was replaced. */
  "install-failed",
  /** The host's runtime speaks another protocol version. */
  "incompatible",
  /** The runtime on the host was replaced by another one (its data was reset). */
  "runtime-replaced",
  /** The host revoked this computer's pairing. */
  "revoked",
  /** The host declined the join request. */
  "approval-declined",
  "other",
]);
export type MachineProblemCode = z.infer<typeof MachineProblemCode>;

export const MachineProblem = z.object({ code: MachineProblemCode, message: z.string().min(1).max(2_000) });
export type MachineProblem = z.infer<typeof MachineProblem>;

export const MachineSummary = z.object({
  machineId: MachineId,
  kind: z.enum(["local", "ssh", "peer"]),
  label: z.string().min(1),
  host: SshHostAlias.optional(),
  /** `user@host` for a machine added by address. ZLI then signs in with its own key, set up with a password once. */
  address: z.string().optional(),
  cloud: CloudMachineMeta.optional(),
  peer: PeerMachineMeta.optional(),
  link: MachineLinkState,
  runtime: MachineRuntimeState,
  problem: MachineProblem.optional(),
});
export type MachineSummary = z.infer<typeof MachineSummary>;

export const SshDiscoveredHost = z.object({
  alias: SshHostAlias,
  hostName: z.string().optional(),
  user: z.string().optional(),
  port: z.number().int().min(1).max(65_535).optional(),
});
export type SshDiscoveredHost = z.infer<typeof SshDiscoveredHost>;

export const CloudProviderPlanInfo = z.object({
  provider: CloudProviderId,
  displayName: z.string().min(1),
  priceSummary: z.string().min(1),
  specsSummary: z.string().min(1),
  limitsSummary: z.string().min(1),
  autoPauseSummary: z.string().min(1),
  billingNote: z.string().min(1),
  docsUrl: z.string().url(),
  keyPrefixHint: z.string().min(1),
  supportsDirectSshCert: z.boolean(),
});
export type CloudProviderPlanInfo = z.infer<typeof CloudProviderPlanInfo>;

/** Documented free/trial plan limits from provider docs (instabox.sh and docs.boat.dev). */
export const CLOUD_PROVIDER_PLANS: Readonly<Record<CloudProviderId, CloudProviderPlanInfo>> = {
  instabox: {
    provider: "instabox",
    displayName: "InstaBox",
    priceSummary: "Free plan ($0)",
    specsSummary: "4 vCPU, 8 GiB RAM, 20 GiB /data disk",
    limitsSummary:
      "1 sandbox in any state, 100 GiB/month outbound traffic, 5 snapshots, up to 8 hours continuous runtime",
    autoPauseSummary: "Auto-pauses after 30 minutes idle. Files persist when paused or stopped.",
    billingNote: "Free personal plan includes 1 sandbox at $0. Model subscriptions are separate.",
    docsUrl: "https://instabox.sh/docs",
    keyPrefixHint: "ibk_...",
    supportsDirectSshCert: true,
  },
  boat: {
    provider: "boat",
    displayName: "Boat.dev",
    priceSummary: "7-day trial (card required), then from $20/mo",
    specsSummary: "Full Ubuntu VM with Docker, SSH, and persistent snapshots",
    limitsSummary: "Trial: 25 compute hours total, 2 concurrent sandboxes, 2-hour max auto-stop, no large/xlarge sizes",
    autoPauseSummary:
      "Auto-stops after 1 hour by default. Stopped sandboxes keep disk snapshots for at least 14 days (free when stopped).",
    billingNote: "Creating or resuming a sandbox consumes trial hours or bills per second while running.",
    docsUrl: "https://docs.boat.dev/api/v1",
    keyPrefixHint: "boat_...",
    supportsDirectSshCert: false,
  },
};

export const CloudProviderUsage = z.object({
  machines: z.number().int().nonnegative(),
  limit: z.number().int().positive().optional(),
  planName: z.string().optional(),
});
export type CloudProviderUsage = z.infer<typeof CloudProviderUsage>;

export const CloudProviderStatus = z.object({
  provider: CloudProviderId,
  configured: z.boolean(),
  apiUrl: z.string().url(),
  /** Non-secret display prefix only, such as ibk_ab... */
  keyHint: z.string().optional(),
  usage: CloudProviderUsage.optional(),
  error: z.string().optional(),
});
export type CloudProviderStatus = z.infer<typeof CloudProviderStatus>;

export const CloudSandboxInfo = z.object({
  provider: CloudProviderId,
  remoteId: z.string().min(1),
  name: z.string().min(1),
  state: CloudMachineState,
  templateId: z.string().optional(),
  specs: CloudMachineSpecs.optional(),
  autoPauseMinutes: z.number().int().positive().optional(),
  sshHost: z.string().optional(),
  sshPort: z.number().int().min(1).max(65_535).optional(),
  sshUser: z.string().optional(),
  createdAt: z.string().optional(),
});
export type CloudSandboxInfo = z.infer<typeof CloudSandboxInfo>;

export const CloudKeyInput = z.object({
  provider: CloudProviderId,
  apiKey: z.string().trim().min(4).max(512),
});
export type CloudKeyInput = z.infer<typeof CloudKeyInput>;

export const CloudCreateInput = z.object({
  provider: CloudProviderId,
  name: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/u, "Use letters, numbers, dots, underscores, or dashes.")
    .optional(),
  templateId: z.string().trim().min(1).max(128).optional(),
  /** Explicit user consent for cloud provisioning and any associated plan/trial usage. */
  consentConfirmed: z.boolean(),
});
export type CloudCreateInput = z.infer<typeof CloudCreateInput>;

export const CloudSandboxActionInput = z.object({
  provider: CloudProviderId,
  remoteId: z.string().trim().min(1).max(128),
  label: z.string().trim().max(60).optional(),
});
export type CloudSandboxActionInput = z.infer<typeof CloudSandboxActionInput>;

/**
 * What the window shows. `epoch` changes every time the window switches machine; a request made under an
 * older epoch is refused, so nothing started for one machine lands on another.
 */
export const MachineView = z.object({
  activeMachineId: MachineId,
  epoch: z.number().int().nonnegative(),
  machines: z.array(MachineSummary),
});
export type MachineView = z.infer<typeof MachineView>;

/** The machine a window was loaded for, read once when the page starts. */
export const MachineIdentity = z.object({
  machineId: MachineId,
  epoch: z.number().int().nonnegative(),
  kind: z.enum(["local", "ssh", "peer"]),
  label: z.string().min(1),
  /** The operating system the runtime runs on, which picks shells and install commands. */
  platform: z.enum(["windows", "posix"]),
  /** Present when viewing a paired ZLI desktop peer so the UI reflects its host-enforced grant. */
  peerGrant: PeerGrant.optional(),
});
export type MachineIdentity = z.infer<typeof MachineIdentity>;

export const PeerInvitePreview = z.object({
  hostName: z.string().min(1),
  hostPlatform: PeerHostPlatform,
  fingerprint: z.string().min(1),
  hosts: z.array(z.string()),
  port: z.number().int().optional(),
  relayUrl: z.string().url().optional(),
  expiresAt: z.string().datetime({ offset: true }),
  expired: z.boolean(),
});
export type PeerInvitePreview = z.infer<typeof PeerInvitePreview>;

export const PendingPeerApproval = z.object({
  requestId: z.string().min(1).max(100),
  peerName: z.string().min(1).max(80),
  peerPlatform: PeerHostPlatform,
  fingerprint: z.string().min(1).max(64),
  via: PeerTransportKind,
  receivedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
});
export type PendingPeerApproval = z.infer<typeof PendingPeerApproval>;

export const PairedPeerSummary = z.object({
  peerId: z.string().min(1).max(100),
  name: z.string().min(1).max(80),
  platform: PeerHostPlatform,
  fingerprint: z.string().min(1).max(64),
  grant: PeerGrant,
  connected: z.boolean(),
  via: PeerTransportKind.optional(),
  pairedAt: z.string().datetime({ offset: true }),
  lastSeenAt: z.string().datetime({ offset: true }).optional(),
});
export type PairedPeerSummary = z.infer<typeof PairedPeerSummary>;

export const PeerHostStatus = z.object({
  enabled: z.boolean(),
  state: z.enum(["off", "starting", "listening", "error"]),
  errorMessage: z.string().optional(),
  hostName: z.string().min(1),
  hostPlatform: PeerHostPlatform,
  fingerprint: z.string().optional(),
  hosts: z.array(z.string()),
  port: z.number().int().optional(),
  relayUrl: z.string().optional(),
  relayState: z.enum(["off", "connecting", "connected", "error"]),
  relayError: z.string().optional(),
  invite: z
    .object({
      code: z.string().min(1),
      expiresAt: z.string().datetime({ offset: true }),
    })
    .optional(),
  pending: z.array(PendingPeerApproval),
  peers: z.array(PairedPeerSummary),
});
export type PeerHostStatus = z.infer<typeof PeerHostStatus>;

export const PeerApproveInput = z.object({
  requestId: z.string().min(1).max(100),
  grant: PeerGrant,
});
export type PeerApproveInput = z.infer<typeof PeerApproveInput>;

export const PeerUpdateGrantInput = z.object({
  peerId: z.string().min(1).max(100),
  grant: PeerGrant,
});
export type PeerUpdateGrantInput = z.infer<typeof PeerUpdateGrantInput>;

export const PeerJoinInput = z.object({
  inviteCode: z.string().trim().min(1).max(4_096),
  label: z.string().trim().max(60).optional(),
});
export type PeerJoinInput = z.infer<typeof PeerJoinInput>;

export const PeerRelayConfigInput = z.object({
  relayUrl: z.string().trim().max(512).nullable(),
});
export type PeerRelayConfigInput = z.infer<typeof PeerRelayConfigInput>;

export const HostKeyScan = z.object({
  host: SshHostAlias,
  /** What `ssh -G` resolved the alias to, the name known_hosts records. */
  hostName: z.string().min(1),
  port: z.number().int().positive(),
  keys: z.array(z.object({ type: z.string().min(1), fingerprint: z.string().min(1) })),
});
export type HostKeyScan = z.infer<typeof HostKeyScan>;

/**
 * The host's password, typed once to add ZLI's public key to the host's authorized_keys. It is sent only to a host
 * whose key ZLI already trusts, and it is never stored.
 */
export const MachineSignInInput = z.object({
  machineId: RemoteMachineId,
  password: z.string().min(1).max(1_024),
});
export type MachineSignInInput = z.infer<typeof MachineSignInInput>;

/** The sign-in error when the host refuses the password, so the window can show how to fix it. */
export const PASSWORD_REJECTED = "The host did not accept that password.";

export const HostKeyTrustInput = z.object({
  host: SshHostAlias,
  /** The SHA256 fingerprint the person checked on the host itself, typed or pasted. */
  fingerprint: z.string().trim().min(1).max(200),
});
export type HostKeyTrustInput = z.infer<typeof HostKeyTrustInput>;

export const RemoteFeature = z.enum([
  "browser",
  "mobile",
  "open-in",
  "capture",
  "attachments",
  "accounts",
  "connectors",
  "plugins",
  "skills",
  "clone",
  "teams",
  "support-bundle",
  "notifications",
]);
export type RemoteFeature = z.infer<typeof RemoteFeature>;

/** Features turned off while a remote machine is shown, with the words the window uses for each. */
export const REMOTE_UNSUPPORTED: Readonly<Record<RemoteFeature, string>> = {
  browser: "The browser panel runs on this computer and cannot reach the host's dev servers.",
  mobile: "Phone emulators and devices run on this computer.",
  "open-in": "Opening the folder in another app only works for folders on this computer.",
  capture: "Screen captures are not sent to the host.",
  attachments: "Files and pictures from this computer are not sent to the host.",
  accounts: "Agents on the host use the sign-ins already saved on the host.",
  connectors: "Connected apps and MCP servers are set up on this computer only.",
  plugins: "Plugins are installed on this computer only.",
  skills: "Skills are managed on this computer only.",
  clone: "Clone on the host with git in a terminal, then open the folder.",
  teams: "Buddies, goals, and huddles run on this computer only.",
  "support-bundle": "Support bundles cover this computer only.",
  notifications: "Desktop notifications cover chats on this computer only.",
};

/**
 * Commands a remote runtime accepts from the desktop. Anything not listed is refused before it leaves this
 * computer, and refused again by the launcher on the host, so a command added later stays local until it is
 * reviewed for remote use.
 */
const REMOTE_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  "project.register",
  "project.archive",
  "project.git",
  "project.agents",
  "project.rename",
  "project.config",
  "project.branch",
  "worktree.create",
  "worktree.import",
  "worktree.cancel",
  "worktree.retry",
  "worktree.remove",
  "worktree.archive",
  "worktree.setup.respond",
  "worktree.setup.retry",
  "worktree.setup.continue",
  "terminal.create",
  "terminal.write",
  "terminal.resize",
  "terminal.attach",
  "terminal.read",
  "terminal.stop",
  "terminal.rename",
  "terminal.list",
  "thread.start",
  "thread.send",
  "thread.queue",
  "thread.queue.remove",
  "thread.steer",
  "thread.queue.flush",
  "thread.interrupt",
  "thread.stop",
  "thread.rename",
  "thread.title",
  "thread.respond",
  "thread.user-input",
  "thread.limit.resume",
  "thread.wake",
  "thread.attachment.read",
  "session.delete",
  "runtime.subscribe",
  "runtime.getProjection",
  "review.refresh",
  "review.diff",
  "review.commit",
  "review.merge",
  "review.abortMerge",
  "review.archive",
  "files.list",
  "files.read",
  "files.readData",
  "files.readImage",
  "files.diff",
  "files.search",
  "files.write",
  "checkpoint.diff",
  "checkpoint.fork",
  "checkpoint.restore",
  "providers.discover",
  "providers.checkUpdates",
  "limits.read",
  "usage.read",
  "agentSettings.read",
  "accounts.list",
  "mcp.list",
  "skills.list",
  "plugins.list",
  "plugins.contributions",
  "issues.sources",
  "forges.status",
]);

const REMOTE_ALLOWED_PREFIXES = ["review.git.", "review.pr.", "machine.move."] as const;

export type RemoteCommandVerdict = { allowed: true } | { allowed: false; reason: string };

/** Whether a command may run on a remote machine. `command` is an already validated RuntimeCommand. */
export function remoteCommandVerdict(command: { type: string } & Record<string, unknown>): RemoteCommandVerdict {
  const type = command.type;
  const listed = REMOTE_ALLOWED_COMMANDS.has(type) || REMOTE_ALLOWED_PREFIXES.some((prefix) => type.startsWith(prefix));
  if (!listed) return { allowed: false, reason: `${type} is not available on remote machines.` };
  if ((type === "thread.send" || type === "thread.queue") && Array.isArray(command.attachments)) {
    if (command.attachments.length > 0) return { allowed: false, reason: REMOTE_UNSUPPORTED.attachments };
  }
  return { allowed: true };
}
