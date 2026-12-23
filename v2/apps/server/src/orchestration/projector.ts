import {
  appendCheckpoint,
  appendThreadMessage,
  applyBuddyEvent,
  applyHuddleEvent,
  deliverAgentMessage,
  deriveSharedProjectContexts,
  type EnvironmentDescriptor,
  finishTurnActivities,
  importChat,
  isBuddyEvent,
  isHuddleEvent,
  pruneDevServers,
  RuntimeEvent,
  type RuntimeEventEnvelope,
  type RuntimeProjection,
  recordTurnStatus,
  removeDevServer,
  removeSession,
  setThreadMove,
  upsertDevServer,
  upsertThreadActivity,
  upsertUsageRecord,
  withAgentName,
  withProjectNotes,
  withSuggestion,
} from "@zli-v2/contracts";

export function createEmptyProjection(environment: EnvironmentDescriptor): RuntimeProjection {
  return {
    environment,
    projects: [],
    projectContexts: [],
    worktrees: [],
    threads: [],
    terminals: [],
    browserTabs: [],
    legacyImport: { status: "idle", importedProjectIds: [], importedWorktreeIds: [] },
    attention: [],
    lastSequence: 0,
  };
}

export function projectEvent(projection: RuntimeProjection, envelope: RuntimeEventEnvelope): RuntimeProjection {
  const next = applyProjectionEvent(projection, envelope);
  return {
    ...next,
    projectContexts: deriveSharedProjectContexts(next),
    ...(next.devServers ? { devServers: pruneDevServers(next) } : {}),
  };
}

function applyProjectionEvent(projection: RuntimeProjection, envelope: RuntimeEventEnvelope): RuntimeProjection {
  const event = RuntimeEvent.parse(envelope.event);
  if (envelope.sequence !== projection.lastSequence + 1) {
    throw new Error(
      `Projection sequence mismatch: expected ${projection.lastSequence + 1}, received ${envelope.sequence}`,
    );
  }
  if (isBuddyEvent(event))
    return {
      ...projection,
      ...applyBuddyEvent(projection, event, envelope.occurredAt),
      lastSequence: envelope.sequence,
    };
  if (isHuddleEvent(event))
    return {
      ...projection,
      ...applyHuddleEvent(projection, event, envelope.occurredAt),
      lastSequence: envelope.sequence,
    };

  switch (event.type) {
    case "project.registered":
      return {
        ...projection,
        projects: [...projection.projects, event.project],
        lastSequence: envelope.sequence,
      };
    case "project.archived":
      return {
        ...projection,
        projects: projection.projects.filter((project) => project.projectId !== event.projectId),
        lastSequence: envelope.sequence,
      };
    case "project.archive.requested":
      return { ...projection, lastSequence: envelope.sequence };
    case "project.git.changed":
      return {
        ...projection,
        projects: projection.projects.map((project) =>
          project.projectId === event.projectId ? { ...project, git: event.git } : project,
        ),
        lastSequence: envelope.sequence,
      };
    case "project.agents.changed":
      return {
        ...projection,
        projects: projection.projects.map((project) =>
          project.projectId === event.projectId ? { ...project, agentsTrusted: event.trusted } : project,
        ),
        lastSequence: envelope.sequence,
      };
    case "project.renamed":
      return {
        ...projection,
        projects: projection.projects.map((project) =>
          project.projectId === event.projectId ? { ...project, name: event.name } : project,
        ),
        lastSequence: envelope.sequence,
      };
    case "project.notes.changed":
      return {
        ...projection,
        projects: projection.projects.map((project) =>
          project.projectId === event.projectId ? withProjectNotes(project, event.notes, envelope.occurredAt) : project,
        ),
        lastSequence: envelope.sequence,
      };
    case "worktree.create.requested":
      return {
        ...projection,
        worktrees: [...projection.worktrees, event.worktree],
        lastSequence: envelope.sequence,
      };
    case "worktree.imported":
      return {
        ...projection,
        worktrees: [...projection.worktrees, event.worktree],
        lastSequence: envelope.sequence,
      };
    case "worktree.status.changed":
      return {
        ...projection,
        worktrees: projection.worktrees.map((worktree) =>
          worktree.worktreeId === event.worktreeId
            ? {
                ...worktree,
                status: event.status,
                ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
                ...(event.branch ? { branch: event.branch } : {}),
              }
            : worktree,
        ),
        lastSequence: envelope.sequence,
      };
    case "worktree.branch.changed":
      return {
        ...projection,
        worktrees: projection.worktrees.map((worktree) =>
          worktree.worktreeId === event.worktreeId ? { ...worktree, branch: event.branch } : worktree,
        ),
        lastSequence: envelope.sequence,
      };
    case "worktree.removed":
    case "worktree.archived":
      return {
        ...projection,
        worktrees: projection.worktrees.filter((worktree) => worktree.worktreeId !== event.worktreeId),
        ...(projection.worktreeSetups
          ? { worktreeSetups: projection.worktreeSetups.filter((setup) => setup.worktreeId !== event.worktreeId) }
          : {}),
        lastSequence: envelope.sequence,
      };
    case "worktree.remove.requested":
    case "worktree.archive.requested":
      return { ...projection, lastSequence: envelope.sequence };
    case "terminal.create.requested":
      return {
        ...projection,
        terminals: [
          ...projection.terminals,
          { ...event.terminal, createdAt: envelope.occurredAt, updatedAt: envelope.occurredAt },
        ],
        lastSequence: envelope.sequence,
      };
    case "terminal.status.changed":
      return {
        ...projection,
        terminals: projection.terminals.map((terminal) =>
          terminal.terminalId === event.terminalId
            ? withoutStaleActivity({
                ...terminal,
                status: event.status,
                updatedAt: envelope.occurredAt,
                ...(event.lastSequence === undefined ? {} : { lastSequence: event.lastSequence }),
                ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
              })
            : terminal,
        ),
        lastSequence: envelope.sequence,
      };
    case "terminal.activity.changed":
      return {
        ...projection,
        terminals: projection.terminals.map((terminal) =>
          terminal.terminalId === event.terminalId
            ? { ...terminal, activity: event.activity, updatedAt: envelope.occurredAt }
            : terminal,
        ),
        lastSequence: envelope.sequence,
      };
    case "terminal.write.requested":
    case "terminal.resize.requested":
    case "terminal.stop.requested":
      return { ...projection, lastSequence: envelope.sequence };
    case "terminal.renamed":
      return {
        ...projection,
        terminals: projection.terminals.map((terminal) =>
          terminal.terminalId === event.terminalId
            ? withAgentName(terminal, event.name, envelope.occurredAt)
            : terminal,
        ),
        lastSequence: envelope.sequence,
      };
    case "thread.renamed":
      return {
        ...projection,
        threads: projection.threads.map((thread) =>
          thread.threadId === event.threadId ? withAgentName(thread, event.name, envelope.occurredAt) : thread,
        ),
        lastSequence: envelope.sequence,
      };
    case "thread.titled":
      return {
        ...projection,
        threads: projection.threads.map((thread) =>
          thread.threadId === event.threadId ? { ...thread, chatTitle: event.title } : thread,
        ),
        lastSequence: envelope.sequence,
      };
    case "thread.suggestion.changed":
      return {
        ...projection,
        threads: projection.threads.map((thread) =>
          thread.threadId === event.threadId ? withSuggestion(thread, event.suggestion) : thread,
        ),
        lastSequence: envelope.sequence,
      };
    case "thread.start.requested":
      return {
        ...projection,
        threads: [
          ...projection.threads,
          { ...event.thread, createdAt: envelope.occurredAt, updatedAt: envelope.occurredAt },
        ],
        lastSequence: envelope.sequence,
      };
    case "thread.status.changed":
      return {
        ...projection,
        ...(projection.activities
          ? { activities: finishTurnActivities(projection.activities, event, envelope.occurredAt) }
          : {}),
        turns: recordTurnStatus(projection.turns ?? [], event, envelope.occurredAt),
        threads: projection.threads.map((thread) => {
          if (thread.threadId !== event.threadId) return thread;
          const { errorMessage: _previousError, usageLimit: previousLimit, ...rest } = thread;
          const keepPreviousError = !event.errorMessage && (event.status === "failed" || event.status === "stopped");
          // A limit stop lasts until the agent runs again; a restart that marks it stopped keeps it.
          const usageLimit = event.usageLimit
            ? { ...event.usageLimit, ...(previousLimit?.autoResume ? { autoResume: true } : {}) }
            : keepPreviousError
              ? previousLimit
              : undefined;
          return {
            ...rest,
            status: event.status,
            updatedAt: envelope.occurredAt,
            ...(event.turnId ? { activeTurnId: event.turnId } : {}),
            ...(event.capabilities ? { capabilities: event.capabilities } : {}),
            ...(event.errorMessage
              ? { errorMessage: event.errorMessage }
              : keepPreviousError && thread.errorMessage
                ? { errorMessage: thread.errorMessage }
                : {}),
            ...(usageLimit ? { usageLimit } : {}),
          };
        }),
        lastSequence: envelope.sequence,
      };
    case "thread.limit.resume.changed":
      return {
        ...projection,
        threads: projection.threads.map((thread) =>
          thread.threadId === event.threadId && thread.usageLimit
            ? { ...thread, usageLimit: { ...thread.usageLimit, autoResume: event.autoResume } }
            : thread,
        ),
        lastSequence: envelope.sequence,
      };
    case "thread.resume.requested":
      return {
        ...projection,
        threads: projection.threads.map((thread) => {
          if (thread.threadId !== event.threadId) return thread;
          const { errorMessage: _previousError, usageLimit: _limit, ...rest } = thread;
          return { ...rest, status: "starting" as const, updatedAt: envelope.occurredAt };
        }),
        lastSequence: envelope.sequence,
      };
    case "thread.move.changed":
      return { ...setThreadMove(projection, event.threadId, event.move), lastSequence: envelope.sequence };
    case "thread.imported":
      return { ...importChat(projection, event.chat), lastSequence: envelope.sequence };
    case "thread.fork.resolved":
      return {
        ...projection,
        threads: projection.threads.map((thread) =>
          thread.threadId === event.threadId ? { ...thread, forked: event.forked } : thread,
        ),
        lastSequence: envelope.sequence,
      };
    case "thread.provider-session.recorded":
      return {
        ...projection,
        threads: projection.threads.map((thread) =>
          thread.threadId === event.threadId ? { ...thread, providerSessionId: event.providerSessionId } : thread,
        ),
        lastSequence: envelope.sequence,
      };
    case "thread.served-model.recorded":
      return {
        ...projection,
        threads: projection.threads.map((thread) => {
          if (thread.threadId !== event.threadId) return thread;
          const { servedModel: _, ...rest } = thread;
          return event.servedModel ? { ...rest, servedModel: event.servedModel } : rest;
        }),
        lastSequence: envelope.sequence,
      };
    case "thread.message.appended":
      return {
        ...projection,
        messages: appendThreadMessage(projection.messages ?? [], event.message, envelope.occurredAt),
        threads: touchThread(projection.threads, event.message.threadId, envelope.occurredAt),
        lastSequence: envelope.sequence,
      };
    case "thread.activity.updated":
      return {
        ...projection,
        activities: upsertThreadActivity(projection.activities ?? [], event.activity, envelope.occurredAt),
        threads: touchThread(projection.threads, event.activity.threadId, envelope.occurredAt),
        lastSequence: envelope.sequence,
      };
    case "thread.a2a.delivered":
      return {
        ...projection,
        messages: deliverAgentMessage(projection.messages ?? [], event.message, envelope.occurredAt),
        lastSequence: envelope.sequence,
      };
    case "thread.request.requested":
      return {
        ...projection,
        requests: [
          ...(projection.requests ?? []).filter((request) => request.requestId !== event.request.requestId),
          event.request,
        ],
        attention: [
          ...projection.attention.filter((item) => item.id !== `thread-request:${event.request.requestId}`),
          {
            id: `thread-request:${event.request.requestId}`,
            kind: event.request.kind,
            title: event.request.kind === "approval" ? "Agent approval required" : "Agent input required",
          },
        ],
        lastSequence: envelope.sequence,
      };
    case "thread.request.resolved":
      return {
        ...projection,
        requests: (projection.requests ?? []).filter((request) => request.requestId !== event.requestId),
        attention: projection.attention.filter((item) => item.id !== `thread-request:${event.requestId}`),
        lastSequence: envelope.sequence,
      };
    case "thread.respond.requested":
    case "thread.user-input.requested":
      return { ...projection, lastSequence: envelope.sequence };
    case "thread.send.requested": {
      const { permissionMode, reasoningEffort } = event;
      return {
        ...projection,
        threads: projection.threads.map((thread) => {
          if (thread.threadId !== event.threadId) return thread;
          // A send is the person going on, so an earlier Stop no longer holds.
          const { stopRequested: _, ...rest } = thread;
          // Working from the moment a message is accepted, so a second message queues instead of racing it.
          return {
            ...withSuggestion(rest, undefined),
            ...(thread.status === "idle" ? { status: "working" as const, updatedAt: envelope.occurredAt } : {}),
            ...(permissionMode ? { permissionMode } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
          };
        }),
        lastSequence: envelope.sequence,
      };
    }
    case "thread.queued":
      return {
        ...projection,
        queuedMessages: [
          ...(projection.queuedMessages ?? []).filter((queued) => queued.queueId !== event.message.queueId),
          { ...event.message, queuedAt: envelope.occurredAt },
        ],
        lastSequence: envelope.sequence,
      };
    case "thread.checkpoint.recorded":
      return {
        ...projection,
        checkpoints: appendCheckpoint(projection.checkpoints ?? [], {
          ...event.checkpoint,
          recordedAt: envelope.occurredAt,
        }),
        lastSequence: envelope.sequence,
      };
    case "thread.usage.recorded":
      return {
        ...projection,
        usage: upsertUsageRecord(projection.usage ?? [], { ...event.record, recordedAt: envelope.occurredAt }),
        lastSequence: envelope.sequence,
      };
    case "thread.queue.removed":
      return {
        ...projection,
        queuedMessages: (projection.queuedMessages ?? []).filter(
          (queued) => !(queued.threadId === event.threadId && queued.queueId === event.queueId),
        ),
        lastSequence: envelope.sequence,
      };
    case "thread.queue.prioritized": {
      const queue = projection.queuedMessages ?? [];
      const target = queue.find((queued) => queued.threadId === event.threadId && queued.queueId === event.queueId);
      if (!target) return { ...projection, lastSequence: envelope.sequence };
      return {
        ...projection,
        queuedMessages: [target, ...queue.filter((queued) => queued !== target)],
        lastSequence: envelope.sequence,
      };
    }
    case "thread.interrupt.requested":
    case "thread.stop.requested":
      // A steer cuts the turn short only to send the steered message next: the work goes on.
      if (event.type === "thread.interrupt.requested" && event.steer)
        return { ...projection, lastSequence: envelope.sequence };
      // Kept in the projection, not only in memory, so a restart does not pick up work the person stopped.
      return {
        ...projection,
        threads: projection.threads.map((thread) =>
          thread.threadId === event.threadId ? { ...thread, stopRequested: true as const } : thread,
        ),
        lastSequence: envelope.sequence,
      };
    case "session.deleted":
      return { ...removeSession(projection, event.terminalIds, event.threadIds), lastSequence: envelope.sequence };
    case "browser.updated":
      return {
        ...projection,
        browserTabs: [
          ...projection.browserTabs.filter((tab) => tab.browserTabId !== event.tab.browserTabId),
          event.tab,
        ],
        lastSequence: envelope.sequence,
      };
    case "browser.closed":
      return {
        ...projection,
        browserTabs: projection.browserTabs.filter((tab) => tab.browserTabId !== event.browserTabId),
        lastSequence: envelope.sequence,
      };
    case "review.updated":
      return {
        ...projection,
        reviews: [
          ...(projection.reviews ?? []).filter((review) => review.worktreeId !== event.review.worktreeId),
          event.review,
        ],
        lastSequence: envelope.sequence,
      };
    case "review.archived":
      return {
        ...projection,
        reviews: (projection.reviews ?? []).filter((review) => review.worktreeId !== event.worktreeId),
        lastSequence: envelope.sequence,
      };
    case "review.refresh.requested":
    case "review.diff.requested":
    case "review.commit.requested":
    case "review.merge.requested":
    case "review.abortMerge.requested":
      return { ...projection, lastSequence: envelope.sequence };
    case "diagnostics.bundle.requested":
      return { ...projection, lastSequence: envelope.sequence };
    case "diagnostics.bundle.created":
      return {
        ...projection,
        diagnostics: { lastBundle: event.bundle },
        lastSequence: envelope.sequence,
      };
    case "diagnostics.bundle.failed":
      return {
        ...projection,
        diagnostics: { ...(projection.diagnostics ?? {}), lastError: event.message },
        lastSequence: envelope.sequence,
      };
    case "legacy.scan.completed":
      return {
        ...projection,
        legacyImport: {
          status: "ready",
          preview: event.preview,
          batchId: event.preview.batchId,
          importedProjectIds: [],
          importedWorktreeIds: [],
        },
        lastSequence: envelope.sequence,
      };
    case "legacy.scan.requested":
      return {
        ...projection,
        legacyImport: {
          ...(projection.legacyImport ?? { importedProjectIds: [], importedWorktreeIds: [] }),
          status: "scanning",
          batchId: event.batchId,
        },
        lastSequence: envelope.sequence,
      };
    case "legacy.import.requested":
      return {
        ...projection,
        legacyImport: {
          ...(projection.legacyImport ?? { importedProjectIds: [], importedWorktreeIds: [] }),
          status: "importing",
          batchId: event.batchId,
        },
        lastSequence: envelope.sequence,
      };
    case "legacy.import.completed":
      return {
        ...projection,
        legacyImport: {
          ...(projection.legacyImport ?? { importedProjectIds: [], importedWorktreeIds: [] }),
          status: "imported",
          batchId: event.batchId,
          importedProjectIds: event.importedProjectIds,
          importedWorktreeIds: event.importedWorktreeIds,
          error: undefined,
        },
        lastSequence: envelope.sequence,
      };
    case "legacy.rollback.requested":
      return {
        ...projection,
        legacyImport: {
          ...(projection.legacyImport ?? { importedProjectIds: [], importedWorktreeIds: [] }),
          status: "importing",
          batchId: event.batchId,
        },
        lastSequence: envelope.sequence,
      };
    case "legacy.rollback.completed":
      return {
        ...projection,
        legacyImport: {
          ...(projection.legacyImport ?? { importedProjectIds: [], importedWorktreeIds: [] }),
          status: "rolled-back",
          batchId: event.batchId,
          importedProjectIds: [],
          importedWorktreeIds: [],
          error: undefined,
        },
        lastSequence: envelope.sequence,
      };
    case "legacy.operation.failed":
      return {
        ...projection,
        legacyImport: {
          ...(projection.legacyImport ?? { importedProjectIds: [], importedWorktreeIds: [] }),
          status: "failed",
          batchId: event.batchId,
          error: event.message,
        },
        lastSequence: envelope.sequence,
      };
    case "runtime.ready":
    case "runtime.reactor.failed":
    case "runtime.event.unknown":
      return { ...projection, lastSequence: envelope.sequence };
    case "devserver.detected":
      return {
        ...projection,
        devServers: upsertDevServer(projection.devServers ?? [], {
          ...event.devServer,
          detectedAt: envelope.occurredAt,
        }),
        lastSequence: envelope.sequence,
      };
    case "devserver.stopped":
      return {
        ...projection,
        devServers: removeDevServer(projection.devServers ?? [], event.terminalId, event.port),
        lastSequence: envelope.sequence,
      };
    case "worktree.setup.changed":
      return {
        ...projection,
        worktreeSetups: [
          ...(projection.worktreeSetups ?? []).filter((setup) => setup.worktreeId !== event.setup.worktreeId),
          event.setup,
        ],
        lastSequence: envelope.sequence,
      };
    case "worktree.setup.responded":
      return {
        ...projection,
        worktreeSetups: (projection.worktreeSetups ?? []).map((setup) => {
          if (setup.worktreeId !== event.worktreeId || setup.status !== "waiting") return setup;
          if (event.decision === "skip") {
            const { commandIndex: _index, terminalId: _terminal, exitCode: _code, ...rest } = setup;
            return { ...rest, status: "skipped" };
          }
          return {
            ...setup,
            status: "running",
            approvedHash: event.commandsHash,
            commandIndex: setup.completedCommands ?? 0,
          };
        }),
        lastSequence: envelope.sequence,
      };
    case "worktree.setup.retry.requested":
      return { ...projection, lastSequence: envelope.sequence };
    case "project.setup.trusted":
      return {
        ...projection,
        setupTrust: [
          ...(projection.setupTrust ?? []).filter(
            (trust) => trust.projectId !== event.projectId || trust.commandsHash !== event.commandsHash,
          ),
          { projectId: event.projectId, commandsHash: event.commandsHash, trustedAt: envelope.occurredAt },
        ],
        lastSequence: envelope.sequence,
      };
  }
}

function touchThread(
  threads: RuntimeProjection["threads"],
  threadId: string,
  occurredAt: string,
): RuntimeProjection["threads"] {
  return threads.map((thread) => (thread.threadId === threadId ? { ...thread, updatedAt: occurredAt } : thread));
}

/** A terminal whose process ended is doing nothing, whatever its output said last. */
function withoutStaleActivity<T extends { status: string; activity?: unknown }>(terminal: T): T {
  if (terminal.status === "running" || terminal.activity === undefined) return terminal;
  const { activity: _activity, ...rest } = terminal;
  return rest as T;
}
