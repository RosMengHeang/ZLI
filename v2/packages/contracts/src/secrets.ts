import * as z from "zod";

import { ProjectId, ThreadId } from "./ids.js";

/**
 * A card asking the person for a secret, made by ZLI's request_secret tool. Its answer goes to the runtime's
 * sealed store with secrets.answer, never through thread.user-input, which is kept in the event log.
 */
export const SECRET_CARD_PREFIX = "zli-secret-";

export function isSecretCard(requestId: string): boolean {
  return requestId.startsWith(SECRET_CARD_PREFIX);
}

export const MAX_SECRET_LENGTH = 32_768;
/** How long a secret is kept when the person does not choose to keep it for the project. */
export const SECRET_TTL_MS = 24 * 60 * 60 * 1000;

/** Variables that change how a command itself runs, so a secret must not take their place. */
const RESERVED_NAMES = /^(?:PATH|PATHEXT|COMSPEC|HOME|NODE_OPTIONS|ELECTRON_.*|ZLI_.*|LD_.*|DYLD_.*)$/u;

export const SecretName = z
  .string()
  .trim()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/u, "Name the secret like an environment variable, such as STRIPE_API_KEY.")
  .refine((name) => !RESERVED_NAMES.test(name), "That name is already used by the system. Pick another one.");
export type SecretName = z.infer<typeof SecretName>;

/**
 * What an agent passes to `zli secret`: the name and an unguessable code. ZLI cannot tell reliably which project a
 * shell command comes from (Codex runs every chat in one process), so holding the code, which only the chats of the
 * secret's own project are given, is what allows its use.
 */
export const SecretRef = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,63}:[\w-]{22}$/u, "Use the NAME:code that ZLI gave you when the secret was saved.");
export type SecretRef = z.infer<typeof SecretRef>;

/** The text without the codes in it, for a reader outside the chat they were given to. */
export function hideSecretCodes(text: string): string {
  return text.replace(/([A-Z][A-Z0-9_]{0,63}):[\w-]{22}(?=_*(?![\w-]))/gu, "$1:[code hidden]");
}

/** A dotenv file in the agent's folder: .env, .env.local, or apps/web/.env. */
export const SecretEnvFile = z
  .string()
  .trim()
  .max(300)
  .refine(
    (path) =>
      !/^[\\/]|^[a-z]:|[\0\r\n\\]/iu.test(path) &&
      path.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
      /^\.env(?:\.[\w-]+)*$/u.test(path.split("/").at(-1) ?? ""),
    "Name a .env file inside your folder, such as .env.local or apps/web/.env.",
  );

/** What a secret card shows. It is in the event log, so it never holds the value. */
export const SecretRequestPayload = z.object({
  /** Read by phones and alerts that do not know this card. */
  title: z.string().min(1).max(300),
  secret: z.object({
    name: SecretName,
    reason: z.string().trim().min(1).max(500),
    /** The page where the person can create or copy it. */
    url: z
      .url({ protocol: /^https$/u })
      .max(500)
      // The card names the website, and phones work it out more loosely than browsers: https://a.com/@b.com reads as b.com.
      .refine((url) => !/[@\\]/u.test(url), "Give a plain https link, without @ or a backslash.")
      .optional(),
    /** The agent may also have ZLI write it, unencrypted, to this file. */
    envFile: SecretEnvFile.optional(),
  }),
});
export type SecretRequestPayload = z.infer<typeof SecretRequestPayload>;

/** A saved secret as anything but the command that uses it sees it: no value. */
export const SavedSecret = z.object({
  secretId: z.string(),
  projectId: z.string(),
  name: z.string(),
  savedAt: z.string(),
  /** Missing when the person keeps it for the project. */
  expiresAt: z.string().optional(),
  envFile: z.string().optional(),
});
export type SavedSecret = z.infer<typeof SavedSecret>;

export const SecretListResult = z.object({
  secrets: z.array(SavedSecret),
  /** Why secrets cannot be saved here, such as no system keychain. */
  problem: z.string().optional(),
});
export type SecretListResult = z.infer<typeof SecretListResult>;

export const SecretReadResult = z.object({ values: z.record(z.string(), z.string()) });
export type SecretReadResult = z.infer<typeof SecretReadResult>;

export const MAX_SAVED_AT_ONCE = 20;
/** A reference for each key saved, in the order sent. */
export const SecretSaveResult = z.object({ refs: z.array(SecretRef) });
export type SecretSaveResult = z.infer<typeof SecretSaveResult>;

/** Handled directly by the runtime server; none of these reach the event log. */
export const SecretCommand = z.discriminatedUnion("type", [
  /** Without projectId, the secrets of every project. Replies with SecretListResult. */
  z.object({ type: z.literal("secrets.list"), projectId: ProjectId.optional() }),
  /** The person's answer to a secret card. Without a value they declined. */
  z.object({
    type: z.literal("secrets.answer"),
    threadId: ThreadId,
    requestId: z.string().min(1).max(200),
    value: z.string().min(1).max(MAX_SECRET_LENGTH).optional(),
    /** Keep it until removed, rather than for SECRET_TTL_MS. */
    keep: z.boolean().optional(),
  }),
  /**
   * Keys the person was about to paste into a message. Kept for SECRET_TTL_MS, and never in place of a saved secret:
   * a name already in use gets a number. Replies with SecretSaveResult.
   */
  z.object({
    type: z.literal("secrets.save"),
    projectId: ProjectId,
    secrets: z
      .array(z.object({ name: SecretName, value: z.string().min(1).max(MAX_SECRET_LENGTH) }))
      .min(1)
      .max(MAX_SAVED_AT_ONCE),
  }),
  z.object({ type: z.literal("secrets.remove"), secretId: z.string().min(1).max(200) }),
  /** The code for a saved secret, for a chat ZLI has verified. Replies with { ref }. */
  z.object({ type: z.literal("secrets.ref"), projectId: ProjectId, name: SecretName }),
  /** For `zli secret run`, in the project the command runs in. Replies with SecretReadResult. */
  z.object({ type: z.literal("secrets.read"), projectId: ProjectId, refs: z.array(SecretRef).min(1).max(20) }),
  /** For `zli secret write`: puts a secret in the .env file its card named, in this worktree's folder. */
  z.object({ type: z.literal("secrets.writeEnv"), worktreeId: z.string().min(1).max(200), ref: SecretRef }),
]);
export type SecretCommand = z.infer<typeof SecretCommand>;
export const SECRET_COMMAND_TYPES = [
  "secrets.list",
  "secrets.answer",
  "secrets.save",
  "secrets.remove",
  "secrets.ref",
  "secrets.read",
  "secrets.writeEnv",
] as const;

/** Commands that give out or place a value. ZLI's own windows never need them, so a page cannot send them. */
export const AGENT_SECRET_COMMAND_TYPES: readonly string[] = ["secrets.ref", "secrets.read", "secrets.writeEnv"];
