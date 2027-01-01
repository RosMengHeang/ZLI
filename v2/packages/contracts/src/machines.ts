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
    .regex(/^[A-Za-z_][A-Za-z0-9_.+-]{0,127}$/u)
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

/** How many remote machines ZLI remembers. A sandbox takes a place once it is opened, not by being listed. */
export const MAX_REMOTE_MACHINES = 50;

export const CloudProviderId = z.enum([
  "instabox",
  "e2b",
  "daytona",
  "sprites",
  "upstash",
  "blaxel",
  "freestyle",
  "morph",
  "boat",
  "exe",
  "createos",
  "superserve",
  "agent37",
  "hetzner",
  "digitalocean",
  "vultr",
  "linode",
]);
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
  /** When the provider's short-lived SSH access ends, for one that issues certificates or tokens. ISO-8601. */
  sshCertExpiresAt: z.string().optional(),
  /** The provider's id for the login ZLI made for this sandbox, so renewing reuses it. Not a secret. */
  accessId: z.string().trim().min(1).max(128).optional(),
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

/** What ZLI is doing on a machine while it connects, so a wait of a minute can say what it is waiting for. */
export const MachineStep = z.enum(["waking", "signing-in", "installing-node", "installing-zli", "starting"]);
export type MachineStep = z.infer<typeof MachineStep>;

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
  step: MachineStep.optional(),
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
  /** A sandbox sleeps when idle; a server runs until it is deleted, and may hold more than ZLI's work. */
  kind: z.enum(["sandbox", "server"]),
  /** What a new one made from ZLI has. */
  specsSummary: z.string().min(1),
  /** When a sandbox sleeps by itself, or where a server is made and that it keeps running. */
  idleSummary: z.string().min(1),
  docsUrl: z.string().url(),
  /** Where the person creates an API key. */
  keyUrl: z.string().url(),
  /** What the provider's keys start with, when it documents that. */
  keyPrefixHint: z.string().min(1).optional(),
  /** The command that prints a new API key, for a provider without a page for it. */
  keyCommand: z.string().min(1).optional(),
  /** Whether the provider can pause a sandbox with its memory kept. */
  canPause: z.boolean(),
  /** Whether the provider can shut a sandbox down and keep its disk. */
  canStop: z.boolean(),
  /**
   * How ZLI signs in over SSH: a short-lived certificate or token, ZLI's own key, or ZLI's own key through the
   * provider's encrypted connection, for sandboxes without an SSH address.
   */
  sshAccess: z.enum(["certificate", "token", "key", "tunnel"]),
  /** What signing in to a sandbox changes, for the question before the first time. */
  accessNote: z.string().min(1),
});
export type CloudProviderPlanInfo = z.infer<typeof CloudProviderPlanInfo>;

/** What ZLI needs to know about each provider, as documented at its `docsUrl`. */
export const CLOUD_PROVIDER_PLANS: Readonly<Record<CloudProviderId, CloudProviderPlanInfo>> = {
  instabox: {
    provider: "instabox",
    displayName: "InstaBox",
    kind: "sandbox",
    specsSummary: "4 vCPU, 8 GiB RAM, 20 GiB disk",
    idleSummary: "Pauses after 30 idle minutes.",
    docsUrl: "https://instabox.sh/docs",
    keyUrl: "https://dashboard.instabox.sh",
    keyPrefixHint: "ibk_...",
    canPause: true,
    canStop: true,
    sshAccess: "certificate",
    accessNote: "It signs in with a one-hour certificate for ZLI's own SSH key",
  },
  e2b: {
    provider: "e2b",
    displayName: "E2B",
    kind: "sandbox",
    specsSummary: "2 vCPU, 512 MiB RAM",
    idleSummary: "Pauses an hour after you open it.",
    docsUrl: "https://docs.e2b.dev",
    keyUrl: "https://e2b.dev/dashboard?tab=keys",
    keyPrefixHint: "e2b_...",
    canPause: true,
    canStop: false,
    sshAccess: "tunnel",
    accessNote: "It starts an SSH server in the sandbox that accepts only ZLI's own key, and reaches it through E2B",
  },
  daytona: {
    provider: "daytona",
    displayName: "Daytona",
    kind: "sandbox",
    specsSummary: "1 vCPU, 1 GiB RAM, 3 GiB disk",
    idleSummary: "Stops after 15 idle minutes.",
    docsUrl: "https://www.daytona.io/docs",
    keyUrl: "https://app.daytona.io/dashboard/keys",
    keyPrefixHint: "dtn_...",
    canPause: false,
    canStop: true,
    sshAccess: "token",
    accessNote: "It signs in with a one-hour Daytona access token",
  },
  sprites: {
    provider: "sprites",
    displayName: "Sprites",
    kind: "sandbox",
    specsSummary: "Ubuntu with a disk that stays",
    idleSummary: "Sleeps when idle.",
    docsUrl: "https://docs.fly.io/sprites",
    keyUrl: "https://fly.io/dashboard",
    canPause: true,
    canStop: false,
    sshAccess: "tunnel",
    accessNote: "It starts an SSH server in the sandbox that accepts only ZLI's own key, and reaches it through Fly.io",
  },
  upstash: {
    provider: "upstash",
    displayName: "Upstash Box",
    kind: "sandbox",
    specsSummary: "Debian with a disk that stays",
    idleSummary: "Pauses when idle.",
    docsUrl: "https://upstash.com/docs/box",
    keyUrl: "https://console.upstash.com/box?tab=settings&section=api-keys",
    canPause: true,
    canStop: false,
    sshAccess: "key",
    accessNote: "It adds ZLI's own SSH key to your Upstash account, which can then reach all of its sandboxes",
  },
  blaxel: {
    provider: "blaxel",
    displayName: "Blaxel",
    kind: "sandbox",
    specsSummary: "Debian with 4 GiB RAM",
    idleSummary: "Sleeps when idle.",
    docsUrl: "https://docs.blaxel.ai",
    keyUrl: "https://app.blaxel.ai/profile/security",
    canPause: false,
    canStop: false,
    sshAccess: "tunnel",
    accessNote:
      "It starts an SSH server in the sandbox that accepts only ZLI's own key, and reaches it through a private Blaxel preview address",
  },
  freestyle: {
    provider: "freestyle",
    displayName: "Freestyle",
    kind: "sandbox",
    specsSummary: "4 vCPU, 8 GiB RAM, 32 GB disk",
    idleSummary: "Pauses after 30 idle minutes.",
    docsUrl: "https://www.freestyle.sh/docs/vms",
    keyUrl: "https://www.freestyle.sh/docs/quickstart",
    keyCommand: 'npx freestyle@latest login\nnpx freestyle@latest tokens create "zli"',
    canPause: true,
    canStop: false,
    sshAccess: "token",
    accessNote:
      "It makes a Freestyle identity that can reach only this sandbox and signs in with that identity's one-hour token",
  },
  morph: {
    provider: "morph",
    displayName: "Morph Cloud",
    kind: "sandbox",
    specsSummary: "2 vCPU, 4 GiB RAM, 16 GB disk",
    idleSummary: "Keeps running until you pause it.",
    docsUrl: "https://cloud.morph.so/docs",
    keyUrl: "https://cloud.morph.so/web/keys",
    canPause: true,
    canStop: false,
    sshAccess: "key",
    accessNote: "It adds ZLI's own SSH key to your Morph account, which can then reach all of its sandboxes",
  },
  boat: {
    provider: "boat",
    displayName: "Boat.dev",
    kind: "sandbox",
    specsSummary: "Ubuntu VM with Docker",
    idleSummary: "Stops after an hour by default.",
    docsUrl: "https://docs.boat.dev/api/v1",
    keyUrl: "https://boat.dev",
    keyPrefixHint: "boat_...",
    canPause: false,
    canStop: true,
    sshAccess: "key",
    accessNote: "It adds ZLI's own SSH key to the sandbox's authorized keys",
  },
  exe: {
    provider: "exe",
    displayName: "exe.dev",
    kind: "sandbox",
    specsSummary: "Shares the CPU and memory of your exe.dev account",
    idleSummary: "Keeps running until you pause it.",
    docsUrl: "https://exe.dev/docs",
    keyUrl: "https://exe.dev/docs/https-api",
    keyPrefixHint: "exe1....",
    keyCommand:
      "ssh exe.dev \"ssh-key generate-api-key --label=zli '--cmds=ls,new,pause,resume,rm,ssh-key add' --exp=365d\"",
    canPause: true,
    canStop: false,
    sshAccess: "key",
    accessNote: "It adds ZLI's own SSH key to your exe.dev account, which can then reach all of its sandboxes",
  },
  createos: {
    provider: "createos",
    displayName: "CreateOS",
    kind: "sandbox",
    specsSummary: "2 vCPU, 4 GiB RAM",
    idleSummary: "Pauses after 30 idle minutes.",
    docsUrl: "https://createos.sh/docs/Sandbox",
    keyUrl: "https://createos.sh/app/profile",
    canPause: true,
    canStop: false,
    sshAccess: "tunnel",
    accessNote: "It adds ZLI's own SSH key to the sandbox and reaches it through CreateOS",
  },
  superserve: {
    provider: "superserve",
    displayName: "Superserve",
    kind: "sandbox",
    specsSummary: "2 vCPU, 4 GiB RAM, 8 GiB disk",
    idleSummary: "Pauses after 30 idle minutes.",
    docsUrl: "https://docs.superserve.ai",
    keyUrl: "https://console.superserve.ai",
    canPause: true,
    canStop: false,
    sshAccess: "tunnel",
    accessNote:
      "It starts an SSH server in the sandbox that accepts only ZLI's own key, and reaches it through a private Superserve preview address",
  },
  agent37: {
    provider: "agent37",
    displayName: "Agent37",
    kind: "sandbox",
    specsSummary: "2 vCPU, 4 GB RAM",
    idleSummary: "Sleeps 30 minutes after ZLI disconnects.",
    docsUrl: "https://www.agent37.com/docs",
    keyUrl: "https://www.agent37.com/dashboard/cloud/api-keys",
    keyPrefixHint: "sk_live_...",
    canPause: true,
    canStop: false,
    sshAccess: "tunnel",
    accessNote: "It adds ZLI's own SSH key to your Agent37 account, which can then reach all of its sandboxes",
  },
  hetzner: {
    provider: "hetzner",
    displayName: "Hetzner",
    kind: "server",
    specsSummary: "Ubuntu 24.04, 2 vCPU, 4 GB RAM",
    idleSummary: "Made in the location with the lowest price. It runs until you delete it.",
    docsUrl: "https://docs.hetzner.cloud",
    keyUrl: "https://console.hetzner.cloud",
    canPause: false,
    canStop: false,
    sshAccess: "key",
    accessNote:
      "It signs in as root with ZLI's own SSH key, which is added to your Hetzner account and to servers made here",
  },
  digitalocean: {
    provider: "digitalocean",
    displayName: "DigitalOcean",
    kind: "server",
    specsSummary: "Ubuntu 24.04, 2 vCPU, 4 GB RAM",
    idleSummary: "Made in New York. It runs until you delete it.",
    docsUrl: "https://docs.digitalocean.com/reference/api",
    keyUrl: "https://cloud.digitalocean.com/account/api/tokens",
    keyPrefixHint: "dop_v1_...",
    canPause: false,
    canStop: false,
    sshAccess: "key",
    accessNote:
      "It signs in as root with ZLI's own SSH key, which is added to your DigitalOcean account and to servers made here",
  },
  vultr: {
    provider: "vultr",
    displayName: "Vultr",
    kind: "server",
    specsSummary: "Ubuntu 24.04, 2 vCPU, 4 GB RAM",
    idleSummary: "Made in New Jersey. It runs until you delete it.",
    docsUrl: "https://docs.vultr.com",
    keyUrl: "https://my.vultr.com/settings/#settingsapi",
    canPause: false,
    canStop: false,
    sshAccess: "key",
    accessNote:
      "It signs in as root with ZLI's own SSH key, which is added to your Vultr account and to servers made here",
  },
  linode: {
    provider: "linode",
    displayName: "Linode",
    kind: "server",
    specsSummary: "Ubuntu 24.04, 2 vCPU, 4 GB RAM",
    idleSummary: "Made in Newark. It runs until you delete it.",
    docsUrl: "https://techdocs.akamai.com/linode-api",
    keyUrl: "https://cloud.linode.com/profile/tokens",
    canPause: false,
    canStop: false,
    sshAccess: "key",
    accessNote: "It signs in as root with ZLI's own SSH key, which is added to servers made here",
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
  /** Set for a server ZLI did not make: ZLI never deletes it. */
  keep: z.boolean().optional(),
});
export type CloudSandboxInfo = z.infer<typeof CloudSandboxInfo>;

export const CloudKeyInput = z.object({
  provider: CloudProviderId,
  apiKey: z.string().trim().min(4).max(8_192),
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
  /** Set when the computer asked without an invitation. It shows the same digits, and the person compares them. */
  code: z
    .string()
    .regex(/^\d{6}$/u)
    .optional(),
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

/** A computer on this network that runs ZLI with sharing on. Anyone there could send this, so it only fills a list. */
export const NearbyComputer = z.object({
  /** Its public key, which names it here. */
  key: z.string().min(40).max(50),
  name: z.string().min(1).max(80),
  platform: PeerHostPlatform,
  hosts: z.array(z.string().min(1).max(253)).min(1).max(8),
  port: z.number().int().min(1).max(65_535),
  /** The machine it is here already. */
  machineId: MachineId.optional(),
});
export type NearbyComputer = z.infer<typeof NearbyComputer>;

export const PeerAskInput = z.object({ key: NearbyComputer.shape.key });
export const PeerCodeAnswer = z.object({ same: z.boolean() });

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
  browser: "The browser panel cannot reach apps on this machine. It works for sandboxes and SSH hosts.",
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
  notifications: "Notification settings are changed on this computer.",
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
  "thread.visual.read",
  "thread.steps",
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
  "files.readVideo",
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
