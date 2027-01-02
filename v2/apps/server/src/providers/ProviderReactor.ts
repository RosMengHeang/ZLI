import { createHash, randomUUID } from "node:crypto";
import { freemem, totalmem } from "node:os";
import { authoredText } from "@zli-v2/client-runtime";

import {
  type Account,
  APP_DRAFT_PREFIX,
  APP_DRAFT_TTL_MS,
  buddyAnswerQueueId,
  buddyTurns,
  CommandId,
  followUpsIn,
  isAppDraft,
  isAskCard,
  isCompactCommand,
  isZliCard,
  type ListedProviderKind,
  MAX_REASONING_TEXT,
  messageGroups,
  ProviderKind,
  pickedModels,
  pickedModelsNote,
  projectNotesContext,
  type RuntimeEventEnvelope,
  type RuntimeProjection,
  requestGroup,
  requestMessage,
  requestSubAgent,
  type ThreadAttachment,
  ThreadId,
  type ThreadProjection,
  type ThreadRequestProjection,
  type ThreadSuggestion,
  type TurnCutShort,
  TurnId,
  waitingMessages,
} from "@zli-v2/contracts";
import { isContentRefusal } from "../accounts/runProblems.js";
import { AGENT_MCP_SERVER, BROWSER_MCP_SERVER, MOBILE_MCP_SERVER } from "../browser-tool/browserTool.js";
import { buddyAccess } from "../buddies/approvals.js";
import { stableId } from "../buddies/stableId.js";
import type { TurnCheckpoints, TurnStart } from "../checkpoints/TurnCheckpoints.js";
import { LeftRunning, type LeftRunningHost } from "../devservers/leftRunning.js";
import type { AppsCall, AppsRunResult, AppsVerdict } from "../mcp/AppsProxy.js";
import { appsCallEmail, describeAppsCall, withEmailEdits } from "../mcp/appsPolicy.js";
import { CONNECTED_APPS_SERVER } from "../mcp/ConnectedApps.js";
import { chatThreads } from "../move/ChatPackage.js";
import type { Engine } from "../orchestration/Engine.js";
import { storeThreadAttachments } from "../rpc/attachments.js";
import { trustedProject } from "../terminal/agentTrust.js";
import { approvalAllowed } from "./ClaudeCodeProviderAdapter.js";
import { conversationRecap } from "./conversationRecap.js";
import type {
  ProviderAccount,
  ProviderEvent,
  ProviderService,
  ProviderSession,
  ProviderSessionStart,
} from "./ProviderService.js";

/** Turns a thread's account into the environment its agent runs with. Undefined means the usual login. */
export type ThreadAccountResolver = (
  provider: ListedProviderKind,
  accountId?: string,
) => Promise<ProviderAccount | undefined>;

type StartIntent = Extract<RuntimeEventEnvelope["event"], { type: "thread.start.requested" }>;
type SendIntent = Extract<RuntimeEventEnvelope["event"], { type: "thread.send.requested" }>;
type SessionInput = ProviderSessionStart & { provider: ProviderKind };
type ActivityEvent = Extract<ProviderEvent, { type: "activity" }>;
type UsageEvent = Extract<ProviderEvent, { type: "usage" }>;
type ThreadStatus = "starting" | "idle" | "working" | "waiting" | "stopped" | "failed";
/** Whether a turn the agent reported over was stopped or failed. Each agent has its own words for it. */
function turnCutShort(event: { status: string; errorMessage?: string }): TurnCutShort | undefined {
  if (/^(?:interrupted|cancell?ed|aborted|stopped)$/iu.test(event.status)) return "stopped";
  return event.errorMessage || /fail|error/iu.test(event.status) ? "failed" : undefined;
}

type StatusDetail = {
  turnId?: string;
  capabilities?: ReturnType<ProviderService["getCapabilities"]>;
  errorMessage?: string;
  crashed?: boolean;
  usageLimit?: { resetsAt?: string };
  cutShort?: TurnCutShort;
};
type PendingDelta = { threadId: string; turnId: string; text: string; timer: ReturnType<typeof setTimeout> };
type ReasoningEvent = Extract<ProviderEvent, { type: "reasoning.delta" | "reasoning.completed" }>;
/** A reasoning block that has not finished. sent counts the characters recorded so far, which MAX_REASONING_TEXT caps. */
type OpenReasoning = {
  threadId: string;
  turnId: string;
  reasoningId: string;
  pending: string;
  sent: number;
  truncated: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
};

/** Streaming fragments are coalesced so one reply is one durable event per flush, not one per token. */
const DELTA_FLUSH_MS = 120;
/** An "@" that can open a model's name, unlike the one in an email address. */
const MENTION = /(?<![^\s([{"'])@[\p{L}\p{N}]/u;
const LIVE_STATUSES = new Set<ThreadStatus>(["starting", "idle", "working", "waiting"]);
const MAX_ACTIVITY_TITLE = 500;
const MAX_ACTIVITY_DETAIL = 4_000;
const MAX_ACTIVITY_ID = 200;
const MAX_ENDED_TURNS = 20;
const TAKEOVER_RETRY_BRIEF =
  "This chat was moved to you from another agent in ZLI, in the same folder. Its earlier conversation was left out of this message.";
const MAX_PROVIDER_SESSION_ID = 500;
const CARRY_LOST_NOTE =
  "The agent could not open its session from the other machine, so it starts a new one. It reads this chat with your next message.";
const FRESH_START_NOTE =
  "The earlier conversation could not be resumed, so the agent started over. ZLI gives it the end of the messages above with your next message.";
/**
 * How long an agent can sit idle before ZLI ends its process. Each idle CLI holds 100 MB or more, so a
 * long list of chats would otherwise keep all of them in memory. The chat stays idle, keeps its name,
 * and the next message starts the process again on the same conversation.
 */
export const DEFAULT_IDLE_STOP_MS = 10 * 60_000;

/**
 * Idle agents that keep their process, so switching between the chats in use answers at once. Past this,
 * the agent idle longest gives back its process; its next message starts it again in about a second.
 */
export const DEFAULT_MAX_WARM_AGENTS = 4;

/**
 * When the machine runs short of memory, an agent idle this long gives back its process, and only the one
 * used last stays running. With memory to spare the usual limits above apply, so answers stay quick.
 */
export const LOW_MEMORY_IDLE_STOP_MS = 90_000;
export const LOW_MEMORY_WARM_AGENTS = 1;
const LOW_MEMORY_SWEEP_MS = 30_000;
/** Below this share of free memory, Windows and macOS start paging, which slows the whole machine. */
const LOW_MEMORY_FREE_SHARE = 0.15;

export function systemMemoryLow(): boolean {
  return freemem() / totalmem() < LOW_MEMORY_FREE_SHARE;
}

/**
 * How long a failed agent keeps its process after its last output. The next message in the chat starts a new
 * process, so the old one only holds memory for itself and the MCP and language servers it started.
 */
export const FAILED_STOP_MS = 60_000;

/** Failed tries to see what an idle agent left running before it is parked anyway, so none is kept for good. */
const MAX_LOOKUPS = 3;

/** What ZLI sends for the person when it starts an agent again after its turn was cut off. */
export const CONTINUE_PROMPT = "Your last turn was cut off before it finished. Continue where you left off.";
const CRASH_RESUME_NOTE =
  "The agent stopped in the middle of its turn, so ZLI started it again on the same conversation and asked it to continue.";
const RESTART_RESUME_NOTE =
  "ZLI restarted while the agent was working, so it started the agent again on the same conversation and asked it to continue.";
/** A turn cut off by a restart longer ago than this is left for the person, as their plans may have moved on. */
const RESTART_RESUME_WINDOW_MS = 30 * 60_000;

/** A longer guess is not something a person would have typed, and it would fill the message box. */
const MAX_SUGGESTION = 300;

/** An idle or failed thread whose agent process was ended to save memory. `stopped` settles once the process is gone. */
type Parked = { stopped: Promise<void> };
/** Events that mean the agent has work again, so its idle clock starts over. */
const WAKING_EVENTS = new Set([
  "thread.send.requested",
  "thread.queued",
  "thread.request.requested",
  "thread.resume.requested",
  "thread.start.requested",
]);

export class ProviderReactor {
  private readonly tasks = new Set<Promise<void>>();
  private readonly pendingDeltas = new Map<string, PendingDelta>();
  /** Reasoning blocks that started and have not finished, keyed by thread and the provider's block id. */
  private readonly openReasoning = new Map<string, OpenReasoning>();
  /** Threads whose session was deleted. Late provider output for them has no record to land on. */
  private readonly deleted = new Set<string>();
  /** Answers with a masked field, on their way to the agent. Kept only here; the event says "[hidden]". */
  private readonly heldAnswers = new Map<string, Record<string, string>>();
  /** The provider's id for each thread's current turn, as the provider reports it. */
  private readonly activeTurns = new Map<string, string>();
  /**
   * Turns that already ended, per thread. An interrupted turn can still report completion after the
   * next queued message has started, and that late report must not mark the new turn idle.
   */
  private readonly endedTurns = new Map<string, string[]>();
  /** The files before each running turn, keyed by thread and the provider's turn id. */
  private readonly turnStarts = new Map<string, TurnStart>();
  /**
   * The first message of a chat just moved to this agent, kept until its turn ends. A content filter may refuse
   * the earlier chat pasted into it, so a refused one goes out once more with that chat in a file instead.
   */
  private readonly takeovers = new Map<string, { intent: SendIntent; turnId?: string; retried?: boolean }>();
  /** Reply characters recorded so far per turn, keyed like pendingDeltas. Tool calls note it as their place. */
  private readonly replyLengths = new Map<string, number>();
  /**
   * Threads started again on an earlier conversation that have not finished a turn yet. Some CLIs only
   * reject a stale conversation id on the first turn, so that turn's message is kept to send again.
   */
  private readonly resuming = new Map<string, { retry?: SendIntent }>();
  /** Threads whose agent started over without its conversation; their next turn carries a recap of it. */
  private readonly lostConversation = new Set<string>();
  /** The send still waiting for the provider's turn id, per thread. */
  private readonly sending = new Map<string, object>();
  /**
   * Sends that were stopped before the provider returned a turn id. Stop has nothing to interrupt yet,
   * so the turn is interrupted as soon as its id arrives instead of being left running.
   */
  private readonly stoppedSends = new Set<object>();
  /** Sub-agents still running, per thread. Claude can end its turn while one works on. */
  private readonly helpers = new Map<string, Set<string>>();
  /** The files as a thread's turn left them, kept while its sub-agents work on after it, to save their edits too. */
  private readonly afterTurns = new Map<string, { turnId: string; start: Promise<TurnStart | undefined> }>();
  /** How many of each thread's ended turns are still having their files saved. */
  private readonly saving = new Map<string, number>();
  private readonly savedListeners = new Set<(threadId: string) => void>();
  /** Idle and failed threads with no agent process behind them. The projection keeps their status. */
  private readonly parked = new Map<string, Parked>();
  /** Threads starting their parked process again, so two sends at once start it once. */
  private readonly waking = new Map<string, Promise<void>>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Failed threads whose process is about to end. Any new work for the thread takes it out. */
  private readonly failedStops = new Map<string, "soon" | "late">();
  /** When each idle agent that still has its process went idle, oldest first to give back. */
  private readonly idleSince = new Map<string, number>();
  private readonly maxWarmAgents: number;
  private readonly leftRunning: LeftRunning;
  /** Times in a row that what a thread's agent left running could not be read. */
  private readonly lookupFailures = new Map<string, number>();
  /** Threads ZLI already started again after a cut-off turn, until one of their turns finishes. */
  private readonly autoContinued = new Set<string>();
  private readonly autoResume: boolean;
  private readonly idleStopMs: number;
  private readonly memoryLow: () => boolean;
  private readonly memorySweep: ReturnType<typeof setInterval> | undefined;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeProvider: () => void;

  constructor(
    private readonly engine: Engine,
    private readonly service: ProviderService,
    private readonly checkpoints?: Pick<TurnCheckpoints, "capture" | "record">,
    private readonly options: {
      resolveAccount?: ThreadAccountResolver;
      /** The saved accounts, to read which one a message picks for a model. */
      accounts?: () => Promise<readonly Account[] | undefined>;
      /** Runs an app call the person sent from its card, with the saved key. */
      runApps?: (tool: string, params: Record<string, unknown> | undefined) => Promise<AppsRunResult>;
      /** The clock app cards expire by; tests set it. */
      now?: () => number;
      /** How long an idle agent keeps its process. 0 keeps it until the chat stops. */
      idleStopMs?: number;
      /** How long a failed agent keeps its process. Tests set it. */
      failedStopMs?: number;
      /** Most idle agents that keep their process. 0 keeps every one until its idle timeout. */
      maxWarmAgents?: number;
      /** Whether the machine is short of memory, so idle agents give back their process sooner. Tests set it. */
      memoryLow?: () => boolean;
      /** How often memory is checked. Tests set it. */
      memorySweepMs?: number;
      /** Where to read what an agent left running. Tests set it. */
      leftRunning?: LeftRunningHost;
      /** Off leaves a turn cut off by a crash or restart for the person to pick up. On unless set. */
      autoResume?: boolean;
      /** Whether chats suggest the person's next message after a turn. On unless set. */
      suggestPrompts?: () => boolean;
      /** Where chat attachments are kept, for images the mock agent shows. */
      attachmentsDir?: string;
    } = {},
  ) {
    this.idleStopMs = options.idleStopMs ?? DEFAULT_IDLE_STOP_MS;
    this.maxWarmAgents = options.maxWarmAgents ?? DEFAULT_MAX_WARM_AGENTS;
    this.leftRunning = new LeftRunning(options.leftRunning);
    this.autoResume = options.autoResume ?? true;
    this.unsubscribe = engine.subscribe((envelope) => this.onEvent(envelope));
    // App cards nobody answered within a day go away, so an old one is never sent by a late click.
    this.draftSweep = setInterval(() => void this.expireAppDrafts().catch(() => undefined), APP_DRAFT_SWEEP_MS);
    this.draftSweep.unref?.();
    this.memoryLow = options.memoryLow ?? systemMemoryLow;
    this.memorySweep =
      this.idleStopMs > 0
        ? setInterval(() => this.parkWhenMemoryLow(), options.memorySweepMs ?? LOW_MEMORY_SWEEP_MS)
        : undefined;
    this.memorySweep?.unref?.();
    this.unsubscribeProvider = service.subscribe((event) => this.onProviderEvent(event));
  }

  stop(): void {
    clearInterval(this.draftSweep);
    if (this.memorySweep) clearInterval(this.memorySweep);
    this.unsubscribe();
    this.unsubscribeProvider();
    for (const pending of this.pendingDeltas.values()) clearTimeout(pending.timer);
    this.pendingDeltas.clear();
    for (const open of this.openReasoning.values()) clearTimeout(open.timer);
    this.openReasoning.clear();
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    this.idleSince.clear();
    this.failedStops.clear();
  }

  async waitForIdle(): Promise<void> {
    this.flushAllDeltas();
    while (this.tasks.size > 0) await Promise.all([...this.tasks]);
    await this.engine.projection();
  }

  /**
   * Provider sessions live in this process only. Threads persisted as live by a
   * previous run have no session behind them, so they are marked stopped
   * instead of appearing idle and failing on the next send.
   */
  async reconcileOrphanedThreads(): Promise<void> {
    await this.expireAppDrafts().catch(() => undefined);
    const projection = await this.engine.projection();
    for (const thread of projection.threads) {
      if (this.service.hasSession(ThreadId.parse(thread.threadId))) continue;
      const waitingOnPerson = hasOpenRequest(projection, thread.threadId);
      if (!LIVE_STATUSES.has(thread.status)) {
        // Older runs could end a chat without closing its requests, which left the chat stuck.
        for (const request of projection.requests ?? []) {
          // ZLI's own cards run without the agent, so they outlive the session.
          if (request.threadId === thread.threadId && !isZliCard(request.requestId))
            await this.dropRequest(thread.threadId, request.requestId);
        }
        continue;
      }
      await this.status(thread.threadId, "stopped", {
        errorMessage: thread.providerSessionId
          ? "The agent stopped when ZLI restarted. Send a message to pick up where it left off."
          : "The agent session ended when ZLI restarted. Start a new chat to continue.",
      });
      // A turn that was running when ZLI went away is picked up again, unless it is old news.
      const changed = thread.updatedAt ? Date.parse(thread.updatedAt) : Number.NaN;
      const recent = Number.isFinite(changed) && this.now() - changed <= RESTART_RESUME_WINDOW_MS;
      // A turn that was asking the person something is left for them: they were in the middle of deciding.
      if (thread.status === "working" && recent && !waitingOnPerson)
        await this.autoContinue(thread.threadId, "restart");
    }
  }

  /**
   * Starts an agent whose turn was cut off again on the same conversation and asks it to carry on, so the
   * person does not have to. It happens once until a turn finishes, so an agent that keeps failing stops and
   * waits for the person instead of starting over and over.
   */
  private async autoContinue(threadId: string, reason: "crash" | "restart"): Promise<void> {
    if (!this.autoResume || this.autoContinued.has(threadId) || this.deleted.has(threadId)) return;
    // Claimed before the first wait, so a crash and a restart noticed together pick the work up only once.
    this.autoContinued.add(threadId);
    const projection = await this.engine.projection();
    const thread = projection.threads.find((entry) => entry.threadId === threadId);
    // The person stopped it, before this process or the last one died: it waits for their next message.
    const leave =
      thread?.status !== "stopped" ||
      !thread.providerSessionId ||
      thread.stopRequested === true ||
      thread.usageLimit !== undefined ||
      // Nobody waits for that answer any more: what it was about is reported without it.
      thread.judging !== undefined ||
      // The buddy's message goes to a new chat; carrying on here too would put two agents on it in one folder.
      projection.buddies?.some((buddy) => buddy.chatThreadId === threadId) ||
      projection.activities?.some(
        (step) =>
          step.threadId === threadId &&
          step.subAgent &&
          step.detail === "Stopped" &&
          step.completedAt === thread.updatedAt,
      ) ||
      hasOpenRequest(projection, threadId);
    if (leave) {
      this.autoContinued.delete(threadId);
      return;
    }
    let receipt: Awaited<ReturnType<Engine["dispatchPromise"]>> | undefined;
    try {
      receipt = await this.engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        // Queued like a message the person sends to a stopped chat: the chat resumes, then it goes out. Steered,
        // so the cut-off work is picked up before follow-ups that were waiting behind it. Refused if a Stop
        // landed since the check above.
        command: {
          type: "thread.queue",
          queueId: randomUUID(),
          threadId: ThreadId.parse(threadId),
          text: CONTINUE_PROMPT,
          steer: true,
          unlessStopped: true,
        },
      });
    } catch {
      // The chat keeps its message saying how to pick up by hand.
    }
    if (receipt?.status !== "accepted") return;
    await this.message(threadId, "system", reason === "crash" ? CRASH_RESUME_NOTE : RESTART_RESUME_NOTE);
  }

  private onEvent(envelope: RuntimeEventEnvelope): void {
    const event = envelope.event as { type: string; threadId?: unknown; status?: unknown };
    if (typeof event.threadId === "string") {
      if (event.type === "thread.status.changed") {
        // The chat shows its sub-agents as ended with it, whatever became of them.
        if (event.status === "stopped") this.helpers.delete(event.threadId);
        if (event.status === "idle") this.armIdleStop(event.threadId);
        else if (event.status === "failed") this.armFailedStop(event.threadId);
        else this.clearIdleStop(event.threadId);
      } else if (WAKING_EVENTS.has(event.type)) this.clearIdleStop(event.threadId);
    }
    switch (envelope.event.type) {
      case "thread.start.requested":
        this.track(this.start(envelope.event));
        return;
      case "thread.send.requested":
        this.track(this.send(envelope.event));
        return;
      case "thread.interrupt.requested":
        this.track(this.interrupt(envelope.event.threadId, envelope.event.turnId));
        return;
      case "thread.stop.requested":
        this.track(this.stopSession(envelope.event.threadId));
        return;
      case "thread.resume.requested":
        this.track(this.resume(envelope.event.threadId, envelope.event.cwd));
        return;
      case "thread.status.changed":
        if (envelope.event.status === "idle") this.track(this.flushQueue(envelope.event.threadId));
        return;
      case "thread.move.changed":
        // A move that was called off held these messages back.
        if (!envelope.event.move) this.track(this.flushQueue(envelope.event.threadId));
        return;
      case "thread.respond.requested":
        this.track(this.respond(envelope.event.threadId, envelope.event.requestId, envelope.event.decision));
        return;
      case "thread.user-input.requested":
        this.track(this.respondUserInput(envelope.event.threadId, envelope.event.requestId, envelope.event.answers));
        return;
      case "session.deleted":
        for (const threadId of envelope.event.threadIds) this.track(this.forget(threadId));
        return;
      default:
        return;
    }
  }

  private async sessionInput(thread: ThreadProjection, cwd: string): Promise<SessionInput> {
    const provider = ProviderKind.parse(thread.provider);
    const account = await this.options.resolveAccount?.(provider, thread.accountId);
    const trustedProjectPath = await trustedProject(this.engine, thread.worktreeId);
    return {
      provider,
      threadId: ThreadId.parse(thread.threadId),
      cwd,
      worktreeId: thread.worktreeId,
      ...(thread.permissionMode ? { permissionMode: thread.permissionMode } : {}),
      ...(thread.unattended ? { unattended: true } : {}),
      ...(thread.judging ? { judging: true } : {}),
      ...(thread.model ? { model: thread.model } : {}),
      ...(account ? { account } : {}),
      ...(trustedProjectPath ? { trustedProjectPath } : {}),
      ...(thread.name ? { title: thread.name } : {}),
    };
  }

  /**
   * The thread's capabilities with the reasoning levels its session takes now, for agents that report them per
   * session (ACP): a turn that switched models can change them. Undefined for every other agent.
   */
  private liveCapabilities(threadId: string): NonNullable<StatusDetail["capabilities"]> | undefined {
    const live = this.service.liveReasoning?.(threadId);
    if (!live) return undefined;
    return {
      ...this.service.getCapabilities(live.provider, threadId),
      ...(live.state.levels.length > 0 ? { reasoningEfforts: [...live.state.levels] } : {}),
    };
  }

  private sessionCapabilities(session: ProviderSession): NonNullable<StatusDetail["capabilities"]> {
    return {
      ...this.service.getCapabilities(session.provider, session.threadId),
      ...(session.reasoningEfforts?.length ? { reasoningEfforts: [...session.reasoningEfforts] } : {}),
    };
  }

  private async start(intent: StartIntent): Promise<void> {
    try {
      await this.endOriginal(intent.thread);
      const input = await this.sessionInput(intent.thread, intent.cwd);
      const { forkOf, carries } = intent.thread;
      const session = forkOf
        ? await this.startFork(input, forkOf)
        : carries
          ? await this.startCarried(input, carries)
          : await this.service.startSession(input);
      if (this.deleted.has(intent.thread.threadId)) {
        await this.forget(intent.thread.threadId);
        return;
      }
      await this.recordProviderSession(intent.thread.threadId, session.providerSessionId);
      // Settled before the agent goes idle, which sends its first message: that message reads the conversation
      // as text only when the agent could not copy its own session.
      if (forkOf || carries) await this.resolveFork(intent.thread.threadId, session.forked ? "native" : "copy");
      await this.status(intent.thread.threadId, "idle", { capabilities: this.sessionCapabilities(session) });
    } catch (error) {
      await this.fail(intent.thread.threadId, error, "Provider session failed to start.");
    }
  }

  /**
   * An agent that takes over a sub-agent's task starts only once that one has stopped. A failed chat closes its
   * sub-agents' rows, but its process, and what the sub-agents do in the same files, can go on.
   */
  private async endOriginal({ startedBy: owner, nativeTaskId }: StartIntent["thread"]): Promise<void> {
    if (!owner || !nativeTaskId) return;
    const threadId = ThreadId.parse(owner);
    await this.parked.get(owner)?.stopped;
    if (!this.service.hasSession(threadId)) return;
    const activityId = nativeTaskId.startsWith(`${owner}:`) ? nativeTaskId.slice(owner.length + 1) : nativeTaskId;
    try {
      await this.service.stopSubAgent({ threadId, activityId });
    } catch (error) {
      const code = errorCode(error);
      if (code === "not_running" || code === "session_missing") return;
      if (code !== "unsupported") throw error;
      const { threads } = await this.engine.projection();
      if (threads.find((thread) => thread.threadId === owner)?.status === "failed") await this.closeSession(owner);
    }
  }

  /**
   * Starts a fork on a copy of the source chat's own session when both run the same agent and that agent can
   * fork one. Any other case, or a fork the agent refuses, starts an empty session that reads the text instead.
   */
  private async startFork(input: SessionInput, sourceId: string): Promise<ProviderSession> {
    const source = (await this.engine.projection()).threads.find((thread) => thread.threadId === sourceId);
    const sourceSession = source?.provider === input.provider ? source.providerSessionId : undefined;
    if (sourceSession) {
      try {
        return await this.service.startSession({ ...input, forkSessionId: sourceSession });
      } catch {
        // Too old to fork, or the session is gone: the conversation goes over as text below.
      }
    }
    return this.service.startSession(input);
  }

  /**
   * Starts the agent of a chat from another machine on a copy of the session that came with it. An agent that
   * refuses the session starts empty and reads the chat as text. Some refuse only on the first turn, so that
   * turn's message is kept to send again, as for a resume.
   */
  private async startCarried(input: SessionInput, carries: string): Promise<ProviderSession> {
    try {
      const session = await this.service.startSession({ ...input, forkSessionId: carries });
      if (session.forked) this.resuming.set(input.threadId, {});
      return session;
    } catch {
      const session = await this.service.startSession(input);
      await this.message(input.threadId, "system", CARRY_LOST_NOTE);
      return session;
    }
  }

  /**
   * How to pick a chat's conversation up again. A copy of a carried session may exist only once the agent has
   * answered in it, so until the first message the copy is made again.
   */
  private async reopening(
    thread: ThreadProjection,
  ): Promise<{ forkSessionId: string } | { resumeSessionId: string } | undefined> {
    const { carries, providerSessionId, threadId } = thread;
    if (carries && thread.forked === "native") {
      const { messages = [] } = await this.engine.projection();
      const answered = messages.some((message) => message.threadId === threadId && message.role === "assistant");
      if (!answered) return { forkSessionId: carries };
    }
    return providerSessionId ? { resumeSessionId: providerSessionId } : undefined;
  }

  private resolveFork(threadId: string, forked: "native" | "copy"): Promise<void> {
    if (this.deleted.has(threadId)) return Promise.resolve();
    return this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: { type: "thread.fork.resolved", threadId: ThreadId.parse(threadId), forked },
      })
      .then(() => undefined);
  }

  /** Starts an ended chat's agent on its earlier conversation, or on a new one when that is gone. */
  private async resume(threadId: string, cwd: string): Promise<void> {
    if (this.deleted.has(threadId)) return;
    await this.unpark(threadId);
    const thread = (await this.engine.projection()).threads.find((entry) => entry.threadId === threadId);
    if (!thread) return;
    let input: SessionInput;
    try {
      await this.closeSession(threadId);
      input = await this.sessionInput(thread, cwd);
    } catch (error) {
      await this.fail(threadId, error, "Provider session failed to start.");
      return;
    }
    const reopening = await this.reopening(thread);
    if (reopening) {
      try {
        const session = await this.service.startSession({ ...input, ...reopening });
        if (this.deleted.has(threadId)) {
          await this.forget(threadId);
          return;
        }
        this.resuming.set(threadId, {});
        await this.recordProviderSession(threadId, session.providerSessionId);
        await this.status(threadId, "idle", { capabilities: this.sessionCapabilities(session) });
        return;
      } catch {
        // The CLI refused the earlier conversation at startup. A fresh one below keeps the chat usable.
      }
    }
    await this.startFresh(threadId, input);
  }

  private armIdleStop(threadId: string): void {
    if (this.parked.has(threadId) || this.deleted.has(threadId)) return;
    this.clearIdleStop(threadId);
    this.idleSince.set(threadId, Date.now());
    if (this.idleStopMs > 0) {
      const timer = setTimeout(() => {
        this.idleTimers.delete(threadId);
        this.idleSince.delete(threadId);
        this.track(this.park(threadId));
      }, this.idleStopMs);
      timer.unref?.();
      this.idleTimers.set(threadId, timer);
    }
    this.enforceWarmLimit();
  }

  /**
   * A failed agent is not counted as warm: nothing it holds is used again. "late" waits as long as an idle
   * agent does, for one that may have left something running.
   */
  private armFailedStop(threadId: string, when: "soon" | "late" = "soon"): void {
    this.clearIdleStop(threadId);
    if (this.idleStopMs <= 0 || this.parked.has(threadId) || this.deleted.has(threadId)) return;
    this.failedStops.set(threadId, when);
    const timer = setTimeout(
      () => {
        this.idleTimers.delete(threadId);
        this.track(this.park(threadId));
      },
      when === "late" ? this.idleStopMs : Math.min(this.idleStopMs, this.options.failedStopMs ?? FAILED_STOP_MS),
    );
    timer.unref?.();
    this.idleTimers.set(threadId, timer);
  }

  /** Tries again after another idle time. Not counted as warm, which would make the other idle agents give way. */
  private parkLater(threadId: string, failed: boolean): void {
    if (failed) {
      this.armFailedStop(threadId, "late");
      return;
    }
    if (this.idleStopMs <= 0) return;
    const timer = setTimeout(() => {
      this.idleTimers.delete(threadId);
      this.track(this.park(threadId));
    }, this.idleStopMs);
    timer.unref?.();
    this.idleTimers.set(threadId, timer);
  }

  private clearIdleStop(threadId: string): void {
    this.failedStops.delete(threadId);
    const timer = this.idleTimers.get(threadId);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(threadId);
    this.idleSince.delete(threadId);
  }

  /**
   * Keeps only the agents that went idle most recently running. With many chats open, the ones nobody used
   * for a while give back their process now instead of after the idle timeout.
   */
  private enforceWarmLimit(): void {
    if (this.maxWarmAgents <= 0 || this.idleSince.size <= this.maxWarmAgents) return;
    const oldest = [...this.idleSince].sort((a, b) => a[1] - b[1]).slice(0, this.idleSince.size - this.maxWarmAgents);
    for (const [threadId] of oldest) {
      this.clearIdleStop(threadId);
      this.track(this.park(threadId));
    }
  }

  /** Short of memory: agents idle past LOW_MEMORY_IDLE_STOP_MS, and all but the one used last, give back their process. */
  private parkWhenMemoryLow(): void {
    if (this.idleSince.size === 0 || !this.memoryLow()) return;
    const now = Date.now();
    const newestFirst = [...this.idleSince].sort((a, b) => b[1] - a[1]);
    newestFirst.forEach(([threadId, since], index) => {
      if (index < LOW_MEMORY_WARM_AGENTS && now - since < LOW_MEMORY_IDLE_STOP_MS) return;
      this.clearIdleStop(threadId);
      this.track(this.park(threadId));
    });
  }

  /**
   * Ends an idle or failed agent's process and keeps the chat as it is. Only a chat that can pick up its
   * conversation again is parked: it has the CLI's conversation id, and nothing waits on the agent or the person.
   */
  private async park(threadId: string): Promise<void> {
    const id = ThreadId.parse(threadId);
    if (this.deleted.has(threadId) || this.parked.has(threadId) || !this.service.hasSession(id)) return;
    // A failed turn never reports that it completed, so it can still be listed as active or resuming.
    const failed = this.failedStops.has(threadId);
    if (this.sending.has(threadId)) return;
    if (!failed && (this.activeTurns.has(threadId) || this.resuming.has(threadId))) return;
    const projection = await this.engine.projection();
    const thread = projection.threads.find((entry) => entry.threadId === threadId);
    if (thread?.status !== (failed ? "failed" : "idle") || !thread.providerSessionId) return;
    if (projection.activities?.some((step) => step.threadId === threadId && step.subAgent && step.status === "running"))
      return;
    if ((projection.requests ?? []).some((request) => request.threadId === threadId)) return;
    // Messages queued behind a failure wait for the chat to resume, which starts a new process.
    if (!failed && (projection.queuedMessages ?? []).some((queued) => queued.threadId === threadId)) return;
    // Ending the agent ends what it started, and the person may be using the dev server it left running.
    const agent = await this.service.agentProcess(id).catch(() => undefined);
    const inUse =
      agent !== undefined && (await this.leftRunning.check(projection, threadId, agent).catch(() => "unknown"));
    // Checked again after the reads: a send or a stop that arrived meanwhile decides.
    if (this.sending.has(threadId) || this.idleTimers.has(threadId) || !this.service.hasSession(id)) return;
    if (failed ? !this.failedStops.has(threadId) : this.activeTurns.has(threadId)) return;
    const failures = inUse === "unknown" ? (this.lookupFailures.get(threadId) ?? 0) + 1 : 0;
    if (inUse === true || (failures > 0 && failures < MAX_LOOKUPS && this.idleStopMs > 0)) {
      if (failures > 0) this.lookupFailures.set(threadId, failures);
      else this.lookupFailures.delete(threadId);
      this.parkLater(threadId, failed);
      return;
    }
    this.lookupFailures.delete(threadId);
    if (failed) {
      const when = this.failedStops.get(threadId);
      if (!when) return;
      // A failure closes these steps in the chat, but a dev server or a sub-agent behind one can still be running.
      const leftRunning = projection.activities?.some(
        (step) => step.threadId === threadId && (step.background || (step.subAgent && step.status === "failed")),
      );
      if (when === "soon" && leftRunning) {
        this.armFailedStop(threadId, "late");
        return;
      }
      this.failedStops.delete(threadId);
      this.resuming.delete(threadId);
      const active = this.activeTurns.get(threadId);
      if (active) this.endTurn(threadId, active);
    }
    const stopped = this.service.stopSession({ threadId: id }).catch(() => undefined);
    this.parked.set(threadId, { stopped });
    await stopped;
  }

  /** Starts a parked agent again on its conversation before its next turn. */
  private wake(threadId: string): Promise<void> {
    const running = this.waking.get(threadId);
    if (running) return running;
    const parked = this.parked.get(threadId);
    if (!parked) return Promise.resolve();
    const waking = (async () => {
      await parked.stopped;
      const projection = await this.engine.projection();
      const thread = projection.threads.find((entry) => entry.threadId === threadId);
      const cwd = projection.worktrees.find((worktree) => worktree.worktreeId === thread?.worktreeId)?.path;
      if (!thread || !cwd) throw new Error("This chat's worktree is gone. Start a new chat.");
      const input = await this.sessionInput(thread, cwd);
      const reopening = await this.reopening(thread);
      if (reopening) {
        try {
          const session = await this.service.startSession({ ...input, ...reopening });
          // Some CLIs only refuse an old conversation on its first turn; this keeps that turn's message to retry.
          this.resuming.set(threadId, {});
          await this.recordProviderSession(threadId, session.providerSessionId);
          return;
        } catch {
          // The CLI refused the earlier conversation at startup. A fresh one below keeps the chat usable.
        }
      }
      const session = await this.service.startSession(input);
      await this.recordProviderSession(threadId, session.providerSessionId);
      this.lostConversation.add(threadId);
      await this.message(threadId, "system", FRESH_START_NOTE);
    })().finally(() => {
      this.parked.delete(threadId);
      this.waking.delete(threadId);
    });
    this.waking.set(threadId, waking);
    return waking;
  }

  /** Forgets that a thread is parked, once its process has finished closing. */
  private async unpark(threadId: string): Promise<void> {
    const parked = this.parked.get(threadId);
    if (!parked) return;
    await this.waking.get(threadId)?.catch(() => undefined);
    await parked.stopped;
    this.parked.delete(threadId);
  }

  /** The earlier conversation is gone: start a new one in the same chat and say so once. */
  private async startFresh(threadId: string, input: SessionInput, retry?: SendIntent): Promise<void> {
    try {
      await this.closeSession(threadId);
      const session = await this.service.startSession(input);
      if (this.deleted.has(threadId)) {
        await this.forget(threadId);
        return;
      }
      await this.recordProviderSession(threadId, session.providerSessionId);
      this.lostConversation.add(threadId);
      await this.message(threadId, "system", FRESH_START_NOTE);
      const capabilities = this.sessionCapabilities(session);
      if (!retry) {
        await this.status(threadId, "idle", { capabilities });
        return;
      }
      // Not idle, so the queue does not send its next message before this one.
      await this.status(threadId, "starting", { capabilities });
      await this.send(retry, { record: false });
    } catch (error) {
      await this.fail(threadId, error, "Provider session failed to start.");
    }
  }

  private async recoverResume(threadId: string, retry?: SendIntent): Promise<void> {
    const projection = await this.engine.projection();
    const thread = projection.threads.find((entry) => entry.threadId === threadId);
    const cwd = projection.worktrees.find((worktree) => worktree.worktreeId === thread?.worktreeId)?.path;
    if (!thread || !cwd || this.deleted.has(threadId)) return;
    try {
      await this.startFresh(threadId, await this.sessionInput(thread, cwd), retry);
    } catch (error) {
      await this.fail(threadId, error, "Provider session failed to start.");
    }
  }

  private async closeSession(threadId: string): Promise<void> {
    const id = ThreadId.parse(threadId);
    if (!this.service.hasSession(id)) return;
    try {
      await this.service.stopSession({ threadId: id });
    } catch {
      // The process is already gone.
    }
  }

  private recordProviderSession(threadId: string, providerSessionId: string | undefined): Promise<void> {
    const id = providerSessionId?.trim();
    if (!id || id.length > MAX_PROVIDER_SESSION_ID || this.deleted.has(threadId)) return Promise.resolve();
    return this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: { type: "thread.provider-session", threadId: ThreadId.parse(threadId), providerSessionId: id },
      })
      .then(() => undefined);
  }

  private recordServedModel(threadId: string, model: string | undefined): Promise<void> {
    if (this.deleted.has(threadId)) return Promise.resolve();
    const servedModel = model?.trim().slice(0, 200) || undefined;
    return this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: {
          type: "thread.served-model",
          threadId: ThreadId.parse(threadId),
          ...(servedModel ? { servedModel } : {}),
        },
      })
      .then(() => undefined);
  }

  private async send(intent: SendIntent, options: { record?: boolean } = {}): Promise<void> {
    if (intent.steer) {
      await this.steer(intent);
      return;
    }
    const { threadId, text } = intent;
    const attachments = intent.attachments ?? [];
    if (options.record !== false)
      await this.message(threadId, "user", text, undefined, attachments, intent.steered === true, intent);
    if (this.parked.has(threadId)) {
      try {
        await this.wake(threadId);
      } catch (error) {
        await this.fail(threadId, error, "Provider session failed to start.");
        return;
      }
    }
    const resuming = this.resuming.get(threadId);
    if (resuming && !resuming.retry) resuming.retry = intent;
    // The next turn's own snapshot starts now, so what a sub-agent changed until here is not told apart.
    this.afterTurns.delete(threadId);
    const sendToken = {};
    this.sending.set(threadId, sendToken);
    try {
      await this.sendTurn(intent, attachments, sendToken);
    } finally {
      this.endSend(threadId, sendToken);
    }
  }

  /**
   * Hands a message to the agent's running turn, which reads it at its next step. If that turn has ended or
   * the agent turns the message down, it queues like any other message and goes out as the next turn.
   */
  private async steer(intent: SendIntent): Promise<void> {
    const { threadId, text } = intent;
    const attachments = intent.attachments ?? [];
    const turnId = this.activeTurns.get(threadId);
    if (turnId && !this.parked.has(threadId) && !this.sending.has(threadId) && !this.resuming.has(threadId)) {
      // What the agent wrote before reading the message stays above it in the chat.
      this.flushThreadDeltas(threadId);
      const note = await this.pickNote(intent);
      const prompt = [promptWithAttachments(text, attachments), note].filter(Boolean).join("\n\n");
      try {
        if (this.activeTurns.get(threadId) !== turnId) throw new Error("The turn ended before the message was ready.");
        await this.service.steerTurn({
          threadId: ThreadId.parse(threadId),
          turnId,
          text: intent.context
            ? `${intent.context}

${prompt}`
            : prompt,
          ...(attachments.length > 0 ? { attachments } : {}),
        });
        this.flushThreadDeltas(threadId);
        await this.message(threadId, "user", text, undefined, attachments, true, intent);
        return;
      } catch {
        // Queued below.
      }
    }
    try {
      await this.engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: {
          type: "thread.queue",
          queueId: randomUUID(),
          threadId: ThreadId.parse(threadId),
          text,
          ...(intent.model ? { model: intent.model } : {}),
          ...(intent.reasoningEffort ? { reasoningEffort: intent.reasoningEffort } : {}),
          ...(intent.fast ? { fast: intent.fast } : {}),
          ...(intent.permissionMode ? { permissionMode: intent.permissionMode } : {}),
          ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
          ...(intent.context ? { context: intent.context } : {}),
          ...(intent.fromThreadId ? { fromThreadId: intent.fromThreadId } : {}),
          ...(intent.toSubAgent ? { toSubAgent: intent.toSubAgent } : {}),
        },
      });
    } catch (error) {
      const reason = error instanceof Error && error.message ? ` ${error.message}` : "";
      await this.message(threadId, "system", `This message did not reach the agent: "${text}".${reason}`);
    }
  }

  /**
   * What a session reads before its first message: the project notes, for a new chat, a chat moved to another
   * agent, or the fresh session after a summary compaction; and when the agent could not reopen its
   * conversation, the end of that conversation as well. Only the notes of the project this thread works in. A
   * session that resumed its conversation already read them.
   */
  private async sessionOpening(threadId: string, text: string): Promise<string[]> {
    const projection = await this.engine.projection();
    const thread = projection.threads.find((entry) => entry.threadId === threadId);
    const projectId = projection.worktrees.find((entry) => entry.worktreeId === thread?.worktreeId)?.projectId;
    const project = projection.projects.find((entry) => entry.projectId === projectId);
    const said = (projection.messages ?? []).filter(
      (message) => message.threadId === threadId && (message.role === "user" || message.role === "agent"),
    );
    const lost = this.lostConversation.delete(threadId);
    const fresh = said.length <= 1 || lost;
    const notes = fresh && project?.notes ? projectNotesContext(project.notes) : undefined;
    const recap = lost
      ? conversationRecap(projection.messages ?? [], recapThreads(projection, thread, threadId), text)
      : undefined;
    return [notes, recap].filter((part): part is string => !!part);
  }

  /** Tells the agent how to start the models the person's message names. */
  private async pickNote({ text, fromThreadId, toSubAgent }: SendIntent): Promise<string | undefined> {
    // A quote or a log the person attached can hold names nobody picked.
    const said = authoredText(text);
    // Words for a sub-agent are only passed on, so a model they name is not this agent's to start.
    if (fromThreadId || toSubAgent || !MENTION.test(said)) return undefined;
    try {
      const [providers, accounts] = await Promise.all([
        this.service.knownProviders().catch(() => undefined),
        this.options.accounts?.().catch(() => undefined),
      ]);
      return pickedModelsNote(pickedModels(said, providers, accounts));
    } catch {
      // The message matters more than the note.
      return undefined;
    }
  }

  private async sendTurn(
    intent: SendIntent,
    attachments: readonly ThreadAttachment[],
    sendToken: object,
  ): Promise<void> {
    const { threadId, text, model, reasoningEffort, fast, permissionMode } = intent;
    // Taken before the provider sees the message, so none of the turn's edits can land first.
    // Finding agents for the note can take seconds, so it comes before the check for Stop.
    const [start, note] = await Promise.all([this.checkpoints?.capture(threadId), this.pickNote(intent)]);
    if (this.stoppedSends.has(sendToken)) {
      // Stop already set the chat to idle, so a resumed conversation must not send this message again either.
      const resuming = this.resuming.get(threadId);
      if (resuming?.retry === intent) delete resuming.retry;
      await this.message(threadId, "system", "You pressed Stop before this message reached the agent.");
      return;
    }
    // The conversation could not be reopened, so this session is new. What was said before goes with the person's
    // next message; in front of "/compact" the agent would read both as an ordinary message.
    if (this.lostConversation.has(threadId) && isCompactCommand(text)) {
      await this.message(threadId, "assistant", "Nothing to compact.");
      await this.status(threadId, "idle");
      return;
    }
    if (intent.context && !this.takeovers.has(threadId)) this.takeovers.set(threadId, { intent });
    try {
      const opening = await this.sessionOpening(threadId, text);
      const result = await this.service.sendTurn({
        threadId: ThreadId.parse(threadId),
        text: [...opening, intent.context, promptWithAttachments(text, attachments), note].filter(Boolean).join("\n\n"),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(fast ? { fast } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      if (start) this.turnStarts.set(turnKey(threadId, result.turnId), start);
      const takeover = this.takeovers.get(threadId);
      if (takeover?.intent === intent) takeover.turnId = result.turnId;
      if (this.turnEnded(threadId, result.turnId)) {
        this.recordCheckpoint(threadId, result.turnId);
      } else if (this.stoppedSends.has(sendToken)) {
        await this.interruptStarted(threadId, result.turnId);
      } else {
        this.activeTurns.set(threadId, result.turnId);
        // The turn applied its model before it started, so the levels shown now are that model's.
        const capabilities = this.liveCapabilities(threadId);
        await this.status(threadId, "working", { turnId: result.turnId, ...(capabilities ? { capabilities } : {}) });
      }
    } catch (error) {
      const retry = this.takeResume(threadId);
      if (retry) {
        await this.recoverResume(threadId, retry);
        return;
      }
      if (await this.retryRefusedTakeover(threadId, error instanceof Error ? error.message : undefined)) return;
      await this.fail(threadId, error, "Provider turn failed.");
    }
  }

  /** Ends a pending resume and returns the message to send again, if the first turn had started. */
  private takeResume(threadId: string): SendIntent | undefined {
    const resuming = this.resuming.get(threadId);
    this.resuming.delete(threadId);
    return resuming?.retry;
  }

  private async interrupt(threadId: string, projectedTurnId?: string): Promise<void> {
    // A parked agent has no process and no turn, so there is nothing to interrupt.
    if (this.parked.has(threadId) && !this.waking.has(threadId)) return;
    // The projection keeps a sanitized turn id, so the provider's own id is preferred when known.
    const active = this.activeTurns.get(threadId);
    const pendingSend = this.sending.get(threadId);
    if (!active && pendingSend) this.stoppedSends.add(pendingSend);
    const turnId = active ?? projectedTurnId;
    try {
      await this.service.interruptTurn({ threadId: ThreadId.parse(threadId), ...(turnId ? { turnId } : {}) });
      this.flushThreadDeltas(threadId);
      if (active) {
        this.closeTurnReasoning(threadId, active);
        this.endTurn(threadId, active);
        this.recordCheckpoint(threadId, active);
      }
      await this.status(threadId, "idle", active ? { turnId: active, cutShort: "stopped" } : {});
      await this.waitForSubAgents(threadId);
    } catch (error) {
      await this.fail(threadId, error, "Provider interruption failed.");
    }
  }

  /** Interrupts a turn whose Stop arrived while the provider was still accepting the message. */
  private async interruptStarted(threadId: string, turnId: string): Promise<void> {
    try {
      await this.service.interruptTurn({ threadId: ThreadId.parse(threadId), turnId });
      this.flushThreadDeltas(threadId);
      this.closeTurnReasoning(threadId, turnId);
      this.endTurn(threadId, turnId);
      this.recordCheckpoint(threadId, turnId);
      await this.status(threadId, "idle", { turnId, cutShort: "stopped" });
      await this.waitForSubAgents(threadId);
    } catch (error) {
      await this.fail(threadId, error, "Provider interruption failed.");
    }
  }

  private async stopSession(threadId: string): Promise<void> {
    this.resuming.delete(threadId);
    this.clearIdleStop(threadId);
    if (this.parked.has(threadId)) {
      await this.unpark(threadId);
      await this.status(threadId, "stopped");
      return;
    }
    try {
      await this.service.stopSession({ threadId: ThreadId.parse(threadId) });
      this.flushThreadDeltas(threadId);
      await this.status(threadId, "stopped");
    } catch (error) {
      await this.fail(threadId, error, "Provider session stop failed.");
    }
  }

  private async forget(threadId: string): Promise<void> {
    this.deleted.add(threadId);
    this.resuming.delete(threadId);
    this.clearIdleStop(threadId);
    await this.unpark(threadId);
    this.activeTurns.delete(threadId);
    this.endedTurns.delete(threadId);
    this.helpers.delete(threadId);
    this.afterTurns.delete(threadId);
    for (const key of this.turnStarts.keys()) if (key.startsWith(`${threadId}\u0000`)) this.turnStarts.delete(key);
    for (const key of this.replyLengths.keys()) if (key.startsWith(`${threadId}\u0000`)) this.replyLengths.delete(key);
    for (const [key, pending] of this.pendingDeltas) {
      if (pending.threadId !== threadId) continue;
      clearTimeout(pending.timer);
      this.pendingDeltas.delete(key);
    }
    for (const [key, open] of this.openReasoning) {
      if (open.threadId !== threadId) continue;
      clearTimeout(open.timer);
      this.openReasoning.delete(key);
    }
    const id = ThreadId.parse(threadId);
    if (!this.service.hasSession(id)) return;
    try {
      await this.service.stopSession({ threadId: id });
    } catch {
      // The process is already gone.
    }
  }

  private onProviderEvent(event: ProviderEvent): void {
    if (event.threadId && this.deleted.has(event.threadId)) return;
    // Output after a failure means the agent is still running, as when Stop did not reach it.
    const failedStop = event.threadId ? this.failedStops.get(event.threadId) : undefined;
    if (event.threadId && failedStop) this.armFailedStop(event.threadId, failedStop);
    if (event.type === "assistant.delta") {
      this.bufferDelta(event.threadId, event.turnId, event.text);
      return;
    }
    if (event.type === "reasoning.delta" || event.type === "reasoning.completed") {
      this.reasoning(event);
      return;
    }
    if (event.type === "turn.started") {
      if (this.turnEnded(event.threadId, event.turnId)) return;
      this.activeTurns.set(event.threadId, event.turnId);
      this.track(this.status(event.threadId, "working", { turnId: event.turnId }));
      if (!this.sending.has(event.threadId)) this.track(this.noteOwnTurn(event.threadId, event.turnId));
      return;
    }
    if (event.type === "activity") {
      // Text streamed before the tool call has to land first so the work log keeps the provider's order.
      this.flushThreadDeltas(event.threadId);
      this.noteHelper(event);
      this.track(this.activity(event));
      return;
    }
    if (event.type === "usage") {
      this.track(this.usage(event));
      return;
    }
    if (event.type === "visual") {
      this.flushThreadDeltas(event.threadId);
      this.track(this.show(event));
      return;
    }
    if (event.type === "session.identified") {
      this.track(this.recordProviderSession(event.threadId, event.providerSessionId));
      return;
    }
    // ChatTitler decides what becomes of it.
    if (event.type === "session.titled") return;
    if (event.type === "model.served") {
      this.track(this.recordServedModel(event.threadId, event.model));
      return;
    }
    if (event.type === "turn.completed") {
      this.resuming.delete(event.threadId);
      // A finished turn means the agent works again, so a later cut-off turn may be picked up once more.
      this.autoContinued.delete(event.threadId);
      this.flushThreadDeltas(event.threadId);
      // Only this turn's thinking closes, so a late completion after steering leaves the next turn's running,
      // and an interrupted turn's own thinking still ends here.
      this.closeTurnReasoning(event.threadId, event.turnId);
      if (this.turnEnded(event.threadId, event.turnId)) return;
      this.endTurn(event.threadId, event.turnId);
      this.recordCheckpoint(event.threadId, event.turnId);
      if (this.refusedTakeover(event.threadId, event.errorMessage, event.turnId)) {
        this.track(this.retryRefusedTakeover(event.threadId, event.errorMessage).then(() => undefined));
        return;
      }
      if (this.takeovers.get(event.threadId)?.turnId === event.turnId) this.takeovers.delete(event.threadId);
      const capabilities = this.liveCapabilities(event.threadId);
      // Codex ends a failed turn like any other and says so only here.
      const failed = event.status === "failed";
      const cutShort = failed ? undefined : turnCutShort(event);
      const idle = this.status(event.threadId, failed ? "failed" : "idle", {
        turnId: event.turnId,
        ...(cutShort ? { cutShort } : {}),
        ...(capabilities ? { capabilities } : {}),
        ...(failed ? { errorMessage: event.errorMessage ?? "The turn failed." } : {}),
      });
      const settled = idle.then(() => this.waitForSubAgents(event.threadId));
      this.track(
        event.status === "completed" && !event.errorMessage
          ? settled.then(() => this.suggestNextStep(event.threadId))
          : settled,
      );
      return;
    }
    if (event.type === "prompt.suggested") {
      if (!this.activeTurns.has(event.threadId)) this.track(this.suggest(event.threadId, event.text));
      return;
    }
    if (event.type === "approval.requested") {
      this.flushThreadDeltas(event.threadId);
      this.track(this.approval(event.threadId, event.requestId, event.payload));
      return;
    }
    if (event.type === "user-input.requested") {
      this.flushThreadDeltas(event.threadId);
      this.track(this.request(event.threadId, "user-input", event.requestId, event.payload));
      this.track(this.status(event.threadId, "waiting"));
      return;
    }
    if (event.threadId) {
      // A session that ends mid-turn may still have changed files.
      const active = this.activeTurns.get(event.threadId);
      if (active) this.recordCheckpoint(event.threadId, active);
      if (this.resuming.has(event.threadId)) {
        this.flushThreadDeltas(event.threadId);
        this.closeThreadReasoning(event.threadId);
        if (active) this.endTurn(event.threadId, active);
        this.track(this.recoverResume(event.threadId, this.takeResume(event.threadId)));
        return;
      }
    }
    if (event.type === "session.closed") {
      // ZLI ended this process itself to save memory; the chat is still idle.
      if (this.parked.has(event.threadId) && !this.waking.has(event.threadId)) return;
      this.flushThreadDeltas(event.threadId);
      this.closeThreadReasoning(event.threadId);
      // The turn died with the process. Left active, it would be the one a Stop after the next send interrupts.
      const active = this.activeTurns.get(event.threadId);
      if (active) this.endTurn(event.threadId, active);
      const threadId = event.threadId;
      const crashed = Boolean(active) && !event.intentional;
      // Only a process that died in the middle of a turn is started again; an idle one waits for the next message.
      this.track(
        this.status(threadId, "stopped", { errorMessage: event.reason, crashed }).then(() =>
          crashed ? this.autoContinue(threadId, "crash") : undefined,
        ),
      );
      return;
    }
    if (event.threadId) {
      this.flushThreadDeltas(event.threadId);
      this.closeThreadReasoning(event.threadId);
      if (event.type === "provider.error" && this.refusedTakeover(event.threadId, event.message)) {
        const active = this.activeTurns.get(event.threadId);
        if (active) this.endTurn(event.threadId, active);
        this.track(this.retryRefusedTakeover(event.threadId, event.message).then(() => undefined));
        return;
      }
      this.takeovers.delete(event.threadId);
      this.track(
        this.status(event.threadId, "failed", {
          errorMessage: event.message,
          ...(event.usageLimit ? { usageLimit: event.usageLimit } : {}),
        }),
      );
    }
  }

  /** A content filter refused the first message after a move, which has not been sent again yet. */
  private refusedTakeover(threadId: string, message: string | undefined, turnId?: string): boolean {
    const takeover = this.takeovers.get(threadId);
    if (!takeover || takeover.retried || !isContentRefusal(message)) return false;
    return turnId === undefined || takeover.turnId === undefined || takeover.turnId === turnId;
  }

  /**
   * Sends a refused first message again, once, with the earlier chat in a file the agent reads instead of
   * pasted into the message, where a filter can take another agent's words for the person's.
   */
  private async retryRefusedTakeover(threadId: string, message: string | undefined): Promise<boolean> {
    const takeover = this.takeovers.get(threadId);
    if (!takeover?.intent.context || takeover.retried || !isContentRefusal(message)) return false;
    const { intent } = takeover;
    let brief = TAKEOVER_RETRY_BRIEF;
    try {
      const [file] = await storeThreadAttachments(this.options.attachmentsDir, threadId, [
        {
          name: "earlier-conversation.md",
          mimeType: "text/plain",
          dataBase64: Buffer.from(intent.context ?? "", "utf8").toString("base64"),
        },
      ]);
      if (file) brief = `${brief} It is saved in ${file.path}; read it before you answer.`;
    } catch {
      // Without a place for the file the agent starts from the person's message alone.
    }
    await this.message(
      threadId,
      "system",
      "The model's content filter refused the earlier conversation sent with this message, so ZLI sent it again with that conversation in a file instead.",
    );
    const retry: SendIntent = { ...intent, context: brief };
    this.takeovers.set(threadId, { intent: retry, retried: true });
    const sendToken = {};
    this.sending.set(threadId, sendToken);
    try {
      await this.sendTurn(retry, intent.attachments ?? [], sendToken);
    } finally {
      this.endSend(threadId, sendToken);
    }
    return true;
  }

  /** Offers a next message in the thread's message box, when someone is there to type one. */
  private async suggest(threadId: string, suggested: string): Promise<void> {
    const text = suggested.trim();
    // A model with nothing to suggest sometimes answers with a lone dash or dots.
    if (!/[\p{L}\p{N}]/u.test(text) || text.length > MAX_SUGGESTION) return;
    if (this.deleted.has(threadId) || this.options.suggestPrompts?.() === false) return;
    const thread = (await this.engine.projection()).threads.find((candidate) => candidate.threadId === threadId);
    if (!thread || thread.unattended) return;
    await this.dispatchSuggestion(threadId, { id: randomUUID(), text });
  }

  /** For agents that make no guess of their own: the first next step their reply lists. */
  private async suggestNextStep(threadId: string): Promise<void> {
    const projection = await this.engine.projection();
    const thread = projection.threads.find((candidate) => candidate.threadId === threadId);
    // Claude's guess arrives a moment later, and swapping one for the other could change what Tab puts in the box.
    if (!thread || thread.provider === "claude-code") return;
    const reply = projection.messages?.findLast((message) => message.threadId === threadId && !message.visual);
    const step = reply?.role === "assistant" ? followUpsIn(reply.text)[0] : undefined;
    if (step) await this.suggest(threadId, step);
  }

  /** Takes back every suggestion on offer, for when the person turns them off. */
  async clearSuggestions(): Promise<void> {
    const { threads } = await this.engine.projection();
    await Promise.all(
      threads
        .filter((thread) => thread.suggestion)
        .map((thread) => this.dispatchSuggestion(thread.threadId, undefined)),
    );
  }

  private async dispatchSuggestion(threadId: string, suggestion: ThreadSuggestion | undefined): Promise<void> {
    await this.engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(randomUUID()),
      command: {
        type: "thread.suggestion",
        threadId: ThreadId.parse(threadId),
        ...(suggestion ? { suggestion } : {}),
      },
    });
  }

  private turnEnded(threadId: string, turnId: string): boolean {
    return this.endedTurns.get(threadId)?.includes(turnId) ?? false;
  }

  private endTurn(threadId: string, turnId: string): void {
    if (this.activeTurns.get(threadId) === turnId) this.activeTurns.delete(threadId);
    this.replyLengths.delete(turnKey(threadId, turnId));
    const ended = this.endedTurns.get(threadId) ?? [];
    ended.push(turnId);
    this.endedTurns.set(threadId, ended.slice(-MAX_ENDED_TURNS));
  }

  /** A turn the agent started by itself had no send to take its files before. */
  private async noteOwnTurn(threadId: string, turnId: string): Promise<void> {
    const key = turnKey(threadId, turnId);
    if (this.turnStarts.has(key)) return;
    const start = await this.checkpoints?.capture(threadId);
    // One that is over already may have changed files first, so what this saw is no start to undo to.
    if (start && this.activeTurns.get(threadId) === turnId) this.turnStarts.set(key, start);
  }

  private recordCheckpoint(threadId: string, turnId: string): void {
    const key = turnKey(threadId, turnId);
    const start = this.turnStarts.get(key);
    if (!start || !this.checkpoints || this.deleted.has(threadId)) return;
    this.turnStarts.delete(key);
    const { checkpoints } = this;
    const saved = this.save(threadId, checkpoints.record(threadId, turnId, start));
    if (this.helpers.has(threadId))
      this.afterTurns.set(threadId, { turnId, start: saved.then(() => checkpoints.capture(threadId)) });
  }

  /**
   * Keeps count of a thread's running sub-agents. When the last one ends after the turn did, what they changed since is
   * saved as well. That starts here, before the chat shows the step as done, so nobody takes the files as saved.
   */
  private noteHelper({ threadId, activity }: ActivityEvent): void {
    if (!activity.subAgent) return;
    const running = this.helpers.get(threadId) ?? new Set<string>();
    if (activity.status === "running") running.add(activity.activityId);
    else running.delete(activity.activityId);
    if (running.size > 0) {
      this.helpers.set(threadId, running);
      return;
    }
    this.helpers.delete(threadId);
    const after = this.afterTurns.get(threadId);
    this.afterTurns.delete(threadId);
    if (!after || this.deleted.has(threadId)) return;
    void this.save(
      threadId,
      after.start.then((start) => (start ? this.checkpoints?.record(threadId, after.turnId, start) : undefined)),
    );
  }

  private save(threadId: string, work: Promise<void>): Promise<void> {
    this.saving.set(threadId, (this.saving.get(threadId) ?? 0) + 1);
    const saved = () => {
      const left = (this.saving.get(threadId) ?? 1) - 1;
      if (left > 0) this.saving.set(threadId, left);
      else this.saving.delete(threadId);
      this.noteSaved(threadId);
    };
    const done = work.finally(saved);
    this.track(done);
    return done;
  }

  /**
   * Whether an idle chat's last turn may still have files to save. The save starts before the chat goes idle,
   * except for a turn that ends before its agent has answered the send with the turn's id: the files are saved
   * once that id is in, so an open send counts too.
   */
  savingChanges(threadId: string): boolean {
    return this.saving.has(threadId) || this.sending.has(threadId);
  }

  /** Calls the listener when a chat has nothing left to save, whether or not its turn changed any file. */
  onChangesSaved(listener: (threadId: string) => void): () => void {
    this.savedListeners.add(listener);
    return () => this.savedListeners.delete(listener);
  }

  private endSend(threadId: string, sendToken: object): void {
    if (this.sending.get(threadId) === sendToken) this.sending.delete(threadId);
    this.stoppedSends.delete(sendToken);
    this.noteSaved(threadId);
  }

  private noteSaved(threadId: string): void {
    if (this.savingChanges(threadId)) return;
    for (const listener of this.savedListeners) listener(threadId);
  }

  /** The decider sends the next queued message only if the thread is still idle with nothing open. */
  private flushQueue(threadId: string): Promise<void> {
    if (this.deleted.has(threadId)) return Promise.resolve();
    return this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: { type: "thread.queue.flush", threadId: ThreadId.parse(threadId) },
      })
      .then(() => undefined);
  }

  private bufferDelta(threadId: string, turnId: string, text: string): void {
    if (text.length === 0) return;
    const key = `${threadId}\u0000${turnId}`;
    const pending = this.pendingDeltas.get(key);
    if (pending) {
      pending.text += text;
      return;
    }
    const timer = setTimeout(() => this.flushDelta(key), DELTA_FLUSH_MS);
    this.pendingDeltas.set(key, { threadId, turnId, text, timer });
  }

  private flushDelta(key: string): void {
    const pending = this.pendingDeltas.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingDeltas.delete(key);
    this.replyLengths.set(key, (this.replyLengths.get(key) ?? 0) + pending.text.length);
    this.track(this.message(pending.threadId, "assistant", pending.text, pending.turnId));
  }

  private flushThreadDeltas(threadId: string): void {
    for (const [key, pending] of this.pendingDeltas) {
      if (pending.threadId === threadId) this.flushDelta(key);
    }
    for (const open of this.openReasoning.values()) {
      if (open.threadId === threadId) this.flushReasoning(open);
    }
  }

  private flushAllDeltas(): void {
    for (const key of [...this.pendingDeltas.keys()]) this.flushDelta(key);
    for (const open of this.openReasoning.values()) this.flushReasoning(open);
  }

  /**
   * Reasoning is recorded as a "reasoning" activity. Its first part is recorded at once, after the
   * reply text before it, so the step keeps its place and start time. Later parts are coalesced like
   * reply text, and each recorded part extends the step's text.
   */
  private reasoning(event: ReasoningEvent): void {
    if (this.turnEnded(event.threadId, event.turnId)) return;
    const key = turnKey(event.threadId, event.reasoningId);
    let open = this.openReasoning.get(key);
    if (!open) {
      this.flushThreadDeltas(event.threadId);
      open = {
        threadId: event.threadId,
        turnId: event.turnId,
        reasoningId: event.reasoningId,
        pending: "",
        sent: 0,
        truncated: false,
      };
      this.openReasoning.set(key, open);
      if (event.type === "reasoning.delta") {
        open.pending = event.text;
        this.recordReasoning(open, "running", true);
        return;
      }
    }
    if (event.type === "reasoning.delta") {
      if (event.text.length === 0) return;
      open.pending += event.text;
      const current = open;
      open.timer ??= setTimeout(() => this.flushReasoning(current), DELTA_FLUSH_MS);
      return;
    }
    // A provider that did not stream the block sends it whole when it ends.
    if (open.sent === 0 && open.pending.length === 0 && event.text) open.pending = event.text;
    this.completeReasoning(key, open);
  }

  private flushReasoning(open: OpenReasoning): void {
    clearTimeout(open.timer);
    open.timer = undefined;
    if (open.pending.length === 0) return;
    this.recordReasoning(open, "running", false);
  }

  private completeReasoning(key: string, open: OpenReasoning): void {
    clearTimeout(open.timer);
    open.timer = undefined;
    this.openReasoning.delete(key);
    this.recordReasoning(open, "completed", true);
  }

  /** A session that ends or fails leaves no reasoning running. */
  private closeThreadReasoning(threadId: string): void {
    for (const [key, open] of this.openReasoning) {
      if (open.threadId === threadId) this.completeReasoning(key, open);
    }
  }

  /** A turn that ends leaves none of its reasoning running, even when the provider never closed the block. */
  private closeTurnReasoning(threadId: string, turnId: string): void {
    for (const [key, open] of this.openReasoning) {
      if (open.threadId === threadId && open.turnId === turnId) this.completeReasoning(key, open);
    }
  }

  private recordReasoning(open: OpenReasoning, status: "running" | "completed", always: boolean): void {
    const room = MAX_REASONING_TEXT - open.sent;
    const text = open.pending.slice(0, Math.max(0, room));
    const cut = open.pending.length > text.length && !open.truncated;
    open.pending = "";
    open.sent += text.length;
    if (cut) open.truncated = true;
    // Past the cap there is nothing new to record until the block ends.
    if (!always && text.length === 0 && !cut) return;
    this.track(
      this.activity({
        type: "activity",
        threadId: ThreadId.parse(open.threadId),
        turnId: open.turnId,
        activity: {
          activityId: `reasoning:${open.reasoningId}`,
          kind: "reasoning",
          title: "Thinking",
          status,
          ...(text ? { text } : {}),
          ...(cut ? { truncated: true } : {}),
        },
      }),
    );
  }

  private fail(threadId: string, error: unknown, fallback: string): Promise<void> {
    return this.status(threadId, "failed", { errorMessage: errorText(error, fallback) });
  }

  private status(threadId: string, status: ThreadStatus, detail: StatusDetail = {}): Promise<void> {
    if (this.deleted.has(threadId)) return Promise.resolve();
    return this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: {
          type: "thread.status",
          threadId: ThreadId.parse(threadId),
          status,
          ...(detail.turnId ? { turnId: safeTurnId(detail.turnId) } : {}),
          ...(detail.turnId?.trim() && detail.turnId.trim().length <= MAX_ACTIVITY_ID
            ? { providerTurnId: detail.turnId.trim() }
            : {}),
          ...(detail.capabilities ? { capabilities: detail.capabilities } : {}),
          ...(detail.errorMessage?.trim() ? { errorMessage: detail.errorMessage.trim().slice(0, 2_000) } : {}),
          ...(detail.crashed ? { crashed: true as const } : {}),
          ...(detail.usageLimit ? { usageLimit: detail.usageLimit } : {}),
          ...(detail.cutShort ? { cutShort: detail.cutShort } : {}),
        },
      })
      .then(() => undefined);
  }

  /**
   * An approval the agent asks for. An unattended thread's (a buddy's chat or job) is answered here when it can be,
   * before it is recorded, so no card or notification shows for it. ZLI's own tools are the buddy's own, its
   * browser, its team and its connected apps, so they never ask, at any permission; with full access nothing asks,
   * and on Read only anything else is refused, since nobody is there. The rest waits for the person, who answers it
   * on a card where they talk to the buddy, as in any chat.
   */
  private async approval(threadId: string, requestId: string, payload: Record<string, unknown>): Promise<void> {
    const threadNow = async () => {
      const projection = await this.engine.projection();
      return { projection, thread: projection.threads.find((candidate) => candidate.threadId === threadId) };
    };
    const { projection, thread } = await threadNow();
    const mode = thread?.permissionMode ?? "full-access";
    // Droid can run another server under one of ZLI's names, from a project's or the person's own config file.
    const server = thread?.provider === "droid" ? undefined : requestServer(payload);
    let decision: { approved: boolean; scope?: "session" } | undefined;
    if (thread?.judging) decision = { approved: false };
    else if (thread?.unattended) {
      // The person's apps: ZLI's relay judges every call itself and asks the person about anything that changes
      // something, for every agent and even from a shell, so the agent's own prompt only lets the call reach it, once.
      if (server === CONNECTED_APPS_SERVER) decision = { approved: true };
      else if (OWN_TOOL_SERVERS.has(server ?? "")) decision = { approved: true, scope: "session" };
      // Once, not for the session: the agent would keep that after the person lowers what the buddy may do.
      else if (mode === "full-access") decision = { approved: true };
      else if (mode === "read-only") decision = { approved: false };
      // The person gave the buddy full access in the middle of this turn.
      else if (buddyAccess(projection, threadId) === "full-access") decision = { approved: true };
    }
    if (!decision) {
      await this.request(threadId, "approval", requestId, payload);
      await this.status(threadId, "waiting");
      return;
    }
    try {
      await this.service.respondToRequest({ threadId: ThreadId.parse(threadId), requestId, decision });
    } catch (error) {
      // The turn may have been stopped meanwhile, which leaves nothing to answer.
      const status = (await threadNow()).thread?.status;
      if (status === "working" || status === "waiting") await this.fail(threadId, error, "Approval response failed.");
    }
  }

  /**
   * The relay holds a call that changes something in the person's apps: it becomes a card in the chat that made
   * it (the worktree's working chat, newest first), and the agent is told at once that it waits on the person.
   * The card stays until they send or discard it, after the agent's turn too; ZLI then runs the call itself. A new
   * card replaces an older one still open from the same chat, so an agent that revises a draft leaves one card. A
   * buddy's chat serves its own conversation and its groups, so there only a card from the same one is replaced.
   */
  async askAppAction(call: AppsCall): Promise<AppsVerdict> {
    const projection = await this.engine.projection();
    const thread = projection.threads
      .filter(
        (candidate) =>
          candidate.worktreeId === call.worktreeId && !candidate.judging && !this.deleted.has(candidate.threadId),
      )
      .filter((candidate) => ["working", "starting", "waiting"].includes(candidate.status))
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))[0];
    if (!thread) return { allowed: false, reason: APP_ACTION_NO_CHAT };
    const buddy = (projection.buddies ?? []).find(
      (entry) =>
        entry.chatThreadId === thread.threadId ||
        entry.home?.worktreeId === call.worktreeId ||
        (projection.tasks ?? []).some((task) => task.buddyId === entry.buddyId && task.worktreeId === call.worktreeId),
    );
    // A buddy's job has a chat of its own, which holds one conversation.
    const talker = buddy?.chatThreadId === thread.threadId ? buddy : undefined;
    const group = talker && messageGroups(projection)(buddyTurns(projection, talker).at(-1)?.message);
    for (const open of projection.requests ?? [])
      if (
        open.threadId === thread.threadId &&
        isAppDraft(open.requestId) &&
        (!talker || requestGroup(projection, talker, open) === group)
      )
        await this.dropRequest(thread.threadId, open.requestId);
    const what = describeAppsCall(call.tool, call.params);
    const email = appsCallEmail(call.tool, call.params);
    const requestId = `${APP_DRAFT_PREFIX}${randomUUID()}`;
    await this.request(thread.threadId, "approval", requestId, {
      kind: "app-action",
      title: `${buddy?.name ?? "Your agent"} wants to act in ${what.apps}`,
      apps: what.apps,
      actions: what.actions,
      ...(what.details && what.details !== "{}" ? { details: what.details } : {}),
      ...(buddy ? { buddyId: buddy.buddyId } : {}),
      ...(email ? { email } : {}),
      expiresAt: new Date(this.now() + APP_DRAFT_TTL_MS).toISOString(),
      // What ZLI runs when the person sends it; the card can change only the email's lines.
      call: { tool: call.tool, ...(call.params ? { params: call.params } : {}) },
    });
    return { held: true, reason: email ? APP_ACTION_HELD_EMAIL : APP_ACTION_HELD };
  }

  /** The person sent or discarded an app card: ZLI runs it (with their changes) and says how it went in the chat. */
  private async answerAppDraft(threadId: string, requestId: string, decision: unknown): Promise<void> {
    // A double click or a second window answers twice before the card closes: it runs once.
    if (this.appAnswers.has(requestId)) return;
    this.appAnswers.add(requestId);
    try {
      await this.runAppDraft(threadId, requestId, decision);
    } finally {
      this.appAnswers.delete(requestId);
    }
  }

  private readonly appAnswers = new Set<string>();

  private async runAppDraft(threadId: string, requestId: string, decision: unknown): Promise<void> {
    const projection = await this.engine.projection();
    const open = (projection.requests ?? []).find((request) => request.requestId === requestId);
    const payload = (open?.payload ?? {}) as {
      kind?: unknown;
      apps?: unknown;
      expiresAt?: unknown;
      call?: { tool?: unknown; params?: unknown };
    };
    if (!open || payload.kind !== "app-action") return;
    if (!(await this.dropRequest(threadId, requestId))) return;
    if (this.draftExpired(payload.expiresAt)) {
      await this.appOutcome(projection, open, APP_DRAFT_EXPIRED);
      return;
    }
    const apps = typeof payload.apps === "string" ? payload.apps : "your apps";
    const tool = typeof payload.call?.tool === "string" ? payload.call.tool : "";
    const stored = payload.call?.params;
    const params =
      typeof stored === "object" && stored !== null && !Array.isArray(stored)
        ? (stored as Record<string, unknown>)
        : undefined;
    if (!approvalAllowed(decision) || !tool) {
      await this.appOutcome(projection, open, "Discarded. Nothing was sent.");
      return;
    }
    const edits = (decision as { edits?: unknown }).edits;
    const final = edits === undefined ? params : withEmailEdits(tool, params, edits);
    if (!final) {
      await this.appOutcome(projection, open, "Not sent: the email needs one valid address in To.");
      return;
    }
    const result = this.options.runApps
      ? await this.options.runApps(tool, final).catch(() => ({ ok: false, text: "ZLI could not run it." }))
      : { ok: false, text: "Connected apps are not running in ZLI." };
    const email = appsCallEmail(tool, final);
    const done = email ? `Sent to **${email.to}**${email.subject ? `: “${email.subject}”` : ""}.` : `Done in ${apps}.`;
    await this.appOutcome(
      projection,
      open,
      result.ok ? done : `That didn't go through in ${apps}: ${result.text.slice(0, 300) || "no reason given"}.`,
    );
  }

  private readonly draftSweep: ReturnType<typeof setInterval>;

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** A card's expiry has passed. A card without one (made before cards expired) never expires. */
  private draftExpired(expiresAt: unknown): boolean {
    const at = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
    return Number.isFinite(at) && at <= this.now();
  }

  /** Removes app cards past their expiry and says so in the buddy's chat. */
  async expireAppDrafts(): Promise<void> {
    const projection = await this.engine.projection();
    for (const request of projection.requests ?? []) {
      if (!isAppDraft(request.requestId) || this.appAnswers.has(request.requestId)) continue;
      const payload = request.payload as { kind?: unknown; expiresAt?: unknown };
      if (payload.kind !== "app-action" || !this.draftExpired(payload.expiresAt)) continue;
      await this.dropRequest(request.threadId, request.requestId);
      await this.appOutcome(projection, request, APP_DRAFT_EXPIRED);
    }
  }

  /**
   * The outcome of an app card, as a line from the buddy in the chat or group the card came from. `before` still has
   * the card. While the buddy is still answering there, it is a line along the way, so its answer is still awaited.
   */
  private async appOutcome(before: RuntimeProjection, card: ThreadRequestProjection, text: string): Promise<void> {
    const buddy = before.buddies?.find((entry) => entry.buddyId === card.payload.buddyId);
    if (!buddy) return;
    const { buddyId } = buddy;
    const team = requestMessage(before, buddy, card)?.team;
    const answering = waitingMessages(await this.engine.projection(), buddy, { now: this.now() }).some(
      (message) => message.team === team,
    );
    await this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: {
          type: "buddy.chat.reply",
          buddyId,
          messageId: randomUUID(),
          text,
          ...(team ? { team } : {}),
          ...(answering ? { progress: true } : {}),
        },
      } as Parameters<Engine["dispatchPromise"]>[0])
      .catch(() => undefined);
  }

  private async respond(threadId: string, requestId: string, decision: unknown): Promise<void> {
    if (isAppDraft(requestId)) {
      await this.answerAppDraft(threadId, requestId, decision);
      return;
    }
    try {
      await this.service.respondToRequest({ threadId: ThreadId.parse(threadId), requestId, decision });
      await this.resolveRequest(threadId, requestId);
    } catch (error) {
      await this.answerFailed(threadId, requestId, error, "Approval response failed.");
    }
  }

  holdAnswers(requestId: string, answers: Record<string, string>): void {
    this.heldAnswers.set(requestId, answers);
  }

  private async respondUserInput(threadId: string, requestId: string, logged: Record<string, string>): Promise<void> {
    const answers = this.heldAnswers.get(requestId) ?? logged;
    this.heldAnswers.delete(requestId);
    if (isAskCard(requestId)) {
      await this.answerAskCard(threadId, requestId, answers);
      return;
    }
    try {
      await this.service.respondToUserInput({ threadId: ThreadId.parse(threadId), requestId, answers });
      await this.resolveRequest(threadId, requestId);
    } catch (error) {
      await this.answerFailed(threadId, requestId, error, "User input response failed.");
    }
  }

  /**
   * The person answered a question an agent asked with ask_person. The agent ended its turn after asking, so the
   * answer goes to it as its next message, queued like one the person typed: it waits if the agent is busy and
   * resumes a stopped chat.
   */
  private async answerAskCard(threadId: string, requestId: string, answers: Record<string, string>): Promise<void> {
    const projection = await this.engine.projection();
    const open = (projection.requests ?? []).find((request) => request.requestId === requestId);
    if (!open) return;
    // Two devices can answer one card. The first closes it, and only that answer reaches the agent.
    if (!(await this.dropRequest(threadId, requestId))) return;
    const text = askAnswerText(open.payload, answers);
    if (!text) return;
    const buddy = projection.buddies?.find((entry) => entry.chatThreadId === threadId);
    const asked = buddy && requestMessage(projection, buddy, open);
    const queueId = asked ? buddyAnswerQueueId(asked.messageId, requestId) : requestId;
    // The person answers a buddy, so its chat goes on with the buddy's own access, whatever the last turn had.
    const thread = projection.threads.find((entry) => entry.threadId === threadId);
    const permissionMode = thread?.capabilities.permissionSwitch === "in-session" ? buddy?.permissionMode : undefined;
    try {
      await this.engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(stableId(`ask-answer:${requestId}`)),
        command: {
          type: "thread.queue",
          queueId,
          threadId: ThreadId.parse(threadId),
          text,
          ...(permissionMode ? { permissionMode } : {}),
        },
      });
    } catch (error) {
      await this.fail(threadId, error, "The answer could not be sent to the agent.");
    }
  }

  /**
   * An answer can race a Stop or a session end, which close the request. The agent has nothing left to
   * answer then, so its refusal is not a failure of the chat. Neither is that of a sub-agent that is gone. One that
   * still waits keeps its card, so the person can answer again.
   */
  private async answerFailed(threadId: string, requestId: string, error: unknown, fallback: string): Promise<void> {
    const open = ((await this.engine.projection()).requests ?? []).find((request) => request.requestId === requestId);
    if (!open) return;
    const asker = requestSubAgent(open);
    if (!asker) {
      await this.fail(threadId, error, fallback);
      return;
    }
    const code = errorCode(error);
    const gone = code === "request_gone" || code === "session_missing";
    if (gone || !this.service.hasSession(ThreadId.parse(threadId))) {
      await this.resolveRequest(threadId, requestId);
      return;
    }
    const reason = error instanceof Error && error.message.trim() ? ` ${error.message.trim()}` : "";
    await this.message(threadId, "system", `Your answer did not reach ${asker.name}.${reason} Try again.`);
  }

  /** The main agent's turn is over, but a sub-agent it left working asked something the person has not answered. */
  private async waitForSubAgents(threadId: string): Promise<void> {
    if (this.activeTurns.has(threadId)) return;
    const { requests } = await this.engine.projection();
    if (requests?.some((request) => request.threadId === threadId && requestSubAgent(request)))
      await this.status(threadId, "waiting");
  }

  /** Nobody waits for the answer once the sub-agent that asked has ended. */
  private async closeSubAgentRequests(threadId: string, activityId: string): Promise<void> {
    const { requests } = await this.engine.projection();
    for (const request of requests ?? [])
      if (request.threadId === threadId && requestSubAgent(request)?.activityId === activityId)
        await this.resolveRequest(threadId, request.requestId);
  }

  private request(
    threadId: string,
    kind: "approval" | "user-input",
    requestId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (this.deleted.has(threadId)) return Promise.resolve();
    return this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: {
          type: "thread.request",
          request: { requestId, threadId: ThreadId.parse(threadId), kind, payload },
        },
      })
      .then(() => undefined);
  }

  private dropRequest(threadId: string, requestId: string): Promise<boolean> {
    return this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: { type: "thread.request.resolved", threadId: ThreadId.parse(threadId), requestId },
      })
      .then((receipt) => receipt.status !== "rejected");
  }

  /**
   * Answering a request resumes the same turn, so the thread goes back to working, not idle. A sub-agent can also
   * ask after its main agent's turn, and then there is no turn to go back to.
   */
  private async resolveRequest(threadId: string, requestId: string): Promise<void> {
    const open = ((await this.engine.projection()).requests ?? []).find((request) => request.requestId === requestId);
    const running = this.activeTurns.has(threadId) || !open || !requestSubAgent(open);
    return this.dropRequest(threadId, requestId).then(async (resolved) => {
      // Already closed because the turn ended first, so the thread's status is already right.
      if (!resolved) return;
      const projection = await this.engine.projection();
      const stillWaiting = (projection.requests ?? []).some(
        (request) => request.threadId === threadId && !isZliCard(request.requestId),
      );
      await this.status(threadId, stillWaiting ? "waiting" : running ? "working" : "idle");
    });
  }

  private activity(event: ActivityEvent): Promise<void> {
    const { activity } = event;
    const title = activity.title.trim().slice(0, MAX_ACTIVITY_TITLE) || "Tool call";
    const detail = activity.detail?.replace(/\s+$/u, "");
    const files = (activity.files ?? []).filter((file) => file.length > 0 && file.length <= 4_000).slice(0, 100);
    const turnId = event.turnId?.trim();
    const lines = activity.lines;
    const textOffset = event.turnId ? this.replyLengths.get(turnKey(event.threadId, event.turnId)) : undefined;
    if (this.deleted.has(event.threadId)) return Promise.resolve();
    return this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: {
          type: "thread.activity",
          activity: {
            activityId: scopedActivityId(event.threadId, activity.activityId),
            ...(activity.subAgent ? { subAgent: activity.subAgent } : {}),
            threadId: ThreadId.parse(event.threadId),
            ...(turnId ? { turnId } : {}),
            kind: activity.kind,
            title,
            ...(detail ? { detail: detail.slice(-MAX_ACTIVITY_DETAIL) } : {}),
            status: activity.status,
            ...(files.length > 0 ? { files } : {}),
            ...(lines ? { lines } : {}),
            ...(activity.command?.trim() ? { command: activity.command.trim().slice(0, 2_000) } : {}),
            ...(activity.background ? { background: true as const } : {}),
            ...(turnId ? { textOffset: textOffset ?? 0 } : {}),
            ...(activity.connector ? { connector: activity.connector } : {}),
            ...(activity.todos ? { todos: activity.todos } : {}),
            ...(activity.input && activity.input.length > 0 ? { input: activity.input.slice(0, 30) } : {}),
            ...(activity.urls && activity.urls.length > 0 ? { urls: activity.urls.slice(0, 20) } : {}),
            ...(activity.text ? { text: activity.text.slice(0, MAX_REASONING_TEXT) } : {}),
            ...(activity.truncated ? { truncated: true } : {}),
          },
        },
      })
      .then(async () => {
        if (!activity.subAgent || activity.status === "running") return;
        await this.closeSubAgentRequests(event.threadId, scopedActivityId(event.threadId, activity.activityId));
        const state = await this.engine.projection();
        if (
          state.threads.some((thread) => thread.threadId === event.threadId && thread.status === "idle") &&
          !state.activities?.some(
            (step) => step.threadId === event.threadId && step.subAgent && step.status === "running",
          )
        )
          this.armIdleStop(event.threadId);
      });
  }

  private usage(event: UsageEvent): Promise<void> {
    if (this.deleted.has(event.threadId)) return Promise.resolve();
    const turnId = event.turnId.trim();
    if (!turnId) return Promise.resolve();
    return this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: {
          type: "thread.usage",
          threadId: ThreadId.parse(event.threadId),
          turnId: turnId.length <= MAX_ACTIVITY_ID ? turnId : createHash("sha256").update(turnId).digest("hex"),
          usage: event.usage,
        },
      })
      .then(() => undefined);
  }

  /** Stores the image first, as the RPC layer does for a show_image call, so the event log holds only its path. */
  private async show(event: Extract<ProviderEvent, { type: "visual" }>): Promise<void> {
    const [image] = event.image
      ? await storeThreadAttachments(this.options.attachmentsDir, event.threadId, [event.image])
      : [];
    await this.engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(randomUUID()),
      command: {
        type: "thread.show",
        threadId: event.threadId,
        messageId: randomUUID(),
        visual: event.visual,
        ...(image ? { image } : {}),
      },
    });
  }

  private message(
    threadId: string,
    role: "user" | "assistant" | "system",
    text: string,
    turnId?: string,
    attachments: readonly ThreadAttachment[] = [],
    steered = false,
    /** Who sent it: with a thread, another agent did, so the chat shows it as that agent's, not the person's. */
    { fromThreadId, queueId, toSubAgent }: Pick<SendIntent, "fromThreadId" | "queueId" | "toSubAgent"> = {},
  ): Promise<void> {
    if (this.deleted.has(threadId)) return Promise.resolve();
    const fromAgent = role === "user" && fromThreadId !== undefined;
    return this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: {
          type: "thread.message",
          message: {
            messageId: randomUUID(),
            threadId: ThreadId.parse(threadId),
            role: fromAgent ? "agent" : role,
            ...(fromAgent ? { sourceThreadId: fromThreadId, prompted: true as const } : {}),
            text,
            ...(turnId ? { turnId } : {}),
            ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
            ...(steered ? { steered: true as const } : {}),
            ...(queueId ? { queueId } : {}),
            ...(toSubAgent ? { toSubAgent } : {}),
          },
        },
      })
      .then(() => undefined);
  }

  private track(task: Promise<void>): void {
    this.tasks.add(task);
    void task.then(
      () => this.tasks.delete(task),
      () => this.tasks.delete(task),
    );
  }
}

function turnKey(threadId: string, turnId: string): string {
  return `${threadId}\u0000${turnId}`;
}

function errorText(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  const cause = error.cause instanceof Error ? error.cause.message : undefined;
  const message = error.message.trim() || fallback;
  return cause && !message.includes(cause) ? `${message} ${cause}` : message;
}

/** Text paths are the baseline every CLI understands; adapters with native image input also get the images. */
export function promptWithAttachments(text: string, attachments: readonly ThreadAttachment[]): string {
  if (attachments.length === 0) return text;
  const list = (entries: readonly ThreadAttachment[]) => entries.map((entry) => `- ${entry.path}`).join("\n");
  const images = attachments.filter((attachment) => attachment.mimeType !== "text/plain");
  const texts = attachments.filter((attachment) => attachment.mimeType === "text/plain");
  const sections = [text];
  if (images.length > 0) sections.push(`Attached images (read them from disk):\n${list(images)}`);
  if (texts.length > 0) sections.push(`Attached text the person pasted (read it from disk):\n${list(texts)}`);
  return sections.join("\n\n");
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

/** Provider call ids are only unique inside one session, and projected activities are keyed globally. */
function scopedActivityId(threadId: string, activityId: string): string {
  const scoped = `${threadId}:${activityId}`;
  if (scoped.length <= MAX_ACTIVITY_ID && !/[\r\n]/u.test(activityId)) return scoped;
  return `${threadId}:${createHash("sha256").update(activityId).digest("hex").slice(0, 40)}`;
}

function safeTurnId(value: string): TurnId {
  return TurnId.safeParse(value).success ? TurnId.parse(value) : TurnId.parse(randomUUID());
}

/** The tool servers ZLI itself gives every agent: the browser, ZLI's own tools, the phone, connected apps. */
/** How often ZLI looks for app cards the person never answered. */
const APP_DRAFT_SWEEP_MS = 10 * 60_000;
const APP_DRAFT_EXPIRED =
  "That draft waited a day without an answer, so it expired and nothing was sent. Ask me again if you still want it.";
const APP_ACTION_HELD =
  "Not done yet: ZLI showed this to the person as a card in the chat, and it runs when they press Send there (ZLI " +
  "runs it, so don't call it again or wait for it). End your turn now with one short line saying it is ready for " +
  "them to check. If they ask for changes, make the call again with the changes; the new card replaces this one.";
const APP_ACTION_HELD_EMAIL =
  "Not sent yet: ZLI showed this email to the person as a draft card in the chat, where they can edit it and press " +
  "Send (ZLI sends it, so don't call it again or wait for it). End your turn now with one short line saying the " +
  "draft is ready for them. If they ask for changes, make the call again with the changes; the new draft replaces this one.";
const APP_ACTION_NO_CHAT =
  "This was not done: it changes something in the person's apps, and there is no open chat to ask them in. Don't retry.";

const OWN_TOOL_SERVERS = new Set<string>([
  BROWSER_MCP_SERVER,
  AGENT_MCP_SERVER,
  MOBILE_MCP_SERVER,
  CONNECTED_APPS_SERVER,
]);

/**
 * The tool server an approval is about: Codex names it, Claude and ACP agents name the tool as
 * mcp__<server>__<tool>. One answer covers every call in a request, so a request for tools of different servers, or
 * for a shell command beside a tool, is about none of them.
 */
export function requestServer(payload: Record<string, unknown>): string | undefined {
  if (Array.isArray(payload.toolUses) && payload.toolUses.length > 1) {
    const servers = new Set(payload.toolUses.map((call) => requestServer({ toolName: call?.toolName })));
    return servers.size === 1 ? [...servers][0] : undefined;
  }
  if (typeof payload.serverName === "string") return payload.serverName;
  const tool = [payload.toolName, payload.tool_name, (payload.toolCall as { title?: unknown } | undefined)?.title].find(
    (value): value is string => typeof value === "string",
  );
  return tool ? /^mcp__(.+?)__/u.exec(tool)?.[1] : undefined;
}

/** An approval or question the agent is waiting on the person for. ZLI's own app cards do not count. */
/** The answer to an ask_person card as a message: each question, then what the person picked or wrote. */
export function askAnswerText(payload: Record<string, unknown>, answers: Record<string, string>): string | undefined {
  const questions = Array.isArray(payload.questions) ? payload.questions : [];
  const lines: string[] = [];
  for (const entry of questions) {
    if (!entry || typeof entry !== "object") continue;
    const { id, question } = entry as { id?: unknown; question?: unknown };
    if (typeof id !== "string") continue;
    const answer = answers[id]?.trim();
    if (!answer) continue;
    lines.push(typeof question === "string" && question.trim() ? `${question.trim()}\n${answer}` : answer);
  }
  return lines.length > 0 ? lines.join("\n\n") : undefined;
}

function hasOpenRequest(
  projection: { requests?: ReadonlyArray<{ threadId: string; requestId: string }> | undefined },
  threadId: string,
): boolean {
  return (projection.requests ?? []).some((request) => request.threadId === threadId && !isZliCard(request.requestId));
}

/** An agent that brought its session along lost the whole chat with it, not only what was said to it here. */
function recapThreads(
  projection: RuntimeProjection,
  thread: ThreadProjection | undefined,
  threadId: string,
): ReadonlySet<string> {
  return new Set(thread?.carries ? chatThreads(projection, threadId).map((entry) => entry.threadId) : [threadId]);
}
