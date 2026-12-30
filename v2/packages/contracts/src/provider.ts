import * as z from "zod";

import { AgentName, StartedBy } from "./agentName.js";
import { AccountId, ProjectId, SessionId, ThreadId, TurnId, WorktreeId } from "./ids.js";
import { ThreadMove } from "./threadMove.js";

export const BuiltInProviderKind = z.enum([
  "codex",
  "claude-code",
  "cursor-agent",
  "droid",
  "opencode",
  "gemini",
  "copilot",
  "kimi",
  "qwen",
  "goose",
  "grok",
  "devin",
  "antigravity",
  "vibe",
]);
export type BuiltInProviderKind = z.infer<typeof BuiltInProviderKind>;
export const BUILT_IN_PROVIDERS = BuiltInProviderKind.options;

/** Identifier for an ACP agent added dynamically from the ACP Registry or a custom command. */
export const DynamicAcpProviderId = z.string().regex(/^acp:[a-z0-9][a-z0-9._-]{0,63}$/u);
export type DynamicAcpProviderId = z.infer<typeof DynamicAcpProviderId>;

export const ProviderKind = z.union([BuiltInProviderKind, DynamicAcpProviderId]);
export type ProviderKind = z.infer<typeof ProviderKind>;

/** Providers a person can see in discovery. */
export const ListedProviderKind = ProviderKind;
export type ListedProviderKind = z.infer<typeof ListedProviderKind>;

export function isBuiltInProvider(value: string): value is BuiltInProviderKind {
  return (BuiltInProviderKind.options as readonly string[]).includes(value);
}

export function isDynamicAcpProvider(value: string): value is DynamicAcpProviderId {
  return DynamicAcpProviderId.safeParse(value).success;
}

/** How much an agent may do without asking. Full access is the default for every launch. */
/** read-only plans without changing files, supervised edits but asks or refuses before risky commands. */
export const PermissionMode = z.enum(["read-only", "supervised", "full-access"]);
export type PermissionMode = z.infer<typeof PermissionMode>;

/**
 * A reasoning level an agent accepts, such as "low", "xhigh", or "max". Each agent and model has
 * its own set, and Droid passes it on the command line, so it cannot start with a dash.
 */
export const ReasoningEffort = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/u);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;

const ReasoningEfforts = z.array(ReasoningEffort).max(20);

export const ProviderModelOption = z.object({
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(200),
  /** Empty means the model has no reasoning levels. Missing means the agent did not say. */
  reasoningEfforts: ReasoningEfforts.optional(),
  defaultReasoningEffort: ReasoningEffort.optional(),
  /** The model the agent runs when none is picked. */
  isDefault: z.boolean().optional(),
  /**
   * The model can run faster at a higher price. The value is what a turn sends to ask for it: Codex's
   * service tier id, or "on" for Claude Code's fast mode. Missing means the model has no faster mode.
   */
  fast: z.string().min(1).max(60).optional(),
});
export type ProviderModelOption = z.infer<typeof ProviderModelOption>;

/**
 * Who an installed agent CLI is signed in as, read from its own files. Left out when ZLI cannot tell,
 * for example when the CLI keeps its login in the system keychain.
 */
export const AgentLogin = z.object({
  status: z.enum(["signed-in", "signed-out"]),
  /** How it pays: a subscription sign-in, or an API key from the environment or its auth file. */
  method: z.enum(["subscription", "api-key"]).optional(),
  email: z.string().min(3).max(320).optional(),
  /** The subscription plan the CLI reports, such as "pro". */
  plan: z.string().min(1).max(40).optional(),
});
export type AgentLogin = z.infer<typeof AgentLogin>;

/**
 * Why the agent's last run under its usual login failed, when the agent's own error said the account cannot
 * run it: signed out (or the login expired), or no plan, credits, or subscription that covers it. Most of
 * this is only known from a run, so it is kept until a later run succeeds, the login changes, or the person
 * clears it to try again.
 */
export const AgentRunProblem = z.object({
  kind: z.enum(["signed-out", "no-plan"]),
  /** The agent's own words, trimmed. */
  message: z.string().min(1).max(300),
  at: z.string().datetime({ offset: true }),
});
export type AgentRunProblem = z.infer<typeof AgentRunProblem>;

export const ProviderDiscovery = z.discriminatedUnion("status", [
  z.object({
    provider: ListedProviderKind,
    displayName: z.string().min(1),
    status: z.literal("found"),
    path: z.string().min(1),
    bundled: z.boolean().optional(),
    grokCli: z.boolean().optional(),
    version: z.string().min(1).max(80).optional(),
    models: z.array(ProviderModelOption).optional(),
    /** Levels for models that list none of their own, including the agent's default model. */
    reasoningEfforts: ReasoningEfforts.optional(),
    login: AgentLogin.optional(),
    problem: AgentRunProblem.optional(),
    /** Present for dynamic ACP agents added from the ACP Registry or custom configuration. */
    acpSource: z.enum(["registry", "custom"]).optional(),
    /** Optional icon URL from the ACP Registry. */
    iconUrl: z.string().url().max(2_000).optional(),
    /** Optional short description from the ACP Registry or custom configuration. */
    description: z.string().max(400).optional(),
    /** True when the agent only supports Chat mode (e.g. dynamic ACP agents). */
    chatOnly: z.boolean().optional(),
  }),
  z.object({
    provider: ListedProviderKind,
    displayName: z.string().min(1),
    status: z.literal("missing"),
    reason: z.string().min(1),
  }),
]);
export type ProviderDiscovery = z.infer<typeof ProviderDiscovery>;

/**
 * The desktop lists every agent it knows, installed or not. A phone app built before an agent was added
 * drops that entry instead of refusing the whole projection and never loading.
 */
export const ProviderDiscoveryList = z.array(z.unknown()).transform((entries) =>
  entries.flatMap((entry) => {
    const parsed = ProviderDiscovery.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  }),
);

export const ProviderCapabilities = z.object({
  exactResume: z.boolean().optional(),
  structuredApproval: z.boolean().optional(),
  structuredUserInput: z.boolean().optional(),
  conversationRollback: z.boolean().optional(),
  modelSwitch: z.enum(["in-session", "unsupported"]).optional(),
  /** in-session means a turn can run under a different permission mode than the last one. */
  permissionSwitch: z.enum(["in-session", "unsupported"]).optional(),
  /** Levels this session's agent reported when it started, for agents that report them per session. */
  reasoningEfforts: ReasoningEfforts.optional(),
  /**
   * native: a "/compact" message makes the agent summarize its own context in the same session. Missing
   * means it has no way ZLI can drive, so ZLI asks it for a summary and carries on in a fresh session.
   */
  compaction: z.enum(["native"]).optional(),
  /** The native "/compact" takes focus text after it, such as "/compact keep the API decisions". */
  compactionInstructions: z.boolean().optional(),
  /**
   * native: a message sent mid-turn joins the running turn, and the agent reads it at its next step without
   * stopping. Missing means a steer stops the turn and sends the message as the next one.
   */
  steering: z.enum(["native"]).optional(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilities>;

/** The plan's usage limit stopped the agent. resetsAt is when it lifts, when the agent said. */
export const UsageLimitStop = z.object({ resetsAt: z.string().datetime({ offset: true }).optional() });
export type UsageLimitStop = z.infer<typeof UsageLimitStop>;

/** A guess at the person's next message, offered in the empty message box. The id tells one offer from the next. */
export const ThreadSuggestion = z.object({
  id: z.string().min(1).max(100),
  text: z.string().min(1).max(500),
});
export type ThreadSuggestion = z.infer<typeof ThreadSuggestion>;

export const ThreadProjection = z.object({
  threadId: ThreadId,
  worktreeId: WorktreeId,
  provider: z.string().min(1),
  status: z.enum(["starting", "idle", "working", "waiting", "stopped", "failed"]),
  activeTurnId: TurnId.optional(),
  capabilities: ProviderCapabilities,
  errorMessage: z.string().min(1).optional(),
  /** The latest thing sent was a request to compact, known from the moment it is sent, before its message shows. */
  compactSent: z.literal(true).optional(),
  /**
   * When it failed, or its agent died in the middle of a turn. Gone once it runs again. Unlike updatedAt, a rename
   * does not move it.
   */
  failedAt: z.string().datetime({ offset: true }).optional(),
  /**
   * Set while the agent is stopped at the plan's usage limit. With autoResume, ZLI tells it to carry on
   * once the limit resets.
   */
  usageLimit: UsageLimitStop.extend({ autoResume: z.boolean().optional() }).optional(),
  /**
   * The person stopped this agent's work and has not sent it anything since. Work cut off after that, by a crash
   * or a restart of ZLI, is left stopped instead of picked up by itself.
   */
  stopRequested: z.literal(true).optional(),
  permissionMode: PermissionMode.optional(),
  /**
   * Nobody answers this agent's prompts as they come, as in a buddy's chat or job. It never stops to ask the
   * person a question or to approve a plan; it says what it needs in its reply instead.
   */
  unattended: z.literal(true).optional(),
  /** The buddy whose own conversation with the person this is. It shows on that buddy's page, never among the chats. */
  buddyChat: z.string().min(1).max(200).optional(),
  /** A one-off chat in which the Primary looks at what a watched chat did. It has no tools: see `canJudge`.
   * "manage": it decides the next step of a chat it was given. Those count toward a daily limit of their own. */
  judging: z.union([z.literal(true), z.literal("manage")]).optional(),
  model: z.string().min(1).max(200).optional(),
  /**
   * The model the agent runs instead of `model`, when it switched on its own, as Droid does to a Droid Core
   * model once standard usage is used up. Absent while it runs the model the chat asked for.
   */
  servedModel: z.string().min(1).max(200).optional(),
  /** A short title ZLI made once from the chat's first message. A title the person typed still wins. */
  chatTitle: z.string().min(1).max(80).optional(),
  /** Set after a turn completes, until the next message. */
  suggestion: ThreadSuggestion.optional(),
  /** The level the last message was sent at, so the chat opens on it again. */
  reasoningEffort: ReasoningEffort.optional(),
  /** The name the person gave this agent. */
  name: AgentName.optional(),
  startedBy: StartedBy.optional(),
  /** Set when the buddy or helper this chat came from is deleted, so it still counts as the buddy's. */
  forBuddy: z.literal(true).optional(),
  originPromptId: z.string().min(1).optional(),
  sessionId: SessionId.optional(),
  /**
   * The agent CLI's own id for this conversation, such as a Claude session or a Codex thread. A new process
   * resumes the chat from it after the old one ended, for example when ZLI restarted.
   */
  providerSessionId: z.string().min(1).max(500).optional(),
  /** The account the agent runs under. Threads from before accounts existed have none. */
  accountId: AccountId.optional(),
  /**
   * The thread this one carries on, when the person moved the chat to another agent or model. The chat
   * shows both as one conversation.
   */
  continues: ThreadId.optional(),
  nativeTaskId: z.string().min(1).max(200).optional(),
  /**
   * The chat this agent was brought into by the person. Its replies show inside that chat, beside the
   * chat's own agent, and the person talks to it there by name.
   */
  joins: ThreadId.optional(),
  /**
   * The chat this one forked from, such as a side chat. It starts with that chat's conversation: a copy of the
   * agent's own session where the agent can fork one, else the conversation as text with its first message.
   */
  forkOf: ThreadId.optional(),
  /** How the fork got the conversation, once its agent started: its own session copy, or the text. */
  forked: z.enum(["native", "copy"]).optional(),
  /**
   * An agent session brought from another machine. The agent starts on a copy of it, as a fork does, and `forked`
   * says whether that worked.
   */
  carries: z.string().min(1).max(500).optional(),
  /** The chat is moving to another machine, or lives there now. It takes no messages here. */
  move: ThreadMove.optional(),
  createdAt: z.string().datetime({ offset: true }).optional(),
  updatedAt: z.string().datetime({ offset: true }).optional(),
});
export type ThreadProjection = z.infer<typeof ThreadProjection>;

/** The thread offering this suggestion, or none. */
export function withSuggestion(thread: ThreadProjection, suggestion: ThreadSuggestion | undefined): ThreadProjection {
  const { suggestion: _previous, ...rest } = thread;
  return suggestion ? { ...rest, suggestion } : rest;
}

export const ImageMimeType = z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export type ImageMimeType = z.infer<typeof ImageMimeType>;

/**
 * Images, plus plain text for long pastes that would bury the message they belong to. SVG only comes from
 * show_image: agents cannot read it as an image, so it is never in ImageMimeType.
 */
export const AttachmentMimeType = z.enum([...ImageMimeType.options, "image/svg+xml", "text/plain"]);
export type AttachmentMimeType = z.infer<typeof AttachmentMimeType>;

export function isImageMimeType(value: string): value is ImageMimeType {
  return (ImageMimeType.options as readonly string[]).includes(value);
}

/** File bytes as sent by a client. The runtime stores them on disk before the command is recorded. */
export const ThreadAttachmentUpload = z
  .object({
    name: z.string().min(1).max(255),
    mimeType: AttachmentMimeType,
    dataBase64: z.string().min(1).max(14_000_000).optional(),
    path: z.string().min(1).max(4_000).optional(),
  })
  .refine((value) => (value.dataBase64 === undefined) !== (value.path === undefined), {
    message: "An attachment needs either dataBase64 or path, not both.",
  });
export type ThreadAttachmentUpload = z.infer<typeof ThreadAttachmentUpload>;

/** A stored file the agent can read from disk. */
export const ThreadAttachment = z.object({
  name: z.string().min(1).max(255),
  mimeType: AttachmentMimeType,
  path: z.string().min(1).max(4_000),
});
export type ThreadAttachment = z.infer<typeof ThreadAttachment>;

/**
 * Reads back a file that a message in the thread carried, so the chat can show it. The runtime
 * answers directly, outside the event log, and only for a path one of the thread's messages recorded.
 */
export const ThreadAttachmentReadCommand = z.object({
  type: z.literal("thread.attachment.read"),
  threadId: ThreadId,
  path: z.string().min(1).max(4_000),
});
export type ThreadAttachmentReadCommand = z.infer<typeof ThreadAttachmentReadCommand>;

export const ThreadAttachmentData = z.object({
  name: z.string().min(1).max(255),
  mimeType: AttachmentMimeType,
  size: z.number().int().nonnegative(),
  dataBase64: z.string(),
});
export type ThreadAttachmentData = z.infer<typeof ThreadAttachmentData>;

/** The HTML of a page the agent showed, for a client whose copy of the message came without it. */
export const ThreadVisualReadCommand = z.object({
  type: z.literal("thread.visual.read"),
  threadId: ThreadId,
  messageId: z.string().min(1).max(200),
});
export type ThreadVisualReadCommand = z.infer<typeof ThreadVisualReadCommand>;

export const ThreadVisualData = z.object({ html: z.string() });
export type ThreadVisualData = z.infer<typeof ThreadVisualData>;

/** The most HTML one show_html call can put in the chat. */
export const MAX_VISUAL_HTML_CHARS = 512 * 1024;

/**
 * Where the desktop app serves the empty page that show_html frames load, with its own content policy:
 * a frame written into the app's page would inherit the app's policy, which keeps inline scripts off.
 */
export const VISUAL_FRAME_URL = "zli-v2://frame/visual.html";

/**
 * Something an agent put in its chat with show_html or show_image. An image's file is the message's one
 * attachment. shownAt places it among the turn's steps.
 */
export const ThreadVisual = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("html"),
    title: z.string().trim().min(1).max(120),
    html: z.string().min(1).max(MAX_VISUAL_HTML_CHARS),
    /** The agent's guess at the page's height in pixels, used until the page reports its own. */
    height: z.number().int().min(40).max(4_000).optional(),
    shownAt: z.string().datetime({ offset: true }),
  }),
  z.object({
    kind: z.literal("image"),
    caption: z.string().trim().min(1).max(1_000).optional(),
    shownAt: z.string().datetime({ offset: true }),
  }),
]);
export type ThreadVisual = z.infer<typeof ThreadVisual>;

/** The sub-agent an agent started by itself that a message to its main agent is meant for. */
export const SubAgentRecipient = z.object({
  /** The sub-agent's step in the chat, which its page opens from. */
  activityId: z.string().min(1).max(300),
  /** As long as a sub-agent's name can be, so a message to any of them is accepted. */
  name: z.string().min(1).max(500),
});
export type SubAgentRecipient = z.infer<typeof SubAgentRecipient>;

export const ThreadMessageProjection = z.object({
  messageId: z.string().min(1),
  threadId: ThreadId,
  turnId: z.string().min(1).optional(),
  role: z.enum(["user", "assistant", "system", "agent"]),
  text: z.string(),
  /** Sending thread when role is "agent". The text is untrusted. */
  sourceThreadId: ThreadId.optional(),
  /**
   * An agent's message the receiving agent took as its next message, so it starts a turn as the person's
   * messages do. A note delivered with thread.a2a only sits in the chat and has no mark.
   */
  prompted: z.literal(true).optional(),
  attachments: z.array(ThreadAttachment).max(8).optional(),
  /** The person sent it while the agent worked, to join its turn or cut it short. */
  steered: z.literal(true).optional(),
  /** The id it was queued under, which says where a message to a buddy came from. Older messages have none. */
  queueId: z.string().min(1).max(200).optional(),
  /** The person wrote it on a sub-agent's page, for the main agent to pass on. */
  toSubAgent: SubAgentRecipient.optional(),
  /** An assistant message with no text of its own: a page or image the agent showed. */
  visual: ThreadVisual.optional(),
  createdAt: z.string().datetime({ offset: true }).optional(),
});
export type ThreadMessageProjection = z.infer<typeof ThreadMessageProjection>;

export const ThreadRequestProjection = z.object({
  requestId: z.string().min(1),
  threadId: ThreadId,
  kind: z.enum(["approval", "user-input"]),
  payload: z.record(z.string(), z.unknown()),
});
export type ThreadRequestProjection = z.infer<typeof ThreadRequestProjection>;

/** The sub-agent behind an open request, when its main agent only carries the question to the person. */
export const RequestSubAgent = z.object({
  /** The sub-agent's step in the chat. Missing for one the chat has no row for. */
  activityId: z.string().min(1).max(300).optional(),
  name: z.string().min(1),
});
export type RequestSubAgent = z.infer<typeof RequestSubAgent>;

export function requestSubAgent(request: { payload: Record<string, unknown> }): RequestSubAgent | undefined {
  return RequestSubAgent.safeParse(request.payload.subAgent).data;
}

/** A message waiting for its agent to finish the current turn. Sent in order, oldest first. */
export const ThreadQueuedMessage = z.object({
  queueId: z.string().min(1).max(200),
  threadId: ThreadId,
  text: z.string().min(1),
  model: z.string().min(1).max(200).optional(),
  reasoningEffort: ReasoningEffort.optional(),
  fast: z.string().min(1).max(60).optional(),
  permissionMode: PermissionMode.optional(),
  attachments: z.array(ThreadAttachment).max(8).optional(),
  /**
   * The conversation so far, for an agent that takes over a chat from another one. The agent reads it
   * before the message; the chat shows only the message.
   */
  context: z.string().min(1).max(200_000).optional(),
  /** A fork's conversation as text, read before the message only when the agent could not fork it natively. */
  forkContext: z.string().min(1).max(200_000).optional(),
  /** Steered: it cut the running turn short and goes next. */
  steered: z.literal(true).optional(),
  /** Another agent sent it, not the person. */
  fromThreadId: ThreadId.optional(),
  toSubAgent: SubAgentRecipient.optional(),
  queuedAt: z.string().datetime({ offset: true }).optional(),
});
export type ThreadQueuedMessage = z.infer<typeof ThreadQueuedMessage>;

const TokenCount = z.number().int().nonnegative();

/** What a provider reported for one turn. A missing field means the provider did not report it. */
export const TurnUsage = z.object({
  /** Every prompt token, cached or not. */
  inputTokens: TokenCount.optional(),
  /** The part of inputTokens served from the provider's prompt cache. */
  cachedInputTokens: TokenCount.optional(),
  outputTokens: TokenCount.optional(),
  /** The provider's own estimate in US dollars. */
  costUsd: z.number().nonnegative().optional(),
  /** Tokens in the context window at the end of the turn, out of contextWindow. */
  contextTokens: TokenCount.optional(),
  contextWindow: z.number().int().positive().optional(),
  /** When the prompt cache from the turn's last request runs out, in epoch milliseconds. */
  promptCacheExpiresAt: z.number().int().positive().optional(),
});
export type TurnUsage = z.infer<typeof TurnUsage>;

/**
 * When one turn ran. It starts when the thread reports working on it and ends when the thread goes
 * idle, stops, or fails. status is how it ended.
 */
export const ThreadTurnProjection = z.object({
  threadId: ThreadId,
  turnId: z.string().min(1).max(200),
  startedAt: z.string().datetime({ offset: true }),
  completedAt: z.string().datetime({ offset: true }).optional(),
  status: z.enum(["completed", "failed", "stopped"]).optional(),
});
/** How a turn ended when it did not run to its end but left the chat ready for the next message. */
export const TurnCutShort = z.enum(["failed", "stopped"]);
export type TurnCutShort = z.infer<typeof TurnCutShort>;
export type ThreadTurnProjection = z.infer<typeof ThreadTurnProjection>;

/** One turn's usage. Kept after its session is deleted, so spend history stays complete. */
export const ThreadUsageRecord = z.object({
  usageId: z.string().min(1).max(300),
  threadId: ThreadId,
  turnId: z.string().min(1).max(200),
  provider: z.string().min(1),
  projectId: ProjectId.optional(),
  model: z.string().min(1).max(200).optional(),
  accountId: AccountId.optional(),
  recordedAt: z.string().datetime({ offset: true }).optional(),
  usage: TurnUsage,
});
export type ThreadUsageRecord = z.infer<typeof ThreadUsageRecord>;

/** reasoning is the agent's thinking between steps, as the provider streams it. It has text, not a tool call. */
export const ThreadActivityKind = z.enum(["command", "file-read", "file-edit", "search", "web", "tool", "reasoning"]);
export type ThreadActivityKind = z.infer<typeof ThreadActivityKind>;

/**
 * A connector a tool call is about. sign-in: the call failed until the person signs in to the server.
 * request: the agent asked the person to connect it. server is a server name or a catalog id.
 */
export const ThreadActivityConnector = z.object({
  server: z.string().min(1).max(100),
  reason: z.enum(["sign-in", "request"]),
});
export type ThreadActivityConnector = z.infer<typeof ThreadActivityConnector>;

/** One step of the plan an agent keeps while it works, such as Claude's todo list or Codex's plan. */
export const ThreadActivityTodo = z.object({
  text: z.string().min(1).max(500),
  status: z.enum(["pending", "in_progress", "completed"]),
});
export type ThreadActivityTodo = z.infer<typeof ThreadActivityTodo>;

/** One argument of a tool call. value is the argument as text, JSON for anything that is not a string. */
export const ThreadActivityInput = z.object({
  key: z.string().min(1).max(100),
  value: z.string().max(4_000),
});
export type ThreadActivityInput = z.infer<typeof ThreadActivityInput>;

/** A page a web search or fetch looked at. */
export const ThreadActivitySource = z.object({
  url: z.string().min(1).max(2_000),
  title: z.string().min(1).max(300).optional(),
});
export type ThreadActivitySource = z.infer<typeof ThreadActivitySource>;

/** Reasoning text kept per step. Longer thinking keeps its start and is marked truncated. */
export const MAX_REASONING_TEXT = 20_000;
/** Characters kept across all of a tool call's input values. */
export const MAX_ACTIVITY_INPUT = 4_000;
export const MAX_ACTIVITY_SOURCES = 20;

/**
 * One tool call inside a turn. Updates with the same activityId replace earlier ones, except a
 * reasoning step's text, which each update extends.
 */
export const ThreadActivityProjection = z.object({
  activityId: z.string().min(1).max(200),
  subAgent: z.string().trim().min(1).max(500).optional(),
  originPromptId: z.string().min(1).optional(),
  threadId: ThreadId,
  turnId: z.string().min(1).optional(),
  kind: ThreadActivityKind,
  /** Short human summary such as "Read src/app.ts" or "npm test". */
  title: z.string().min(1).max(500),
  /** Tail of the tool output or error text. */
  detail: z.string().max(4_000).optional(),
  status: z.enum(["running", "completed", "failed"]),
  files: z.array(z.string().min(1).max(4_000)).max(100).optional(),
  /** The command line, for a command whose title is the agent's description of it. */
  command: z.string().min(1).max(2_000).optional(),
  /** The agent left the command running in the background, so the step finished while the process may not have. */
  background: z.literal(true).optional(),
  /** Lines an edit added and removed, when the agent reported enough to count them. */
  lines: z
    .object({ added: z.number().int().min(0).max(10_000_000), removed: z.number().int().min(0).max(10_000_000) })
    .optional(),
  /** How much of the turn's reply had arrived when the call started, which places it inside the reply. */
  textOffset: z.number().int().min(0).max(100_000_000).optional(),
  connector: ThreadActivityConnector.optional(),
  /** The agent's whole plan as of this call, for a call that writes its todo list or plan. */
  todos: z.array(ThreadActivityTodo).max(100).optional(),
  /** When the runtime first recorded the step and when it saw it finish. Older steps have neither. */
  startedAt: z.string().datetime({ offset: true }).optional(),
  completedAt: z.string().datetime({ offset: true }).optional(),
  /** Time between those two that it was finished, before a message set it working again. */
  idleMs: z.number().int().min(0).optional(),
  /**
   * The arguments the agent called the tool with, for steps whose title, command, and files do not
   * already show them (tool, MCP, web, and search steps).
   */
  input: z.array(ThreadActivityInput).max(30).optional(),
  /** Pages a web search found or a fetch read, in the order the provider reported them. */
  urls: z.array(ThreadActivitySource).max(MAX_ACTIVITY_SOURCES).optional(),
  /** A reasoning step's text. On an update it is the part that arrived since the last one. */
  text: z.string().max(MAX_REASONING_TEXT).optional(),
  /** The reasoning ran past MAX_REASONING_TEXT and the rest was dropped. */
  truncated: z.boolean().optional(),
});
export type ThreadActivityProjection = z.infer<typeof ThreadActivityProjection>;
