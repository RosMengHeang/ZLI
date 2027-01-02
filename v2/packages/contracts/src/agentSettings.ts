import * as z from "zod";

import { ThreadId } from "./ids.js";
import { ListedProviderKind, ProviderModelOption } from "./provider.js";

/** The one shorter history a person can pick: a month of the change log. */
export const HISTORY_RETENTION_DAYS = 30;

/** Who writes chat titles: nobody, or one agent for every chat. Without a model, the agent's smallest one. */
export const ChatTitleSetting = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("off") }),
  z.object({
    mode: z.literal("agent"),
    provider: ListedProviderKind,
    model: ProviderModelOption.shape.id.optional(),
  }),
]);
export type ChatTitleSetting = z.infer<typeof ChatTitleSetting>;

/**
 * Settings the runtime applies itself, such as when it starts a chat agent. Kept by the runtime, not the
 * browser, because the runtime launches the agents and owns the database.
 */
export const AgentSettings = z.object({
  /**
   * Days of the runtime's change log to keep. Older entries are deleted once the saved state covers them;
   * chats and their messages are kept either way. Missing keeps the whole log.
   */
  historyRetentionDays: z.literal(HISTORY_RETENTION_DAYS).optional(),
  /** Whether a chat suggests the person's next message after a turn. Missing means it does. */
  suggestPrompts: z.boolean().optional(),
  /** Missing means each chat's own agent writes its title. */
  chatTitles: ChatTitleSetting.optional(),
});
export type AgentSettings = z.infer<typeof AgentSettings>;

/**
 * Whether the runtime compacts long chats the person stepped away from, just before their prompt cache expires.
 * `skip` lists chats the person is done with, as of `skipAt` (epoch milliseconds): one they wrote in later is in use
 * again. The app says so each time it connects, so nothing is kept on disk.
 */
export const IdleCompactPlan = z.object({
  enabled: z.boolean(),
  skip: z.array(ThreadId).max(20_000),
  skipAt: z.number().optional(),
});
export type IdleCompactPlan = z.infer<typeof IdleCompactPlan>;

/** Handled directly by the runtime server; never stored in the event log. */
export const AgentSettingsCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("agentSettings.read") }),
  /** Replaces every setting. Replies with the saved settings. */
  z.object({ type: z.literal("agentSettings.save"), settings: AgentSettings }),
  z.object({ type: z.literal("agentSettings.idleCompact"), plan: IdleCompactPlan }),
]);
export type AgentSettingsCommand = z.infer<typeof AgentSettingsCommand>;
export const AGENT_SETTINGS_COMMAND_TYPES = [
  "agentSettings.read",
  "agentSettings.save",
  "agentSettings.idleCompact",
] as const;
