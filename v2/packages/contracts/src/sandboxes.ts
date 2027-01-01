import * as z from "zod";

import { type CloudProviderId, MachineId } from "./machines.js";
import { RunPreview } from "./runPreviews.js";

/**
 * Who keeps a machine awake while an agent works: ZLI asks the service for more time, the machine never sleeps, or
 * the service decides on its own and offers ZLI no way to ask.
 */
export type SandboxAwake = "managed" | "always" | "service";

export type SandboxAbilities = {
  awake: SandboxAwake;
  /** Whether the service can limit the websites a sandbox reaches. */
  websites: boolean;
  /** A limit of the service that ZLI cannot extend, as its documentation states it. */
  runLimit?: string;
  websitesNote?: string;
};

const ABILITIES: Record<CloudProviderId, SandboxAbilities> = {
  instabox: { awake: "managed", websites: true, runLimit: "On the free plan, one run lasts at most 8 hours." },
  e2b: {
    awake: "managed",
    websites: true,
    runLimit: "One run lasts at most 1 hour on Hobby and 24 hours on Pro.",
  },
  daytona: {
    awake: "managed",
    websites: true,
    websitesNote: "Daytona allows this only for organizations on Tier 3 or 4.",
  },
  boat: { awake: "managed", websites: true },
  freestyle: { awake: "managed", websites: false },
  superserve: { awake: "managed", websites: true },
  createos: { awake: "service", websites: true },
  sprites: { awake: "service", websites: false },
  upstash: { awake: "service", websites: false },
  blaxel: { awake: "service", websites: false },
  agent37: { awake: "service", websites: false },
  morph: { awake: "always", websites: false },
  exe: { awake: "always", websites: false },
  hetzner: { awake: "always", websites: false },
  digitalocean: { awake: "always", websites: false },
  vultr: { awake: "always", websites: false },
  linode: { awake: "always", websites: false },
};

export function sandboxAbilities(provider: CloudProviderId): SandboxAbilities {
  return ABILITIES[provider];
}

/** The service suggested to someone who has none yet: its default size has the most memory of those documented. */
export const RECOMMENDED_SANDBOX: CloudProviderId = "instabox";

/** What a long run does on this service, in one sentence for the person choosing it. */
export function awakeSummary(provider: CloudProviderId): string {
  const { awake, runLimit } = ABILITIES[provider];
  const summary =
    awake === "managed"
      ? "ZLI keeps it awake while an agent works, then lets it sleep."
      : awake === "always"
        ? "It never goes to sleep on its own."
        : "This service decides when it sleeps. ZLI cannot keep it awake during long work.";
  return runLimit ? `${summary} ${runLimit}` : summary;
}

export const GitHubRepoName = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/u,
    "Write the repository as owner/name, for example octocat/hello-world.",
  );

/** Reads `owner/name` from what people paste: a GitHub web address, an SSH address, or the name itself. */
export function parseGitHubRepo(text: string): string | undefined {
  const name = text
    .trim()
    .replace(/^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:|github\.com\/)/iu, "")
    .replace(/[?#].*$/u, "")
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "");
  const parsed = GitHubRepoName.safeParse(name);
  return parsed.success ? parsed.data : undefined;
}

export const SandboxPackage = z
  .string()
  .regex(/^[a-z0-9][a-z0-9.+-]{0,99}$/u, "Package names use lower-case letters, numbers, dots, and dashes.");

export const SandboxSecretName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/u, "Secret names use letters, numbers, and underscores.");

export const SandboxWebsite = z
  .string()
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u,
    "Write websites as names, for example docs.example.com.",
  );

/** Reads a website name from a pasted address. */
export function parseWebsite(text: string): string | undefined {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//u, "")
    .replace(/^\*\./u, "")
    .replace(/[/:?#].*$/u, "");
  const parsed = SandboxWebsite.safeParse(name);
  return parsed.success ? parsed.data : undefined;
}

export const MAX_SANDBOX_WEBSITES = 20;

/**
 * What a machine with a website limit can always reach: GitHub, package downloads, and the services agents sign in
 * to and run on. Each counts twice against a service's limit of 100 entries, once more for its subdomains.
 */
export const SANDBOX_BASE_WEBSITES: readonly string[] = [
  "github.com",
  "githubusercontent.com",
  "nodejs.org",
  "npmjs.org",
  "pypi.org",
  "pythonhosted.org",
  "debian.org",
  "ubuntu.com",
  "anthropic.com",
  "claude.ai",
  "claude.com",
  "openai.com",
  "chatgpt.com",
  "factory.ai",
  "cursor.com",
  "cursor.sh",
  "x.ai",
  "google.com",
  "googleapis.com",
  "githubcopilot.com",
  "opencode.ai",
  "models.dev",
  "openrouter.ai",
  "mistral.ai",
  "kimi.com",
  "moonshot.ai",
];

/** Names that would change how the runtime or the shell itself starts. */
const RESERVED_SECRETS = /^(?:PATH|HOME|SHELL|USER|IFS|ENV|NODE_OPTIONS|LD_[A-Z_]+|BASH_ENV|ZLI_[A-Z0-9_]*)$/u;
export const isReservedSecret = (name: string) => RESERVED_SECRETS.test(name);

const setupShape = {
  repo: GitHubRepoName,
  packages: z.array(SandboxPackage).max(100),
  commands: z.array(z.string().trim().min(1).max(2_000)).max(30),
  /** Missing means any website. */
  websites: z.array(SandboxWebsite).max(MAX_SANDBOX_WEBSITES).optional(),
};

/** What ZLI remembers for a repository. Secret values never leave the main process. */
export const SandboxSetup = z.object({
  ...setupShape,
  secretNames: z.array(SandboxSecretName).max(50),
  hasGitHubToken: z.boolean(),
  /** It ran to the end on a sandbox. Changing it takes this away until it runs again. */
  worked: z.boolean().optional(),
});
export type SandboxSetup = z.infer<typeof SandboxSetup>;

export const SandboxSetupSave = z.object({
  ...setupShape,
  /** A name without a value keeps the value already saved. */
  secrets: z
    .array(
      z.object({
        name: SandboxSecretName.refine((name) => !isReservedSecret(name), "ZLI uses this name itself. Pick another."),
        value: z.string().max(20_000).optional(),
      }),
    )
    .max(50),
  /** Missing keeps the saved token, and null forgets it. */
  githubToken: z.string().trim().max(400).nullable().optional(),
});
export type SandboxSetupSave = z.infer<typeof SandboxSetupSave>;

export const SandboxSetupStep = z.enum(["github", "signout", "project", "packages", "secrets", "commands", "websites"]);
export type SandboxSetupStep = z.infer<typeof SandboxSetupStep>;

export const SandboxSetupRun = z.object({
  repo: GitHubRepoName,
  steps: z.array(SandboxSetupStep),
  step: SandboxSetupStep,
  state: z.enum(["running", "done", "failed"]),
  message: z.string().max(4_000).optional(),
  /** Secrets reach agents when ZLI on the machine starts again, which waits for running work. */
  restartNeeded: z.boolean().optional(),
});
export type SandboxSetupRun = z.infer<typeof SandboxSetupRun>;

export const SandboxAwakeState = z.object({
  /** An agent is working and the service was asked to keep the machine awake. */
  held: z.boolean(),
  /** Why the service would not keep it awake. */
  problem: z.string().max(500).optional(),
});
export type SandboxAwakeState = z.infer<typeof SandboxAwakeState>;

export const SandboxStatus = z.object({
  machineId: MachineId,
  repo: GitHubRepoName.optional(),
  /** Missing means any website, or that ZLI has not set a limit. */
  websites: z.array(SandboxWebsite).optional(),
  run: SandboxSetupRun.optional(),
  awake: SandboxAwakeState.optional(),
  /** Setup was asked for and should open by itself. */
  wanted: z.boolean(),
});
export type SandboxStatus = z.infer<typeof SandboxStatus>;

export const SandboxApplyInput = z.object({
  machineId: MachineId,
  repo: GitHubRepoName,
  /** The person agreed to run without the saved website limit on a service that has none. */
  anyWebsite: z.boolean().optional(),
});
export type SandboxApplyInput = z.infer<typeof SandboxApplyInput>;
export const SandboxRepoInput = z.object({ repo: GitHubRepoName });

/** One app listening on a machine. */
export const RemotePort = z.object({
  port: z.number().int().min(1).max(65_535),
  /** The program that listens, when the machine lets ZLI read it. */
  process: z.string().max(60).optional(),
});
export type RemotePort = z.infer<typeof RemotePort>;

export const RemotePreviewOpenInput = z.object({ machineId: MachineId, port: RemotePort.shape.port });
export type RemotePreviewOpenInput = z.infer<typeof RemotePreviewOpenInput>;
/** Where the machine's app answers on this computer. */
export const RemotePreviewOpened = z.object({ port: RemotePort.shape.port, url: z.url() });
export type RemotePreviewOpened = z.infer<typeof RemotePreviewOpened>;
/** A machine's app, drawn over the window. `port` is its port on the machine; the address here can change. */
export const RemotePreviewPage = RunPreview.omit({ worktreeId: true }).extend({ port: RemotePort.shape.port });
export type RemotePreviewPage = z.infer<typeof RemotePreviewPage>;
