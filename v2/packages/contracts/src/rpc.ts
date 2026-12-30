import * as z from "zod";
import { AccountCommand } from "./accounts.js";
import { AcpAgentCommand } from "./acpAgents.js";
import { AgentName, StartedBy } from "./agentName.js";
import { AgentSettingsCommand } from "./agentSettings.js";
import { BrowserTabProjection } from "./browser.js";
import { BuddyCommand } from "./buddies.js";
import { CheckpointCommand, ThreadCheckpoint } from "./checkpoints.js";
import { DevServerProjection } from "./devServers.js";
import { DesktopAppInfo, DiagnosticLog } from "./diagnostics.js";
import { RuntimeEventEnvelope } from "./events.js";
import { FileCommand } from "./files.js";
import { ForgeCommand } from "./forges.js";
import { GitChangesCommand } from "./gitChanges.js";
import { HistoryCommand } from "./history.js";
import { HuddleCommand } from "./huddles.js";
import {
  AccountId,
  BrowserTabId,
  CommandId,
  EnvironmentId,
  ProjectId,
  SessionId,
  TerminalId,
  ThreadId,
  TurnId,
  WorktreeId,
} from "./ids.js";
import { LegacyImportPreview } from "./import.js";
import { ImportedChat } from "./importedChat.js";
import { IssueCommand } from "./issues.js";
import { LimitsCommand } from "./limits.js";
import { McpCommand } from "./mcp.js";
import { MoveCommand } from "./move.js";
import { PluginCommand } from "./plugins.js";
import { SetupDecision, WorktreeSetupProjection } from "./projectConfig.js";
import {
  EnvironmentDescriptor,
  MAX_HISTORY_PAGE,
  RuntimeProjection,
  SupportBundleProjection,
  WorktreeProjection,
} from "./projections.js";
import { ProjectNotes } from "./projectNotes.js";
import {
  PermissionMode,
  ProviderCapabilities,
  ProviderKind,
  ReasoningEffort,
  SubAgentRecipient,
  ThreadActivityProjection,
  ThreadAttachmentReadCommand,
  ThreadAttachmentUpload,
  ThreadMessageProjection,
  ThreadProjection,
  ThreadRequestProjection,
  ThreadSuggestion,
  ThreadVisual,
  ThreadVisualReadCommand,
  TurnCutShort,
  TurnUsage,
  UsageLimitStop,
} from "./provider.js";
import { PullRequestCommand } from "./pullRequest.js";
import { ReviewProjection } from "./review.js";
import { SecretCommand } from "./secrets.js";
import { SkillCommand } from "./skills.js";
import {
  TerminalActivity,
  TerminalAgentLaunch,
  TerminalAttachSnapshot,
  TerminalProjection,
  TerminalStreamMessage,
} from "./terminal.js";
import { ThreadMove } from "./threadMove.js";
import { UsageCommand } from "./usage.js";

export const RUNTIME_PROTOCOL_VERSION = 1 as const;

export const RuntimeCommand = z.discriminatedUnion("type", [
  z.object({ type: z.literal("project.register"), path: z.string().min(1) }),
  z.object({ type: z.literal("project.archive"), projectId: ProjectId }),
  z.object({ type: z.literal("project.git"), projectId: ProjectId, git: z.boolean() }),
  z.object({ type: z.literal("project.agents"), projectId: ProjectId, trusted: z.boolean() }),
  z.object({ type: z.literal("project.rename"), projectId: ProjectId, name: z.string().trim().min(1) }),
  /** Replaces the project notes as a whole. Blank sections are dropped. */
  z.object({ type: z.literal("project.notes.set"), projectId: ProjectId, notes: ProjectNotes }),
  z.object({
    type: z.literal("worktree.create"),
    worktreeId: WorktreeId,
    projectId: ProjectId,
    path: z.string().min(1),
    workspaceRoot: z.string().min(1),
    branch: z.string().min(1),
    baseRef: z.string().min(1).optional(),
    snapshotOf: WorktreeId.optional(),
    checkoutExistingBranch: z.boolean().optional(),
    /** Fetch the base branch first and start from its remote copy, falling back to the local branch. */
    fromRemote: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("worktree.import"),
    worktreeId: WorktreeId,
    projectId: ProjectId,
    path: z.string().min(1),
    branch: z.string().min(1),
    kind: WorktreeProjection.shape.kind,
  }),
  z.object({ type: z.literal("worktree.cancel"), worktreeId: WorktreeId }),
  z.object({ type: z.literal("worktree.retry"), worktreeId: WorktreeId }),
  z.object({
    type: z.literal("worktree.remove"),
    worktreeId: WorktreeId,
    force: z.boolean().optional(),
    /** Also deletes the worktree's branch. With `force`, a branch with unmerged commits is deleted too. */
    deleteBranch: z.boolean().optional(),
  }),
  z.object({ type: z.literal("worktree.archive"), worktreeId: WorktreeId }),
  z.object({ type: z.literal("worktree.removed"), worktreeId: WorktreeId }),
  z.object({ type: z.literal("worktree.archived"), worktreeId: WorktreeId }),
  z.object({
    type: z.literal("worktree.status"),
    worktreeId: WorktreeId,
    status: WorktreeProjection.shape.status,
    errorMessage: z.string().min(1).optional(),
    branch: z.string().min(1).optional(),
  }),
  /** Records the branch now checked out in the worktree, after it was switched or renamed. */
  z.object({ type: z.literal("worktree.branch"), worktreeId: WorktreeId, branch: z.string().min(1).max(255) }),
  z.object({
    type: z.literal("terminal.create"),
    terminalId: TerminalId,
    worktreeId: WorktreeId,
    cwd: z.string().min(1),
    shell: z.string().min(1),
    title: z.string().min(1),
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
    /** Start this agent CLI instead of an interactive shell. The runtime resolves the executable. */
    agent: TerminalAgentLaunch.optional(),
    /** A name for the agent. Rejected when another agent in the project has it. */
    name: AgentName.optional(),
    /** The agent starting this one as its sub-agent. It must be an agent in the same project. */
    startedBy: StartedBy.optional(),
    sessionId: SessionId.optional(),
    /** Arguments for `shell`, so the terminal runs one command instead of an interactive shell. */
    args: z.array(z.string().max(8_000)).max(16).optional(),
  }),
  z.object({ type: z.literal("terminal.write"), terminalId: TerminalId, data: z.string() }),
  z.object({
    type: z.literal("terminal.resize"),
    terminalId: TerminalId,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("terminal.attach"),
    terminalId: TerminalId,
    afterSequence: z.number().int().nonnegative(),
  }),
  /** Recent output for agent tools. Answered by the server; never stored in the event log. */
  z.object({
    type: z.literal("terminal.read"),
    terminalId: TerminalId,
    maxBytes: z.number().int().min(1).max(262_144).optional(),
  }),
  z.object({ type: z.literal("terminal.stop"), terminalId: TerminalId }),
  /** Names a terminal agent, or clears its name with null. */
  z.object({ type: z.literal("terminal.rename"), terminalId: TerminalId, name: AgentName.nullable() }),
  z.object({ type: z.literal("terminal.list") }),
  z.object({ type: z.literal("browser.updated"), tab: BrowserTabProjection }),
  z.object({ type: z.literal("browser.closed"), browserTabId: BrowserTabId }),
  z.object({
    type: z.literal("thread.start"),
    threadId: ThreadId,
    worktreeId: WorktreeId,
    provider: ProviderKind,
    cwd: z.string().min(1),
    /** Explicit confirm to bind another live agent onto a worktree that already has one. */
    shareWorktree: z.boolean().optional(),
    permissionMode: PermissionMode.optional(),
    /** Nobody answers the agent's prompts as they come: it must not stop to ask. See ThreadProjection. */
    unattended: z.literal(true).optional(),
    /** The buddy whose own conversation this is. See ThreadProjection. */
    buddyChat: z.string().min(1).max(200).optional(),
    /** A chat for the Primary's judgment. See ThreadProjection. */
    judging: z.union([z.literal(true), z.literal("manage")]).optional(),
    model: z.string().min(1).max(200).optional(),
    /** A name for the agent. Rejected when another agent in the project has it. */
    name: AgentName.optional(),
    /** The agent starting this one as its sub-agent. It must be an agent in the same project. */
    startedBy: StartedBy.optional(),
    sessionId: SessionId.optional(),
    /** Omitted runs the provider's default account. */
    accountId: AccountId.optional(),
    /** The thread of the same chat this one carries on, when the chat moves to another agent or model. */
    continues: ThreadId.optional(),
    nativeTaskId: z.string().min(1).max(200).optional(),
    /** The chat this agent joins at the person's request. It must be a chat in the same project. */
    joins: ThreadId.optional(),
    /** Starts from a copy of this chat's conversation. It must be a chat on the same worktree. */
    forkOf: ThreadId.optional(),
    /** Set by the runtime when a chat arrives from another machine with its agent's session. */
    carries: ThreadProjection.shape.carries,
  }),
  z.object({
    type: z.literal("thread.send"),
    threadId: ThreadId,
    text: z.string(),
    model: z.string().min(1).optional(),
    /** Omitted runs the turn at the agent's default level. */
    reasoningEffort: ReasoningEffort.optional(),
    /** The model's `fast` value, to run this turn in its faster mode. Omitted runs at standard speed. */
    fast: z.string().min(1).max(60).optional(),
    /** Applies from this turn on. Only providers with permissionSwitch "in-session" accept a change. */
    permissionMode: PermissionMode.optional(),
    attachments: z.array(ThreadAttachmentUpload).max(8).optional(),
    /** Another agent sent it, not the person: the chat shows it as that agent's message. */
    fromThreadId: ThreadId.optional(),
  }),
  /** Sends when the agent finishes its turn and has no open request. Sent right away when it is idle. */
  z.object({
    type: z.literal("thread.queue"),
    threadId: ThreadId,
    queueId: z.string().min(1).max(200),
    text: z.string().min(1),
    model: z.string().min(1).optional(),
    reasoningEffort: ReasoningEffort.optional(),
    fast: z.string().min(1).max(60).optional(),
    permissionMode: PermissionMode.optional(),
    attachments: z.array(ThreadAttachmentUpload).max(8).optional(),
    /**
     * The conversation so far, for an agent that takes over a chat from another one. The agent reads it
     * before the message; the chat shows only the message.
     */
    context: z.string().min(1).max(200_000).optional(),
    /**
     * For a fork: the conversation it came from as text. Read before the message only when the agent could not
     * fork its own session, so a native fork does not read the conversation twice.
     */
    forkContext: z.string().min(1).max(200_000).optional(),
    /** While the agent works, stop its turn so this message goes next, as thread.steer does. */
    steer: z.boolean().optional(),
    /** Another agent sent it, not the person: the chat shows it as that agent's message. */
    fromThreadId: ThreadId.optional(),
    /** Written on a sub-agent's page: the main agent passes it on, and the chat shows it as one quiet line. */
    toSubAgent: SubAgentRecipient.optional(),
    /** ZLI picking up cut-off work by itself: refused once the person has stopped the agent. */
    unlessStopped: z.literal(true).optional(),
    /**
     * ZLI compacting a chat nobody is using: dropped unless the chat is still idle with nothing waiting, and this
     * is still its latest usage record.
     */
    ifIdleSince: z.string().min(1).max(300).optional(),
  }),
  z.object({ type: z.literal("thread.queue.remove"), threadId: ThreadId, queueId: z.string().min(1).max(200) }),
  /** Moves a queued message to the front and interrupts the running turn so it goes next. */
  z.object({ type: z.literal("thread.steer"), threadId: ThreadId, queueId: z.string().min(1).max(200) }),
  /** Internal: sends the oldest queued message if the agent is idle. */
  z.object({ type: z.literal("thread.queue.flush"), threadId: ThreadId }),
  z.object({
    type: z.literal("thread.a2a"),
    messageId: z.string().min(1).max(200),
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    text: z.string().min(1).max(8_000),
  }),
  z.object({ type: z.literal("thread.interrupt"), threadId: ThreadId, turnId: TurnId.optional() }),
  z.object({ type: z.literal("thread.stop"), threadId: ThreadId }),
  /** Names a chat agent, or clears its name with null. */
  z.object({ type: z.literal("thread.rename"), threadId: ThreadId, name: AgentName.nullable() }),
  /** Sets the short title ZLI made for a chat from its first message. */
  z.object({ type: z.literal("thread.title"), threadId: ThreadId, title: z.string().trim().min(1).max(80) }),
  /** Stops every terminal and thread in the session and removes them, with their history, for good. */
  z.object({ type: z.literal("session.delete"), sessionId: SessionId }),
  z.object({
    type: z.literal("thread.status"),
    threadId: ThreadId,
    status: ThreadProjection.shape.status,
    turnId: TurnId.optional(),
    /** The agent's own id for the turn, which messages and activities carry as their turnId. */
    providerTurnId: z.string().min(1).max(200).optional(),
    capabilities: ProviderCapabilities.optional(),
    errorMessage: z.string().min(1).optional(),
    /** With "stopped": the agent died in the middle of a turn, and nobody asked it to end. */
    crashed: z.literal(true).optional(),
    usageLimit: UsageLimitStop.optional(),
    /** With idle: the turn was stopped or failed rather than finished. */
    cutShort: TurnCutShort.optional(),
  }),
  /** Whether a chat stopped at the usage limit carries on by itself once the limit resets. */
  z.object({ type: z.literal("thread.limit.resume"), threadId: ThreadId, autoResume: z.boolean() }),
  /**
   * Brings an ended chat back so the messages already queued on it go out, without adding one. ZLI sends it
   * when a usage limit resets and the chat already has messages waiting.
   */
  z.object({ type: z.literal("thread.wake"), threadId: ThreadId }),
  z.object({ type: z.literal("thread.message"), message: ThreadMessageProjection }),
  /**
   * Reads messages older than the ones the projection keeps, oldest first. Answered by the server; never
   * stored in the event log. With `window`, the kept messages come too, so the answer is the whole stored
   * conversation of those threads in the order it was said.
   */
  z.object({
    type: z.literal("thread.history"),
    threadIds: z.array(ThreadId).min(1).max(50),
    /** Only messages said before this one. Absent: from the newest stored message. */
    before: z.string().min(1).max(200).optional(),
    /** The newest this many of them. Absent: all of them. */
    limit: z.number().int().min(1).max(MAX_HISTORY_PAGE).optional(),
    window: z.literal(true).optional(),
  }),
  /** Reads every kept step of these chats. Answered by the server; never stored in the event log. */
  z.object({ type: z.literal("thread.steps"), threadIds: z.array(ThreadId).min(1).max(50) }),
  /**
   * Reads the conversation of a sub-agent the agent CLI started by itself, from the CLI's own files. `known` is
   * the revision the client already has. Answered by the server; never stored in the event log.
   */
  z.object({
    type: z.literal("subAgent.transcript"),
    threadId: ThreadId,
    activityId: z.string().min(1).max(200),
    known: z.string().min(1).max(100).optional(),
  }),
  /** Ends one sub-agent the agent CLI started by itself. Answered by the server; never stored in the event log. */
  z.object({ type: z.literal("subAgent.stop"), threadId: ThreadId, activityId: z.string().min(1).max(200) }),
  /**
   * Shows a page or an image in the chat, from an agent's show_html or show_image call. It lands in the
   * thread's running turn. The image bytes are stored before the command is recorded, as with thread.send.
   */
  z.object({
    type: z.literal("thread.show"),
    threadId: ThreadId,
    messageId: z.string().min(1).max(200),
    visual: ThreadVisual,
    image: ThreadAttachmentUpload.optional(),
  }),
  /** Reported by the runtime once a fork's agent started: with its own copy of the session, or empty. */
  z.object({
    type: z.literal("thread.fork.resolved"),
    threadId: ThreadId,
    forked: ThreadProjection.shape.forked.unwrap(),
  }),
  /** Reported by the runtime once the agent CLI names its own session, so a later process can resume it. */
  z.object({
    type: z.literal("thread.provider-session"),
    threadId: ThreadId,
    providerSessionId: ThreadProjection.shape.providerSessionId.unwrap(),
  }),
  /** Reported by the runtime when the agent switches models on its own, or back. No model: it is back. */
  z.object({
    type: z.literal("thread.served-model"),
    threadId: ThreadId,
    servedModel: ThreadProjection.shape.servedModel,
  }),
  /** Reported by the runtime as a provider counts a turn's tokens. */
  z.object({
    type: z.literal("thread.usage"),
    threadId: ThreadId,
    turnId: z.string().min(1).max(200),
    usage: TurnUsage,
  }),
  /** Reported by the runtime after a turn, with a guess at the next message. Without one, clears the last guess. */
  z.object({ type: z.literal("thread.suggestion"), threadId: ThreadId, suggestion: ThreadSuggestion.optional() }),
  /** Reported by the runtime when a turn that changed files ends. */
  z.object({ type: z.literal("thread.checkpoint"), checkpoint: ThreadCheckpoint.omit({ recordedAt: true }) }),
  z.object({ type: z.literal("thread.request"), request: ThreadRequestProjection }),
  z.object({ type: z.literal("thread.activity"), activity: ThreadActivityProjection }),
  z.object({ type: z.literal("thread.request.resolved"), threadId: ThreadId, requestId: z.string().min(1) }),
  z.object({
    type: z.literal("thread.respond"),
    threadId: ThreadId,
    requestId: z.string().min(1),
    decision: z.unknown(),
  }),
  z.object({
    type: z.literal("thread.user-input"),
    threadId: ThreadId,
    requestId: z.string().min(1),
    answers: z.record(z.string(), z.string()),
  }),
  z.object({
    type: z.literal("terminal.status"),
    terminalId: TerminalId,
    status: TerminalProjection.shape.status,
    lastSequence: z.number().int().nonnegative().optional(),
    errorMessage: z.string().min(1).optional(),
  }),
  z.object({ type: z.literal("runtime.subscribe"), afterSequence: z.number().int().nonnegative() }),
  z.object({ type: z.literal("runtime.getProjection") }),
  z.object({ type: z.literal("review.refresh"), worktreeId: WorktreeId, baseRef: z.string().min(1) }),
  z.object({ type: z.literal("review.diff"), worktreeId: WorktreeId, path: z.string().min(1).max(4_000) }),
  z.object({ type: z.literal("review.commit"), worktreeId: WorktreeId, message: z.string().min(1).max(10_000) }),
  z.object({
    type: z.literal("review.merge"),
    worktreeId: WorktreeId,
    targetRef: z.string().min(1),
    /** Commits the worktree's uncommitted changes with this message before merging its branch. */
    commitMessage: z.string().min(1).max(10_000).optional(),
  }),
  z.object({ type: z.literal("review.abortMerge"), worktreeId: WorktreeId }),
  z.object({ type: z.literal("review.archive"), worktreeId: WorktreeId }),
  z.object({ type: z.literal("review.updated"), review: ReviewProjection }),
  z.object({
    type: z.literal("diagnostics.createSupportBundle"),
    destinationPath: z.string().min(1),
    allowedRoot: z.string().min(1).optional(),
    desktopLogs: z.array(DiagnosticLog).optional(),
    desktopApp: DesktopAppInfo.optional(),
  }),
  z.object({ type: z.literal("diagnostics.bundle.created"), bundle: SupportBundleProjection }),
  z.object({ type: z.literal("diagnostics.bundle.failed"), message: z.string().min(1) }),
  z.object({ type: z.literal("legacy.scan"), batchId: z.string().min(1), snapshotPath: z.string().min(1) }),
  z.object({ type: z.literal("legacy.scan.completed"), preview: LegacyImportPreview }),
  z.object({
    type: z.literal("legacy.import"),
    batchId: z.string().min(1),
    selectedRecordIds: z.array(z.string().min(1)),
  }),
  z.object({
    type: z.literal("legacy.import.completed"),
    batchId: z.string().min(1),
    importedProjectIds: z.array(ProjectId),
    importedWorktreeIds: z.array(WorktreeId),
  }),
  z.object({ type: z.literal("legacy.rollbackImport"), batchId: z.string().min(1) }),
  z.object({ type: z.literal("legacy.rollback.completed"), batchId: z.string().min(1) }),
  z.object({ type: z.literal("legacy.operation.failed"), batchId: z.string().min(1), message: z.string().min(1) }),
  /** An agent CLI in a terminal started or stopped working, as read from its output. */
  z.object({ type: z.literal("terminal.activity"), terminalId: TerminalId, activity: TerminalActivity }),
  /** A shell printed a local server address. The runtime records it for the terminal's worktree. */
  z.object({ type: z.literal("devserver.detected"), terminalId: TerminalId, url: z.string().min(1).max(2_000) }),
  z.object({ type: z.literal("devserver.stopped"), terminalId: TerminalId, port: DevServerProjection.shape.port }),
  /**
   * Which local servers the agents of these chats started from their shell tools and are still up. Answered
   * directly from the chats' steps and a port check; nothing is recorded.
   */
  z.object({ type: z.literal("devserver.agentServers"), threadIds: z.array(ThreadId).min(1).max(20) }),
  /** Ends the server the agents of these chats started on this port. Refused for any other program there. */
  z.object({
    type: z.literal("devserver.stopAgentServer"),
    threadIds: z.array(ThreadId).min(1).max(20),
    port: DevServerProjection.shape.port,
  }),
  /** Ends a command the chat's agent left running in the background, with every process it started. */
  z.object({
    type: z.literal("devserver.stopBackground"),
    threadId: ThreadId,
    activityId: z.string().min(1).max(200),
  }),
  ThreadAttachmentReadCommand,
  ThreadVisualReadCommand,
  ...FileCommand.options,
  ...PullRequestCommand.options,
  ...GitChangesCommand.options,
  ...CheckpointCommand.options,
  ...MoveCommand.options,
  /** Set by the runtime as a chat leaves for another machine. No `move` lets the chat go on here. */
  z.object({ type: z.literal("thread.move.set"), threadId: ThreadId, move: ThreadMove.optional() }),
  /** Set by the runtime when a chat arrives from another machine. */
  z.object({ type: z.literal("thread.import"), chat: ImportedChat }),
  ...McpCommand.options,
  ...SecretCommand.options,
  ...IssueCommand.options,
  ...ForgeCommand.options,
  ...SkillCommand.options,
  ...PluginCommand.options,
  ...AccountCommand.options,
  ...AcpAgentCommand.options,
  ...LimitsCommand.options,
  ...UsageCommand.options,
  ...AgentSettingsCommand.options,
  ...HistoryCommand.options,
  ...HuddleCommand.options,
  ...BuddyCommand.options,
  /** Reported by the runtime while it copies files and runs zli.json setup in a new worktree. */
  z.object({ type: z.literal("worktree.setup"), setup: WorktreeSetupProjection }),
  /** The person's answer to running zli.json setup commands; the hash pins the exact list they saw. */
  z.object({
    type: z.literal("worktree.setup.respond"),
    worktreeId: WorktreeId,
    commandsHash: z.string().min(1).max(200),
    decision: SetupDecision,
  }),
  /** Retries or resumes a failed or interrupted zli.json setup from its saved step. */
  z.object({ type: z.literal("worktree.setup.retry"), worktreeId: WorktreeId }),
  /** Releases queued agents on a worktree whose setup failed or was interrupted without rerunning setup. */
  z.object({ type: z.literal("worktree.setup.continue"), worktreeId: WorktreeId }),
  /** Reads zli.json from the project folder. Answered by the server; never stored in the event log. */
  z.object({ type: z.literal("project.config"), projectId: ProjectId }),
  /** Reads the branch checked out in the project folder. Answered by the server; never stored in the event log. */
  /** With worktreeId, the branch and commit of that worktree of the project instead of the project folder. */
  z.object({ type: z.literal("project.branch"), projectId: ProjectId, worktreeId: WorktreeId.optional() }),
]);
export type RuntimeCommand = z.infer<typeof RuntimeCommand>;

export const RpcRequest = z.object({
  protocolVersion: z.literal(RUNTIME_PROTOCOL_VERSION),
  commandId: CommandId,
  command: RuntimeCommand,
});
export type RpcRequest = z.infer<typeof RpcRequest>;

export const RuntimeError = z.object({
  code: z.enum([
    "invalid_request",
    "unauthorized",
    "protocol_mismatch",
    "environment_mismatch",
    "unavailable",
    "internal",
  ]),
  message: z.string(),
  retryable: z.boolean(),
});
export type RuntimeError = z.infer<typeof RuntimeError>;

export const RpcResponse = z.discriminatedUnion("accepted", [
  z.object({
    commandId: CommandId,
    accepted: z.literal(true),
    result: z.unknown().optional(),
  }),
  z.object({
    commandId: CommandId,
    accepted: z.literal(false),
    error: RuntimeError,
  }),
]);
export type RpcResponse = z.infer<typeof RpcResponse>;

export const ClientWireMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocolVersion: z.literal(RUNTIME_PROTOCOL_VERSION),
    token: z.string().min(1),
    environmentId: EnvironmentId,
  }),
  z.object({ type: z.literal("command"), request: RpcRequest }),
  z.object({
    type: z.literal("subscribe"),
    afterSequence: z.number().int().nonnegative(),
    /** The client reads quiet chats' steps with `thread.steps`, so its projections leave them out. */
    parkedSteps: z.literal(true).optional(),
    /** Steps it already has stay when their chat goes quiet. A projection without them would cost a slow link more. */
    keepsSteps: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("projection.get") }),
  z.object({
    type: z.literal("terminal.attach"),
    terminalId: TerminalId,
    afterSequence: z.number().int().nonnegative(),
  }),
]);
export type ClientWireMessage = z.infer<typeof ClientWireMessage>;

export const ServerWireMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocolVersion: z.literal(RUNTIME_PROTOCOL_VERSION),
    environment: EnvironmentDescriptor,
  }),
  z.object({ type: z.literal("response"), response: RpcResponse }),
  z.object({ type: z.literal("event"), envelope: RuntimeEventEnvelope }),
  z.object({ type: z.literal("projection"), projection: RuntimeProjection }),
  z.object({ type: z.literal("terminal.snapshot"), snapshot: TerminalAttachSnapshot }),
  z.object({ type: z.literal("terminal.stream"), message: TerminalStreamMessage }),
  z.object({ type: z.literal("error"), error: RuntimeError }),
]);
export type ServerWireMessage = z.infer<typeof ServerWireMessage>;

export const ProjectRegisterResult = z.object({ projectId: ProjectId });
export type ProjectRegisterResult = z.infer<typeof ProjectRegisterResult>;

/**
 * `git` is false when the folder is not a Git repository. When HEAD is detached, `branch` is unset and
 * `detachedAt` holds the short commit it points at.
 */
export const ProjectBranchResult = z.object({
  git: z.boolean(),
  branch: z.string().min(1).optional(),
  detachedAt: z.string().min(1).optional(),
  /** The short commit HEAD points at. Unset in a repository without commits. */
  commit: z.string().min(1).optional(),
});
export type ProjectBranchResult = z.infer<typeof ProjectBranchResult>;

/** Answer to `thread.steps`: the steps as they were right after the event `sequence`. */
export const ThreadStepsResult = z.object({
  sequence: z.number().int().nonnegative(),
  activities: z.array(ThreadActivityProjection),
});
export type ThreadStepsResult = z.infer<typeof ThreadStepsResult>;

/**
 * Answer to `subAgent.transcript`. The messages and steps have the shape of a chat's own, so they are drawn the
 * same way. `none` means the CLI kept no transcript, or has not written it yet. `cut` means older ones were left out.
 */
export const SubAgentTranscriptResult = z.discriminatedUnion("state", [
  z.object({ state: z.literal("none") }),
  z.object({ state: z.literal("unchanged") }),
  z.object({
    state: z.literal("read"),
    revision: z.string().min(1).max(100),
    /** The CLI's id for the sub-agent, which its main agent uses to message it. */
    agentId: z.string().min(1).max(200),
    cut: z.boolean(),
    /** The CLI does not show what was written to this sub-agent, so nothing says whether a message reached it. */
    messagesHidden: z.boolean().optional(),
    messages: z.array(ThreadMessageProjection),
    activities: z.array(ThreadActivityProjection),
  }),
]);
export type SubAgentTranscriptResult = z.infer<typeof SubAgentTranscriptResult>;
/** Answer to `thread.history`. `lost` means older messages existed but are no longer stored anywhere. */
export const ThreadHistoryResult = z.object({
  messages: z.array(ThreadMessageProjection),
  /** Older stored messages remain past the oldest one returned. */
  more: z.boolean(),
  lost: z.boolean(),
});
export type ThreadHistoryResult = z.infer<typeof ThreadHistoryResult>;
