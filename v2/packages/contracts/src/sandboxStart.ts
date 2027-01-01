import * as z from "zod";

import { ThreadId, WorktreeId } from "./ids.js";
import { CloudProviderId, MachineId } from "./machines.js";
import { MoveAgentChoice } from "./move.js";
import { MoveId } from "./threadMove.js";
import { GitHubRepoName, isReservedSecret, SandboxPackage, SandboxSecretName } from "./sandboxes.js";

/** Starting a new chat on a sandbox that does not exist yet, and the sign-ins every new sandbox gets. */

/** The agents ZLI can sign in on a new sandbox, because each reads a key or token the person can paste. */
export const SandboxAgent = z.enum(["claude-code", "codex", "cursor-agent", "droid", "gemini", "copilot"]);
export type SandboxAgent = z.infer<typeof SandboxAgent>;

export type SandboxAgentSignIn = {
  name: string;
  /** What the person pastes, in words. */
  asks: string;
  /** Prints the token on this computer. Absent when the key comes from a web page. */
  command?: string;
  keyUrl?: string;
};

export const SANDBOX_AGENT_SIGN_INS: Record<SandboxAgent, SandboxAgentSignIn> = {
  "claude-code": {
    name: "Claude Code",
    asks: "A token for your Claude plan, or an Anthropic API key",
    command: "claude setup-token",
    keyUrl: "https://platform.claude.com/settings/keys",
  },
  codex: { name: "Codex", asks: "An OpenAI API key", keyUrl: "https://platform.openai.com/api-keys" },
  "cursor-agent": { name: "Cursor", asks: "A Cursor API key", keyUrl: "https://cursor.com/dashboard" },
  droid: { name: "Droid", asks: "A Factory API key", keyUrl: "https://app.factory.ai/settings/api-keys" },
  gemini: { name: "Gemini CLI", asks: "A Gemini API key", keyUrl: "https://aistudio.google.com/apikey" },
  copilot: {
    name: "GitHub Copilot",
    asks: "A fine-grained GitHub token with the Copilot Requests permission",
    keyUrl: "https://github.com/settings/personal-access-tokens/new",
  },
};

export const sandboxAgentOf = (provider: string): SandboxAgent | undefined => SandboxAgent.safeParse(provider).data;

/** A sandbox saved with its tools, so the next one starts without installing them. It holds no sign-in or code. */
export const SandboxCopy = z.object({
  provider: CloudProviderId,
  copyId: z.string().min(1).max(128),
  agent: SandboxAgent.optional(),
  createdAt: z.string().datetime({ offset: true }),
});
export type SandboxCopy = z.infer<typeof SandboxCopy>;

/** Everything saved once for all new sandboxes. Secrets show only their last characters. */
export const SandboxConnections = z.object({
  /** The service new sandboxes are made on. */
  provider: CloudProviderId.optional(),
  signIns: z.array(z.object({ agent: SandboxAgent, hint: z.string().min(1).max(40) })),
  github: z.object({ hint: z.string().min(1).max(40), login: z.string().min(1).max(100) }).optional(),
  /** Whether ZLI saves a sandbox with its tools, on services that can. */
  keepCopies: z.boolean(),
  copies: z.array(SandboxCopy),
});
export type SandboxConnections = z.infer<typeof SandboxConnections>;

export const SandboxSignInSave = z.object({ agent: SandboxAgent, secret: z.string().trim().min(1).max(4_000) });
export type SandboxSignInSave = z.infer<typeof SandboxSignInSave>;

/** The services whose documented API can save a running machine and start new ones from it. */
export const COPY_PROVIDERS: readonly CloudProviderId[] = ["instabox", "e2b", "morph"];

/** What ZLI read from the project's own files, and where from. */
export const SandboxSuggestion = z.object({
  packages: z.array(SandboxPackage).max(100),
  commands: z.array(z.string().min(1).max(2_000)).max(30),
  secrets: z
    .array(
      z.object({
        name: SandboxSecretName,
        /** The project's .env on this computer has a value for it. */
        inEnvFile: z.boolean(),
      }),
    )
    .max(50),
  /** One line per file it read something from, for the person to check. */
  reasons: z.array(z.object({ file: z.string().min(1).max(200), means: z.string().min(1).max(300) })).max(20),
  /** zli.json has its own commands. ZLI runs those in every new worktree, so they are not repeated here. */
  ownSetup: z.boolean(),
});
export type SandboxSuggestion = z.infer<typeof SandboxSuggestion>;

export const SandboxProjectSetup = z.object({
  packages: z.array(SandboxPackage).max(100),
  commands: z.array(z.string().trim().min(1).max(2_000)).max(30),
  secrets: z
    .array(
      z.object({
        name: SandboxSecretName.refine((name) => !isReservedSecret(name), "ZLI uses this name itself. Pick another."),
        value: z.string().max(20_000).optional(),
        /** Read the value from the project's .env when the setup is saved. */
        fromEnvFile: z.boolean().optional(),
      }),
    )
    .max(50),
});
export type SandboxProjectSetup = z.infer<typeof SandboxProjectSetup>;

/** What is known before the first message: the project's setup and what still has to be connected. */
export const SandboxPlan = z.object({
  /** The GitHub repository the project belongs to. Without one its setup lasts until ZLI closes. */
  repo: GitHubRepoName.optional(),
  suggestion: SandboxSuggestion,
  /** The setup in use, once the person agreed to one. */
  setup: z
    .object({
      packages: z.array(SandboxPackage),
      commands: z.array(z.string()),
      secretNames: z.array(SandboxSecretName),
      /** It ran to the end on a sandbox. */
      worked: z.boolean(),
    })
    .optional(),
});
export type SandboxPlan = z.infer<typeof SandboxPlan>;

export const SandboxPlanInput = z.object({ worktreeId: WorktreeId });
export const SandboxPlanSave = z.object({ worktreeId: WorktreeId, setup: SandboxProjectSetup });
export type SandboxPlanSave = z.infer<typeof SandboxPlanSave>;

export const SandboxStartInput = z.object({
  startId: MoveId,
  provider: CloudProviderId,
  worktreeId: WorktreeId,
  agent: MoveAgentChoice,
  fast: z.string().min(1).max(60).optional(),
  text: z.string().trim().min(1).max(200_000),
});
export type SandboxStartInput = z.infer<typeof SandboxStartInput>;

export const SandboxStartStep = z.enum(["create", "tools", "sign-in", "send", "setup", "chat"]);
export type SandboxStartStep = z.infer<typeof SandboxStartStep>;

export const SandboxStart = z.object({
  startId: MoveId,
  /** The first line of the message, to tell two starts apart. */
  title: z.string().min(1).max(200),
  provider: CloudProviderId,
  agent: MoveAgentChoice.shape.provider,
  step: SandboxStartStep,
  /** `needs-you`: everything is there, but the agent cannot take the message until the person signs in or picks. */
  state: z.enum(["running", "done", "failed", "cancelled", "needs-you"]),
  /** What it does now, or why it stopped. */
  message: z.string().max(4_000).optional(),
  /** Something that was left out and did not stop the start, such as a GitHub token without this repository. */
  note: z.string().max(1_000).optional(),
  sentBytes: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  machineId: MachineId.optional(),
  threadId: ThreadId.optional(),
  /** The setup failed, and the chat can start without it. */
  canSkip: z.boolean().optional(),
});
export type SandboxStart = z.infer<typeof SandboxStart>;

export const SandboxStartIdInput = z.object({ startId: MoveId });
export const SandboxStartRetryInput = SandboxStartIdInput.extend({ skipSetup: z.boolean().optional() });
export const SandboxCopyInput = SandboxCopy.pick({ provider: true, copyId: true });
