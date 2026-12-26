import {
  BUDDY_CHAT,
  ClientWireMessage,
  isBuddyEvent,
  isHuddleEvent,
  type PeerGrant,
  type RpcRequest,
  type RuntimeEventEnvelope,
  type RuntimeProjection,
  remoteCommandVerdict,
  worksForBuddy,
} from "@zli-v2/contracts";

import { worktreeRoot } from "./policy.js";

/**
 * Commands allowed under a project-scoped `read` grant (view-only on authorized projects).
 * Never mutates files, never launches or messages agents, never opens terminals, never accesses other projects.
 */
export const PEER_PROJECT_READ_COMMANDS = new Set<string>([
  "runtime.subscribe",
  "runtime.getProjection",
  "providers.discover",
  "project.config",
  "project.branch",
  "thread.steps",
  "files.list",
  "files.read",
  "files.readData",
  "files.diff",
  "files.search",
  "review.refresh",
  "review.diff",
  "review.git.branches",
  "review.pr.status",
  "review.pr.comments",
  "review.pr.checkLog",
]);

/**
 * Additional commands allowed under a project-scoped `collaborate` grant.
 * Explicitly excludes all `terminal.*` commands, `files.readImage` (arbitrary absolute paths),
 * `project.register` / `project.archive` / `project.agents`, `buddies.*`, `diagnostics.*`, and `legacy.*`.
 */
export const PEER_PROJECT_COLLABORATE_COMMANDS = new Set<string>([
  ...PEER_PROJECT_READ_COMMANDS,
  "worktree.create",
  "worktree.import",
  "worktree.cancel",
  "worktree.retry",
  "worktree.remove",
  "worktree.archive",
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
  "session.delete",
  "files.write",
  "review.commit",
  "review.merge",
  "review.abortMerge",
  "review.archive",
  "review.pr.push",
  "review.pr.create",
  "checkpoint.diff",
  "checkpoint.fork",
  "checkpoint.restore",
]);

const BUDDY_WORKTREE = "One of the host's buddies works in this worktree, so only the host can change or remove it.";

export type PeerMessageDecision =
  | { kind: "forward"; message: ClientWireMessage }
  | { kind: "reject"; commandId: string; reason: string }
  | { kind: "invalid"; reason: string };

/**
 * Filters a full host RuntimeProjection down to ONLY what `grant` permits the peer to see.
 * Under `mode: "projects"`, unauthorized projects, worktrees, threads, messages, reviews, terminals,
 * dev servers, browser tabs, buddies, huddles, and diagnostics are completely stripped.
 */
export function filterProjectionForGrant(projection: RuntimeProjection, grant: PeerGrant): RuntimeProjection {
  if (grant.mode === "full") {
    return {
      ...projection,
      browserTabs: [],
      diagnostics: undefined,
      legacyImport: undefined,
      huddles: [],
      huddlePosts: [],
      buddies: [],
      tasks: [],
      routines: [],
      buddySettings: undefined,
      buddyMessages: [],
      goals: [],
      buddyGroups: [],
    };
  }

  const allowedProjects = new Set(grant.projectIds);
  const projects = projection.projects.filter((project) => allowedProjects.has(project.projectId));
  const worktrees = projection.worktrees.filter((worktree) => allowedProjects.has(worktree.projectId));
  const allowedWorktrees = new Set(worktrees.map((worktree) => worktree.worktreeId));
  const threads = projection.threads.filter((thread) => allowedWorktrees.has(thread.worktreeId));
  const allowedThreads = new Set(threads.map((thread) => thread.threadId));

  return {
    environment: {
      ...projection.environment,
      capabilities: {
        ...projection.environment.capabilities,
        terminals: false,
        browser: false,
      },
    },
    projects,
    ...(projection.projectContexts
      ? { projectContexts: projection.projectContexts.filter((ctx) => allowedProjects.has(ctx.projectId)) }
      : {}),
    worktrees,
    threads,
    ...(projection.providers ? { providers: projection.providers } : {}),
    ...(projection.messages ? { messages: projection.messages.filter((msg) => allowedThreads.has(msg.threadId)) } : {}),
    ...(projection.requests ? { requests: projection.requests.filter((req) => allowedThreads.has(req.threadId)) } : {}),
    ...(projection.queuedMessages
      ? { queuedMessages: projection.queuedMessages.filter((msg) => allowedThreads.has(msg.threadId)) }
      : {}),
    ...(projection.usage ? { usage: projection.usage.filter((rec) => allowedThreads.has(rec.threadId)) } : {}),
    ...(projection.checkpoints
      ? { checkpoints: projection.checkpoints.filter((cp) => allowedThreads.has(cp.threadId)) }
      : {}),
    ...(projection.activities
      ? { activities: projection.activities.filter((act) => allowedThreads.has(act.threadId)) }
      : {}),
    ...(projection.parkedThreads
      ? { parkedThreads: projection.parkedThreads.filter((threadId) => allowedThreads.has(threadId)) }
      : {}),
    ...(projection.turns ? { turns: projection.turns.filter((turn) => allowedThreads.has(turn.threadId)) } : {}),
    // Project grants never expose terminals or arbitrary host processes.
    terminals: [],
    browserTabs: [],
    devServers: [],
    ...(projection.reviews
      ? { reviews: projection.reviews.filter((rev) => allowedWorktrees.has(rev.worktreeId)) }
      : {}),
    ...(projection.worktreeSetups
      ? { worktreeSetups: projection.worktreeSetups.filter((setup) => allowedWorktrees.has(setup.worktreeId)) }
      : {}),
    ...(projection.setupTrust
      ? { setupTrust: projection.setupTrust.filter((trust) => allowedProjects.has(trust.projectId)) }
      : {}),
    attention: [],
    lastSequence: projection.lastSequence,
  };
}

/**
 * Filters a single runtime server message before sealing and sending it to a peer.
 * Returns `undefined` when the message belongs to an unauthorized project or restricted subsystem.
 */
export function filterServerMessageForGrant(
  message: unknown,
  grant: PeerGrant,
  fullProjection: RuntimeProjection | undefined,
): unknown | undefined {
  if (!message || typeof message !== "object") return undefined;
  const typed = message as { type?: unknown; projection?: RuntimeProjection; envelope?: RuntimeEventEnvelope };
  switch (typed.type) {
    case "projection":
      if (!typed.projection) return undefined;
      return { type: "projection", projection: filterProjectionForGrant(typed.projection, grant) };
    case "terminal.snapshot":
    case "terminal.stream":
      return grant.mode === "full" ? message : undefined;
    case "event":
      if (!typed.envelope) return undefined;
      if (isEventAllowedForGrant(typed.envelope, grant, fullProjection)) return message;
      return changesOnlyHidden(typed.envelope, grant, fullProjection)
        ? { type: "event", envelope: withoutContent(typed.envelope) }
        : undefined;
    case "response":
    case "resumed":
    case "hello":
    case "error":
      return message;
    default:
      return undefined;
  }
}

/**
 * Whether a hidden event leaves everything the peer can see as it was, so it can keep its place in the sequence
 * without its content. Any other hidden event is left out: the gap has the peer read a projection again, which is
 * how a chat that left the grant goes away.
 */
function changesOnlyHidden(
  envelope: RuntimeEventEnvelope,
  grant: PeerGrant,
  projection: RuntimeProjection | undefined,
): boolean {
  const event = envelope.event;
  if (
    isBuddyEvent(event) ||
    isHuddleEvent(event) ||
    event.type === "browser.updated" ||
    event.type === "browser.closed"
  )
    return true;
  if (grant.mode === "full") return false;
  if (event.type === "terminal.status.changed" || event.type === "terminal.activity.changed") return true;
  const threadId =
    event.type === "thread.message.appended"
      ? event.message.threadId
      : event.type === "thread.activity.updated"
        ? event.activity.threadId
        : event.type === "thread.status.changed"
          ? event.threadId
          : undefined;
  // One the desktop does not know yet may be a chat the peer can see.
  return threadId !== undefined && (projection?.threads.some((thread) => thread.threadId === threadId) ?? false);
}

function withoutContent(envelope: RuntimeEventEnvelope): RuntimeEventEnvelope {
  return {
    protocolVersion: envelope.protocolVersion,
    sequence: envelope.sequence,
    eventId: envelope.eventId,
    occurredAt: envelope.occurredAt,
    event: { type: "runtime.event.unknown", originalType: "hidden" },
  };
}

function isEventAllowedForGrant(
  envelope: RuntimeEventEnvelope,
  grant: PeerGrant,
  projection: RuntimeProjection | undefined,
): boolean {
  const event = envelope.event as { type: string } & Record<string, unknown>;
  // Never leak local browser/diagnostics/legacy/buddy/huddle events to remote desktop peers.
  if (
    event.type.startsWith("browser.") ||
    event.type.startsWith("diagnostics.") ||
    event.type.startsWith("legacy.") ||
    event.type.startsWith("buddy.") ||
    event.type.startsWith("buddies.") ||
    event.type.startsWith("huddle.") ||
    event.type.startsWith("goal.") ||
    event.type.startsWith("task.") ||
    event.type.startsWith("routine.")
  ) {
    return false;
  }
  if (grant.mode === "full") return true;

  // Under project grants, never leak terminal or devserver events.
  if (event.type.startsWith("terminal.") || event.type.startsWith("devserver.")) return false;
  if (event.type === "runtime.ready") return true;

  const allowedProjects = new Set<string>(grant.projectIds);
  const allowedWorktrees = new Set<string>(
    (projection?.worktrees ?? []).filter((w) => allowedProjects.has(w.projectId)).map((w) => w.worktreeId),
  );
  const allowedThreads = new Set<string>(
    (projection?.threads ?? []).filter((t) => allowedWorktrees.has(t.worktreeId)).map((t) => t.threadId),
  );

  // Project-scoped events
  if (typeof event.projectId === "string") return allowedProjects.has(event.projectId);
  const nestedProject = event.project as { projectId?: unknown } | undefined;
  if (typeof nestedProject?.projectId === "string") return allowedProjects.has(nestedProject.projectId);

  // Worktree-scoped events
  const nestedWorktree = event.worktree as { projectId?: unknown; worktreeId?: unknown } | undefined;
  if (typeof nestedWorktree?.projectId === "string") return allowedProjects.has(nestedWorktree.projectId);
  const nestedReview = event.review as { worktreeId?: unknown } | undefined;
  if (typeof nestedReview?.worktreeId === "string") return allowedWorktrees.has(nestedReview.worktreeId);
  const nestedSetup = event.setup as { worktreeId?: unknown } | undefined;
  if (typeof nestedSetup?.worktreeId === "string") return allowedWorktrees.has(nestedSetup.worktreeId);
  if (typeof event.worktreeId === "string") return allowedWorktrees.has(event.worktreeId);

  // Thread-scoped events
  const nestedThread = event.thread as { worktreeId?: unknown; threadId?: unknown } | undefined;
  if (typeof nestedThread?.worktreeId === "string") return allowedWorktrees.has(nestedThread.worktreeId);
  const nestedMessage = event.message as { threadId?: unknown } | undefined;
  if (typeof nestedMessage?.threadId === "string") return allowedThreads.has(nestedMessage.threadId);
  const nestedRequest = event.request as { threadId?: unknown } | undefined;
  if (typeof nestedRequest?.threadId === "string") return allowedThreads.has(nestedRequest.threadId);
  const nestedActivity = event.activity as { threadId?: unknown } | undefined;
  if (typeof nestedActivity?.threadId === "string") return allowedThreads.has(nestedActivity.threadId);
  const nestedRecord = event.record as { threadId?: unknown } | undefined;
  if (typeof nestedRecord?.threadId === "string") return allowedThreads.has(nestedRecord.threadId);
  const nestedCheckpoint = event.checkpoint as { threadId?: unknown } | undefined;
  if (typeof nestedCheckpoint?.threadId === "string") return allowedThreads.has(nestedCheckpoint.threadId);
  if (typeof event.threadId === "string") return allowedThreads.has(event.threadId);

  if (event.type === "session.deleted") {
    const tids = Array.isArray(event.threadIds) ? (event.threadIds as string[]) : [];
    return tids.length > 0 && tids.every((id) => allowedThreads.has(id));
  }

  return false;
}

/**
 * Host-side enforcement for every decrypted runtime wire message arriving from a paired desktop peer.
 * Never trusts client-side checks.
 */
export function checkPeerMessage(
  input: unknown,
  grant: PeerGrant,
  projection: RuntimeProjection | undefined,
): PeerMessageDecision {
  const parsed = ClientWireMessage.safeParse(input);
  if (!parsed.success) {
    if (
      typeof input === "object" &&
      input !== null &&
      (input as Record<string, unknown>).type === "command" &&
      typeof (input as Record<string, unknown>).request === "object" &&
      (input as Record<string, unknown>).request !== null
    ) {
      const req = (input as { request: Record<string, unknown> }).request;
      const commandId = typeof req.commandId === "string" && req.commandId.trim() ? req.commandId : undefined;
      if (commandId) {
        const issue = parsed.error.issues[0]?.message;
        return { kind: "reject", commandId, reason: issue ?? "The command parameters are not valid." };
      }
    }
    return { kind: "invalid", reason: "The message does not match the runtime protocol." };
  }

  const message = parsed.data;
  switch (message.type) {
    case "hello":
      return { kind: "invalid", reason: "Peers do not send a runtime hello directly." };
    case "subscribe":
    case "projection.get":
      return { kind: "forward", message };
    case "terminal.attach":
      if (grant.mode !== "full") {
        return {
          kind: "invalid",
          reason: "Terminals require trusted full-control access on the host.",
        };
      }
      return { kind: "forward", message };
    case "command": {
      const reason = commandRejection(message.request, grant, projection);
      return reason === undefined
        ? { kind: "forward", message }
        : { kind: "reject", commandId: message.request.commandId, reason };
    }
  }
}

function commandRejection(
  request: RpcRequest,
  grant: PeerGrant,
  projection: RuntimeProjection | undefined,
): string | undefined {
  const command = request.command as { type: string } & Record<string, unknown>;
  const baseVerdict = remoteCommandVerdict(command);
  if (!baseVerdict.allowed) return baseVerdict.reason;

  if (grant.mode === "full") {
    return undefined;
  }

  const allowedSet = grant.permission === "read" ? PEER_PROJECT_READ_COMMANDS : PEER_PROJECT_COLLABORATE_COMMANDS;
  if (!allowedSet.has(command.type)) {
    if (command.type.startsWith("terminal.")) {
      return "Terminals are disabled for project-scoped shares. Grant trusted full control on the host to allow terminals.";
    }
    if (command.type === "project.register" || command.type === "project.archive") {
      return "Adding or archiving host folders requires trusted full control on the host.";
    }
    if (command.type === "files.readImage") {
      return "Reading arbitrary host paths is disabled for project-scoped shares.";
    }
    return grant.permission === "read"
      ? `This host granted read-only access, so ${command.type} is not allowed.`
      : `${command.type} is not allowed under a project-scoped share.`;
  }

  const allowedProjects = new Set(grant.projectIds);
  const projectById = (projectId: string) =>
    allowedProjects.has(projectId)
      ? projection?.projects.find((project) => project.projectId === projectId)
      : undefined;
  const worktreeById = (worktreeId: string) => {
    const wt = projection?.worktrees.find((candidate) => candidate.worktreeId === worktreeId);
    return wt && allowedProjects.has(wt.projectId) ? wt : undefined;
  };
  const worktreeExists = (worktreeId: string) =>
    projection?.worktrees.some((candidate) => candidate.worktreeId === worktreeId) ?? false;
  const threadById = (threadId: string) => {
    const th = projection?.threads.find((candidate) => candidate.threadId === threadId);
    return th && worktreeById(th.worktreeId) ? th : undefined;
  };
  // Most buddies run with full access, so steering one, or an agent it started, runs commands on the host.
  const buddyChat = (agentId: string) => projection !== undefined && worksForBuddy(projection, agentId);
  const holdsBuddy = (worktreeId: string) =>
    projection !== undefined &&
    (projection.threads.some((thread) => thread.worktreeId === worktreeId && buddyChat(thread.threadId)) ||
      projection.terminals.some(
        (terminal) => terminal.worktreeId === worktreeId && terminal.kind === "agent" && buddyChat(terminal.terminalId),
      ) ||
      // Where a team's branches are merged. No chat runs there.
      (projection.goals ?? []).some((goal) => goal.team?.combine?.worktreeId === worktreeId));
  /** A worktree made for a buddy's work. Everyone uses the project's own checkout, whoever else works there. */
  const buddyWorktree = (worktreeId: string) => worktreeById(worktreeId)?.kind !== "checkout" && holdsBuddy(worktreeId);
  /** Why the peer may not add to or delete a session. The runtime deletes every chat and terminal in it at once. */
  const sessionRejection = (sessionId: string) => {
    // As in the decider: a chat or terminal agent without a session is its own, under its own id.
    const threads = (projection?.threads ?? []).filter((entry) => (entry.sessionId ?? entry.threadId) === sessionId);
    const terminals = (projection?.terminals ?? []).filter(
      (entry) => (entry.sessionId ?? (entry.kind === "agent" ? entry.terminalId : undefined)) === sessionId,
    );
    // A chat that moved to another folder keeps its session, and its old folder may be gone since. Such an entry
    // says nothing about access, so another one has to.
    const entries = [...threads, ...terminals].filter((entry) => worktreeExists(entry.worktreeId));
    const gone = threads.length + terminals.length > entries.length;
    if (entries.some((entry) => !worktreeById(entry.worktreeId)) || (gone && entries.length === 0))
      return "You do not have access to that session.";
    const agents = [...threads.map((entry) => entry.threadId), ...terminals.map((entry) => entry.terminalId)];
    return agents.some(buddyChat) ? BUDDY_CHAT : undefined;
  };

  switch (command.type) {
    case "runtime.subscribe":
    case "runtime.getProjection":
    case "providers.discover":
      return undefined;

    case "project.config": {
      const pid = String(command.projectId ?? "");
      return projectById(pid) ? undefined : "You do not have access to that project.";
    }

    case "project.branch": {
      const pid = String(command.projectId ?? "");
      if (!projectById(pid)) return "You do not have access to that project.";
      if (typeof command.worktreeId === "string" && !worktreeById(command.worktreeId)) {
        return "You do not have access to that worktree.";
      }
      return undefined;
    }

    case "worktree.import": {
      const pid = String(command.projectId ?? "");
      const project = projectById(pid);
      if (!project) return "You do not have access to that project.";
      if (command.kind !== "checkout" || !samePath(String(command.path ?? ""), project.path)) {
        return "Project-scoped shares can only import the authorized project's own checkout.";
      }
      return undefined;
    }

    case "worktree.create": {
      const pid = String(command.projectId ?? "");
      const project = projectById(pid);
      if (!project) return "You do not have access to that project.";
      const root = worktreeRoot(project.path);
      if (!samePath(String(command.workspaceRoot ?? ""), root) || !isDirectChild(root, String(command.path ?? ""))) {
        return "New worktrees must be created inside the authorized project's worktrees folder.";
      }
      if (typeof command.snapshotOf === "string" && !worktreeById(command.snapshotOf)) {
        return "You do not have access to the source worktree.";
      }
      return undefined;
    }

    case "worktree.cancel":
    case "worktree.retry":
    case "worktree.remove":
    case "worktree.archive": {
      const wid = String(command.worktreeId ?? "");
      if (!worktreeById(wid)) return "You do not have access to that project's worktree.";
      return holdsBuddy(wid) ? BUDDY_WORKTREE : undefined;
    }

    case "files.write":
    case "review.abortMerge": {
      const wid = String(command.worktreeId ?? "");
      if (!worktreeById(wid)) return "You do not have access to that project's worktree.";
      return buddyWorktree(wid) ? BUDDY_WORKTREE : undefined;
    }

    case "review.merge": {
      const wid = String(command.worktreeId ?? "");
      const source = worktreeById(wid);
      if (!source) return "You do not have access to that project's worktree.";
      // The merge runs in whichever worktree of the project has the target branch checked out, as in ReviewReactor.
      const holder = projection?.worktrees.find(
        (entry) =>
          entry.worktreeId !== wid &&
          entry.projectId === source.projectId &&
          entry.status === "ready" &&
          entry.branch === command.targetRef,
      );
      return holder && buddyWorktree(holder.worktreeId) ? BUDDY_WORKTREE : undefined;
    }

    case "files.list":
    case "files.read":
    case "files.readData":
    case "files.diff":
    case "files.search":
    case "review.refresh":
    case "review.diff":
    case "review.commit":
    case "review.archive":
    case "review.git.branches":
    case "review.pr.status":
    case "review.pr.comments":
    case "review.pr.checkLog":
    case "review.pr.push":
    case "review.pr.create": {
      const wid = String(command.worktreeId ?? "");
      return worktreeById(wid) ? undefined : "You do not have access to that project's worktree.";
    }

    case "thread.start": {
      const wid = String(command.worktreeId ?? "");
      const worktree = worktreeById(wid);
      if (!worktree) return "You do not have access to that project's worktree.";
      if (!samePath(worktree.path, String(command.cwd ?? ""))) {
        return "Agents started on a shared project must run inside that project's worktree folder.";
      }
      // ZLI takes any agent in a buddy's own worktree for that buddy when it uses ZLI's tools.
      if (buddyWorktree(wid)) return BUDDY_WORKTREE;
      // The mark of a buddy's own chat: ZLI answers some of its approvals without asking anyone.
      if (command.unattended) return "Only the host's buddies run unattended.";
      for (const id of [command.startedBy, command.forkOf, command.joins, command.continues]) {
        if (typeof id !== "string") continue;
        // Only startedBy can name a terminal agent; the decider refuses one anywhere else.
        const terminal = projection?.terminals.find((entry) => entry.terminalId === id);
        // A chat can carry on from its own part in a folder that is gone. The session check below covers the rest.
        const earlier = projection?.threads.find((entry) => entry.threadId === id && id === command.continues);
        const ownPast =
          earlier !== undefined && !worktreeExists(earlier.worktreeId) && earlier.sessionId === command.sessionId;
        if (!threadById(id) && !(terminal && worktreeById(terminal.worktreeId)) && !(ownPast && earlier.sessionId))
          return "You do not have access to a chat this one refers to.";
        if (buddyChat(id)) return BUDDY_CHAT;
      }
      const session = sessionRejection(String(command.sessionId ?? command.threadId));
      if (session) return session;
      if (command.permissionMode === "full-access") {
        return "Full-access agent mode is not allowed under a project-scoped share. Use Supervised or Read-only, or ask the host for trusted full control.";
      }
      // The runtime starts an agent with no mode named on full access.
      if (command.permissionMode === undefined) {
        return "Name a permission mode for agents started on a shared project: Supervised or Read-only.";
      }
      // The host's saved logins are the person's own: a shared project gets the ones its agents already run on.
      if (
        command.accountId !== undefined &&
        !projection?.threads.some(
          (thread) =>
            thread.accountId === command.accountId &&
            thread.provider === command.provider &&
            worktreeById(thread.worktreeId)?.projectId === worktree.projectId &&
            !buddyChat(thread.threadId),
        )
      ) {
        return "Agents on a shared project run on the host's default login. Only the host can pick another one.";
      }
      return undefined;
    }

    case "thread.send":
    case "thread.queue": {
      const tid = String(command.threadId ?? "");
      if (!threadById(tid)) return "You do not have access to that agent thread.";
      if (buddyChat(tid)) return BUDDY_CHAT;
      // The chat shows the message as sent by this agent, so it cannot be a buddy or one the peer cannot see.
      if (typeof command.fromThreadId === "string") {
        if (!threadById(command.fromThreadId)) return "You do not have access to that agent thread.";
        if (buddyChat(command.fromThreadId)) return BUDDY_CHAT;
      }
      if (command.permissionMode === "full-access") {
        return "Full-access agent mode is not allowed under a project-scoped share.";
      }
      if (
        Array.isArray(command.attachments) &&
        command.attachments.some((a) => (a as { path?: unknown })?.path !== undefined)
      ) {
        return "Local host path attachments are not allowed under a project-scoped share.";
      }
      return undefined;
    }

    case "thread.queue.remove":
    case "thread.steer":
    case "thread.queue.flush":
    case "thread.interrupt":
    case "thread.stop":
    case "thread.rename":
    case "thread.title":
    case "thread.limit.resume":
    case "thread.wake":
    case "checkpoint.diff":
    case "checkpoint.fork":
    case "checkpoint.restore": {
      const tid = String(command.threadId ?? "");
      if (!threadById(tid)) return "You do not have access to that agent thread.";
      return buddyChat(tid) ? BUDDY_CHAT : undefined;
    }

    case "thread.respond":
    case "thread.user-input": {
      const tid = String(command.threadId ?? "");
      if (!threadById(tid)) return "You do not have access to that agent thread.";
      if (buddyChat(tid)) return BUDDY_CHAT;
      const own = projection?.requests?.some(
        (entry) => entry.requestId === command.requestId && entry.threadId === tid,
      );
      return own ? undefined : "That request does not belong to this chat.";
    }

    case "thread.steps":
      return (command.threadIds as string[]).every((threadId) => threadById(threadId))
        ? undefined
        : "You do not have access to that agent thread.";

    case "session.delete":
      return sessionRejection(String(command.sessionId ?? ""));

    default:
      return `${command.type} is not allowed under a project-scoped share.`;
  }
}

function trimSeparators(path: string): string {
  return path.replace(/[\\/]+$/u, "");
}

function samePath(left: string, right: string): boolean {
  const normalize = (path: string) => trimSeparators(path).replaceAll("\\", "/");
  return normalize(left) === normalize(right);
}

function isDirectChild(root: string, path: string): boolean {
  const normRoot = trimSeparators(root).replaceAll("\\", "/");
  const normPath = trimSeparators(path).replaceAll("\\", "/");
  if (!normPath.startsWith(`${normRoot}/`)) return false;
  const name = normPath.slice(normRoot.length + 1);
  return name.length > 0 && !name.includes("/") && name !== "." && name !== "..";
}
