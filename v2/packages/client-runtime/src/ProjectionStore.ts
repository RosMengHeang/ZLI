import {
  appendCheckpoint,
  appendThreadMessage,
  applyBuddyEvent,
  applyHuddleEvent,
  deliverAgentMessage,
  deriveSharedProjectContexts,
  finishTurnActivities,
  importChat,
  isBuddyEvent,
  isHuddleEvent,
  pruneDevServers,
  RuntimeEventEnvelope,
  type RuntimeEventEnvelope as RuntimeEventEnvelopeValue,
  RuntimeProjection,
  type RuntimeProjection as RuntimeProjectionValue,
  recordTurnStatus,
  removeDevServer,
  removeSession,
  setThreadMove,
  type ThreadActivityProjection,
  upsertDevServer,
  upsertThreadActivity,
  upsertUsageRecord,
  withAgentName,
  withProjectNotes,
  withSuggestion,
} from "@zli-v2/contracts";

function touchThread(
  threads: RuntimeProjectionValue["threads"],
  threadId: string,
  occurredAt: string,
): RuntimeProjectionValue["threads"] {
  return threads.map((thread) => (thread.threadId === threadId ? { ...thread, updatedAt: occurredAt } : thread));
}

/** Why the projection changed, so a listener can forward the event instead of the whole projection. */
export type ProjectionChange = { kind: "replace" } | { kind: "event"; envelope: RuntimeEventEnvelopeValue };
export type ProjectionListener = (projection: RuntimeProjectionValue, change: ProjectionChange) => void;
export type EventApplication = "applied" | "duplicate" | "gap";

export class ProjectionStore {
  #projection: RuntimeProjectionValue | undefined;
  readonly #listeners = new Set<ProjectionListener>();
  /** Steps from `replaceThreadActivities` that are ahead of the events folded so far, by thread. */
  readonly #waitingActivities = new Map<
    string,
    { sequence: number; activities: readonly ThreadActivityProjection[] }
  >();

  current(): RuntimeProjectionValue | undefined {
    return this.#projection;
  }

  replace(input: unknown): RuntimeProjectionValue {
    return this.replaceValidated(RuntimeProjection.parse(input));
  }

  /** Replaces the projection when the caller has already validated it with RuntimeProjection. */
  replaceValidated(parsed: RuntimeProjectionValue): RuntimeProjectionValue {
    this.#projection = { ...parsed, projectContexts: deriveSharedProjectContexts(parsed) };
    this.#settleActivities();
    this.#publish({ kind: "replace" });
    return this.#projection;
  }

  /** The installed agents change without an event, so a resumed client is told them. */
  setProviders(providers: NonNullable<RuntimeProjectionValue["providers"]>): void {
    if (!this.#projection || JSON.stringify(this.#projection.providers) === JSON.stringify(providers)) return;
    this.#projection = { ...this.#projection, providers };
    this.#publish({ kind: "replace" });
  }

  /**
   * Sets one thread's steps to what they were right after the event `sequence`, for a client whose projection came
   * without them. Updates add to a step's text, so the steps go in exactly when that event is the last one folded.
   */
  replaceThreadActivities(threadId: string, sequence: number, activities: readonly ThreadActivityProjection[]): void {
    this.#waitingActivities.set(threadId, { sequence, activities });
    if (this.#settleActivities()) this.#publish({ kind: "replace" });
  }

  #settleActivities(): boolean {
    const current = this.#projection;
    if (current === undefined || this.#waitingActivities.size === 0) return false;
    let activities = current.activities ?? [];
    let changed = false;
    for (const [threadId, waiting] of this.#waitingActivities) {
      if (waiting.sequence > current.lastSequence) continue;
      this.#waitingActivities.delete(threadId);
      // A whole projection from after the request already has these steps.
      if (waiting.sequence < current.lastSequence) continue;
      activities = [...activities.filter((activity) => activity.threadId !== threadId), ...waiting.activities];
      changed = true;
    }
    if (changed) this.#projection = { ...current, activities };
    return changed;
  }

  apply(input: unknown): EventApplication {
    return this.applyValidated(RuntimeEventEnvelope.parse(input));
  }

  /** Applies a pre-validated event envelope, avoiding redundant Zod parsing on hot paths. */
  applyValidated(envelope: RuntimeEventEnvelopeValue): EventApplication {
    const status = this.#fold(envelope);
    if (status !== "applied") return status;
    this.#publish({ kind: "event", envelope });
    return "applied";
  }

  /** Applies a batch of pre-validated envelopes and publishes once for the final applied event. */
  applyBatch(envelopes: readonly RuntimeEventEnvelopeValue[]): EventApplication {
    let lastApplied: RuntimeEventEnvelopeValue | undefined;
    for (const envelope of envelopes) {
      const status = this.#fold(envelope);
      if (status === "gap") {
        if (lastApplied) this.#publish({ kind: "event", envelope: lastApplied });
        return "gap";
      }
      if (status === "applied") lastApplied = envelope;
    }
    if (lastApplied) {
      this.#publish({ kind: "event", envelope: lastApplied });
      return "applied";
    }
    return "duplicate";
  }

  #fold(envelope: RuntimeEventEnvelopeValue): EventApplication {
    const status = this.#foldEvent(envelope);
    if (status === "applied") this.#settleActivities();
    return status;
  }

  #foldEvent(envelope: RuntimeEventEnvelopeValue): EventApplication {
    const current = this.#projection;
    if (current === undefined) return "gap";
    if (envelope.sequence <= current.lastSequence) return "duplicate";
    if (envelope.sequence !== current.lastSequence + 1) return "gap";

    const event = envelope.event;
    if (isBuddyEvent(event)) {
      this.#projection = {
        ...current,
        ...applyBuddyEvent(current, event, envelope.occurredAt),
        lastSequence: envelope.sequence,
      };
      return "applied";
    }
    if (isHuddleEvent(event)) {
      this.#projection = {
        ...current,
        ...applyHuddleEvent(current, event, envelope.occurredAt),
        lastSequence: envelope.sequence,
      };
      return "applied";
    }
    switch (event.type) {
      case "runtime.ready":
        this.#projection = { ...current, lastSequence: envelope.sequence };
        break;
      case "runtime.reactor.failed":
      case "runtime.event.unknown":
      case "worktree.remove.requested":
      case "worktree.archive.requested":
      case "terminal.write.requested":
      case "terminal.resize.requested":
      case "terminal.stop.requested":
      case "review.refresh.requested":
      case "review.commit.requested":
      case "review.merge.requested":
      case "review.abortMerge.requested":
        this.#projection = { ...current, lastSequence: envelope.sequence };
        break;
      case "project.registered": {
        const projects = current.projects.filter((project) => project.projectId !== event.project.projectId);
        this.#projection = {
          ...current,
          projects: [...projects, event.project],
          lastSequence: envelope.sequence,
        };
        break;
      }
      case "project.git.changed":
        this.#projection = {
          ...current,
          projects: current.projects.map((project) =>
            project.projectId === event.projectId ? { ...project, git: event.git } : project,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "project.agents.changed":
        this.#projection = {
          ...current,
          projects: current.projects.map((project) =>
            project.projectId === event.projectId ? { ...project, agentsTrusted: event.trusted } : project,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "project.notes.changed":
        this.#projection = {
          ...current,
          projects: current.projects.map((project) =>
            project.projectId === event.projectId
              ? withProjectNotes(project, event.notes, envelope.occurredAt)
              : project,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "project.renamed":
        this.#projection = {
          ...current,
          projects: current.projects.map((project) =>
            project.projectId === event.projectId ? { ...project, name: event.name } : project,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "project.archived":
        this.#projection = {
          ...current,
          projects: current.projects.filter((project) => project.projectId !== event.projectId),
          lastSequence: envelope.sequence,
        };
        break;
      case "worktree.create.requested":
      case "worktree.imported":
        this.#projection = {
          ...current,
          worktrees: [
            ...current.worktrees.filter((worktree) => worktree.worktreeId !== event.worktree.worktreeId),
            event.worktree,
          ],
          lastSequence: envelope.sequence,
        };
        break;
      case "worktree.status.changed":
        this.#projection = {
          ...current,
          worktrees: current.worktrees.map((worktree) =>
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
        break;
      case "worktree.branch.changed":
        this.#projection = {
          ...current,
          worktrees: current.worktrees.map((worktree) =>
            worktree.worktreeId === event.worktreeId ? { ...worktree, branch: event.branch } : worktree,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "worktree.removed":
      case "worktree.archived":
        this.#projection = {
          ...current,
          worktrees: current.worktrees.filter((worktree) => worktree.worktreeId !== event.worktreeId),
          lastSequence: envelope.sequence,
        };
        break;
      case "terminal.create.requested":
        this.#projection = {
          ...current,
          terminals: [
            ...current.terminals.filter((terminal) => terminal.terminalId !== event.terminal.terminalId),
            { ...event.terminal, createdAt: envelope.occurredAt, updatedAt: envelope.occurredAt },
          ],
          lastSequence: envelope.sequence,
        };
        break;
      case "terminal.status.changed":
        this.#projection = {
          ...current,
          terminals: current.terminals.map((terminal) =>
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
        break;
      case "review.updated":
        this.#projection = {
          ...current,
          reviews: [
            ...(current.reviews ?? []).filter((review) => review.worktreeId !== event.review.worktreeId),
            event.review,
          ],
          lastSequence: envelope.sequence,
        };
        break;
      case "review.archived":
        this.#projection = {
          ...current,
          reviews: (current.reviews ?? []).filter((review) => review.worktreeId !== event.worktreeId),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.a2a.delivered":
        this.#projection = {
          ...current,
          messages: deliverAgentMessage(current.messages ?? [], event.message, envelope.occurredAt),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.resume.requested":
        this.#projection = {
          ...current,
          threads: current.threads.map((thread) => {
            if (thread.threadId !== event.threadId) return thread;
            const { errorMessage: _previousError, usageLimit: _limit, ...rest } = thread;
            return { ...rest, status: "starting" as const, updatedAt: envelope.occurredAt };
          }),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.limit.resume.changed":
        this.#projection = {
          ...current,
          threads: current.threads.map((thread) =>
            thread.threadId === event.threadId && thread.usageLimit
              ? { ...thread, usageLimit: { ...thread.usageLimit, autoResume: event.autoResume } }
              : thread,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.move.changed":
        this.#projection = {
          ...setThreadMove(current, event.threadId, event.move),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.imported":
        this.#projection = { ...importChat(current, event.chat), lastSequence: envelope.sequence };
        break;
      case "thread.fork.resolved":
        this.#projection = {
          ...current,
          threads: current.threads.map((thread) =>
            thread.threadId === event.threadId ? { ...thread, forked: event.forked } : thread,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.provider-session.recorded":
        this.#projection = {
          ...current,
          threads: current.threads.map((thread) =>
            thread.threadId === event.threadId ? { ...thread, providerSessionId: event.providerSessionId } : thread,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.served-model.recorded":
        this.#projection = {
          ...current,
          threads: current.threads.map((thread) => {
            if (thread.threadId !== event.threadId) return thread;
            const { servedModel: _, ...rest } = thread;
            return event.servedModel ? { ...rest, servedModel: event.servedModel } : rest;
          }),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.message.appended":
        this.#projection = {
          ...current,
          messages: appendThreadMessage(current.messages ?? [], event.message, envelope.occurredAt),
          threads: touchThread(current.threads, event.message.threadId, envelope.occurredAt),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.activity.updated":
        this.#projection = {
          ...current,
          activities: upsertThreadActivity(current.activities ?? [], event.activity, envelope.occurredAt),
          threads: touchThread(current.threads, event.activity.threadId, envelope.occurredAt),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.request.requested":
        this.#projection = {
          ...current,
          requests: [
            ...(current.requests ?? []).filter((request) => request.requestId !== event.request.requestId),
            event.request,
          ],
          attention: [
            ...current.attention.filter((item) => item.id !== `thread-request:${event.request.requestId}`),
            {
              id: `thread-request:${event.request.requestId}`,
              kind: event.request.kind,
              title: event.request.kind === "approval" ? "Agent approval required" : "Agent input required",
            },
          ],
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.request.resolved":
        this.#projection = {
          ...current,
          requests: (current.requests ?? []).filter((request) => request.requestId !== event.requestId),
          attention: current.attention.filter((item) => item.id !== `thread-request:${event.requestId}`),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.respond.requested":
      case "thread.user-input.requested":
      case "thread.interrupt.requested":
      case "thread.stop.requested":
        this.#projection = { ...current, lastSequence: envelope.sequence };
        break;
      case "thread.renamed":
        this.#projection = {
          ...current,
          threads: current.threads.map((thread) =>
            thread.threadId === event.threadId ? withAgentName(thread, event.name, envelope.occurredAt) : thread,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.titled":
        this.#projection = {
          ...current,
          threads: current.threads.map((thread) =>
            thread.threadId === event.threadId ? { ...thread, chatTitle: event.title } : thread,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.suggestion.changed":
        this.#projection = {
          ...current,
          threads: current.threads.map((thread) =>
            thread.threadId === event.threadId ? withSuggestion(thread, event.suggestion) : thread,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "terminal.activity.changed":
        this.#projection = {
          ...current,
          terminals: current.terminals.map((terminal) =>
            terminal.terminalId === event.terminalId
              ? { ...terminal, activity: event.activity, updatedAt: envelope.occurredAt }
              : terminal,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "terminal.renamed":
        this.#projection = {
          ...current,
          terminals: current.terminals.map((terminal) =>
            terminal.terminalId === event.terminalId
              ? withAgentName(terminal, event.name, envelope.occurredAt)
              : terminal,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.send.requested": {
        const { permissionMode, reasoningEffort } = event;
        this.#projection = {
          ...current,
          threads: current.threads.map((thread) =>
            thread.threadId === event.threadId
              ? {
                  ...withSuggestion(thread, undefined),
                  ...(thread.status === "idle" ? { status: "working" as const, updatedAt: envelope.occurredAt } : {}),
                  ...(permissionMode ? { permissionMode } : {}),
                  ...(reasoningEffort ? { reasoningEffort } : {}),
                }
              : thread,
          ),
          lastSequence: envelope.sequence,
        };
        break;
      }
      case "thread.queued":
        this.#projection = {
          ...current,
          queuedMessages: [
            ...(current.queuedMessages ?? []).filter((queued) => queued.queueId !== event.message.queueId),
            { ...event.message, queuedAt: envelope.occurredAt },
          ],
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.checkpoint.recorded":
        this.#projection = {
          ...current,
          checkpoints: appendCheckpoint(current.checkpoints ?? [], {
            ...event.checkpoint,
            recordedAt: envelope.occurredAt,
          }),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.usage.recorded":
        this.#projection = {
          ...current,
          usage: upsertUsageRecord(current.usage ?? [], { ...event.record, recordedAt: envelope.occurredAt }),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.queue.removed":
        this.#projection = {
          ...current,
          queuedMessages: (current.queuedMessages ?? []).filter(
            (queued) => !(queued.threadId === event.threadId && queued.queueId === event.queueId),
          ),
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.queue.prioritized": {
        const queue = current.queuedMessages ?? [];
        const target = queue.find((queued) => queued.threadId === event.threadId && queued.queueId === event.queueId);
        this.#projection = {
          ...current,
          ...(target ? { queuedMessages: [target, ...queue.filter((queued) => queued !== target)] } : {}),
          lastSequence: envelope.sequence,
        };
        break;
      }
      case "thread.start.requested":
        this.#projection = {
          ...current,
          threads: [
            ...current.threads.filter((thread) => thread.threadId !== event.thread.threadId),
            { ...event.thread, createdAt: envelope.occurredAt, updatedAt: envelope.occurredAt },
          ],
          lastSequence: envelope.sequence,
        };
        break;
      case "thread.status.changed":
        this.#projection = {
          ...current,
          ...(current.activities
            ? { activities: finishTurnActivities(current.activities, event, envelope.occurredAt) }
            : {}),
          turns: recordTurnStatus(current.turns ?? [], event, envelope.occurredAt),
          threads: current.threads.map((thread) => {
            if (thread.threadId !== event.threadId) return thread;
            const { usageLimit: previousLimit, ...rest } = thread;
            // Matches the server: a limit stop lasts until the agent runs again.
            const ended = event.status === "failed" || event.status === "stopped";
            const usageLimit = event.usageLimit
              ? { ...event.usageLimit, ...(previousLimit?.autoResume ? { autoResume: true } : {}) }
              : ended && !event.errorMessage
                ? previousLimit
                : undefined;
            return {
              ...rest,
              status: event.status,
              updatedAt: envelope.occurredAt,
              ...(event.turnId ? { activeTurnId: event.turnId } : {}),
              ...(event.capabilities ? { capabilities: event.capabilities } : {}),
              ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
              ...(usageLimit ? { usageLimit } : {}),
            };
          }),
          lastSequence: envelope.sequence,
        };
        break;
      case "session.deleted":
        this.#projection = {
          ...removeSession(current, event.terminalIds, event.threadIds),
          lastSequence: envelope.sequence,
        };
        break;
      case "browser.updated":
        this.#projection = {
          ...current,
          browserTabs: [...current.browserTabs.filter((tab) => tab.browserTabId !== event.tab.browserTabId), event.tab],
          lastSequence: envelope.sequence,
        };
        break;
      case "browser.closed":
        this.#projection = {
          ...current,
          browserTabs: current.browserTabs.filter((tab) => tab.browserTabId !== event.browserTabId),
          lastSequence: envelope.sequence,
        };
        break;
      case "devserver.detected":
        this.#projection = {
          ...current,
          devServers: upsertDevServer(current.devServers ?? [], {
            ...event.devServer,
            detectedAt: envelope.occurredAt,
          }),
          lastSequence: envelope.sequence,
        };
        break;
      case "devserver.stopped":
        this.#projection = {
          ...current,
          devServers: removeDevServer(current.devServers ?? [], event.terminalId, event.port),
          lastSequence: envelope.sequence,
        };
        break;
      default:
        // Events this store cannot fold locally still change the server projection, so ask for a
        // fresh copy instead of leaving lastSequence behind until an unrelated event arrives.
        return "gap";
    }

    if (this.#projection && this.#projection !== current) {
      const next = this.#projection;
      const needsContexts =
        next.projects !== current.projects ||
        next.worktrees !== current.worktrees ||
        next.terminals !== current.terminals ||
        (next.threads !== current.threads &&
          event.type !== "thread.message.appended" &&
          event.type !== "thread.activity.updated");
      const needsPruneDevServers =
        next.devServers !== undefined &&
        (next.devServers !== current.devServers ||
          next.terminals !== current.terminals ||
          next.worktrees !== current.worktrees);
      if (needsContexts || needsPruneDevServers) {
        this.#projection = {
          ...next,
          ...(needsContexts ? { projectContexts: deriveSharedProjectContexts(next) } : {}),
          ...(needsPruneDevServers ? { devServers: pruneDevServers(next) } : {}),
        };
      }
    }

    return "applied";
  }

  subscribe(listener: ProjectionListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #publish(change: ProjectionChange): void {
    if (this.#projection === undefined) return;
    for (const listener of this.#listeners) listener(this.#projection, change);
  }
}

/** A terminal whose process ended is doing nothing, whatever its output said last. */
function withoutStaleActivity<T extends { status: string; activity?: unknown }>(terminal: T): T {
  if (terminal.status === "running" || terminal.activity === undefined) return terminal;
  const { activity: _activity, ...rest } = terminal;
  return rest as T;
}
