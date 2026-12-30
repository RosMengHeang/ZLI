import { isCompactionRequest } from "./compaction.js";
import type { RuntimeEvent } from "./events.js";
import { finishTurnActivities, type RuntimeProjection, recordTurnStatus } from "./projections.js";
import { withSuggestion } from "./provider.js";

/** Events the runtime and its clients fold with `foldSharedEvent`, so the two cannot come apart. */
const SHARED_EVENT_TYPES = [
  "worktree.removed",
  "worktree.archived",
  "thread.status.changed",
  "thread.send.requested",
  "thread.interrupt.requested",
  "thread.stop.requested",
  "diagnostics.bundle.created",
  "diagnostics.bundle.failed",
  "legacy.scan.completed",
  "legacy.scan.requested",
  "legacy.import.requested",
  "legacy.import.completed",
  "legacy.rollback.requested",
  "legacy.rollback.completed",
  "legacy.operation.failed",
  "worktree.setup.changed",
  "worktree.setup.responded",
  "project.setup.trusted",
] as const satisfies readonly RuntimeEvent["type"][];

export type SharedEvent = Extract<RuntimeEvent, { type: (typeof SHARED_EVENT_TYPES)[number] }>;

export function isSharedEvent(event: RuntimeEvent): event is SharedEvent {
  return (SHARED_EVENT_TYPES as readonly string[]).includes(event.type);
}

/** The projection after one event. The caller sets `lastSequence`. `at` is when the event was recorded. */
export function foldSharedEvent(projection: RuntimeProjection, event: SharedEvent, at: string): RuntimeProjection {
  switch (event.type) {
    case "worktree.removed":
    case "worktree.archived":
      return {
        ...projection,
        worktrees: projection.worktrees.filter((worktree) => worktree.worktreeId !== event.worktreeId),
        ...(projection.worktreeSetups
          ? { worktreeSetups: projection.worktreeSetups.filter((setup) => setup.worktreeId !== event.worktreeId) }
          : {}),
      };
    case "thread.status.changed":
      return {
        ...projection,
        ...(projection.activities ? { activities: finishTurnActivities(projection.activities, event, at) } : {}),
        turns: recordTurnStatus(projection.turns ?? [], event, at),
        threads: projection.threads.map((thread) => {
          if (thread.threadId !== event.threadId) return thread;
          const { errorMessage: _previousError, usageLimit: previousLimit, failedAt: _failedAt, ...rest } = thread;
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
            updatedAt: at,
            ...(event.turnId ? { activeTurnId: event.turnId } : {}),
            ...(event.capabilities ? { capabilities: event.capabilities } : {}),
            ...(event.errorMessage
              ? { errorMessage: event.errorMessage }
              : keepPreviousError && thread.errorMessage
                ? { errorMessage: thread.errorMessage }
                : {}),
            ...(event.status === "failed" || event.crashed ? { failedAt: at } : {}),
            ...(usageLimit ? { usageLimit } : {}),
          };
        }),
      };
    case "thread.send.requested": {
      const { permissionMode, reasoningEffort } = event;
      return {
        ...projection,
        threads: projection.threads.map((thread) => {
          if (thread.threadId !== event.threadId) return thread;
          // A send is the person going on, so an earlier Stop no longer holds.
          const { stopRequested: _, compactSent: __, ...rest } = thread;
          const compact = !event.fromThreadId && isCompactionRequest({ role: "user", text: event.text });
          // Working from the moment a message is accepted, so a second message queues instead of racing it.
          return {
            ...withSuggestion(rest, undefined),
            // Compacting is housekeeping, so it does not make the chat recent.
            ...(thread.status === "idle" ? { status: "working" as const, ...(compact ? {} : { updatedAt: at }) } : {}),
            ...(compact ? { compactSent: true as const } : {}),
            ...(permissionMode ? { permissionMode } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
          };
        }),
      };
    }
    case "thread.interrupt.requested":
    case "thread.stop.requested":
      // A steer cuts the turn short only to send the steered message next: the work goes on.
      if (event.type === "thread.interrupt.requested" && event.steer) return projection;
      // Kept in the projection, not only in memory, so a restart does not pick up work the person stopped.
      return {
        ...projection,
        threads: projection.threads.map((thread) =>
          thread.threadId === event.threadId ? { ...thread, stopRequested: true as const } : thread,
        ),
      };
    case "diagnostics.bundle.created":
      return {
        ...projection,
        diagnostics: { lastBundle: event.bundle },
      };
    case "diagnostics.bundle.failed":
      return {
        ...projection,
        diagnostics: { ...(projection.diagnostics ?? {}), lastError: event.message },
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
      };
    case "legacy.scan.requested":
      return {
        ...projection,
        legacyImport: {
          ...(projection.legacyImport ?? { importedProjectIds: [], importedWorktreeIds: [] }),
          status: "scanning",
          batchId: event.batchId,
        },
      };
    case "legacy.import.requested":
      return {
        ...projection,
        legacyImport: {
          ...(projection.legacyImport ?? { importedProjectIds: [], importedWorktreeIds: [] }),
          status: "importing",
          batchId: event.batchId,
        },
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
      };
    case "legacy.rollback.requested":
      return {
        ...projection,
        legacyImport: {
          ...(projection.legacyImport ?? { importedProjectIds: [], importedWorktreeIds: [] }),
          status: "importing",
          batchId: event.batchId,
        },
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
      };
    case "worktree.setup.changed":
      return {
        ...projection,
        worktreeSetups: [
          ...(projection.worktreeSetups ?? []).filter((setup) => setup.worktreeId !== event.setup.worktreeId),
          event.setup,
        ],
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
      };
    case "project.setup.trusted":
      return {
        ...projection,
        setupTrust: [
          ...(projection.setupTrust ?? []).filter(
            (trust) => trust.projectId !== event.projectId || trust.commandsHash !== event.commandsHash,
          ),
          { projectId: event.projectId, commandsHash: event.commandsHash, trustedAt: at },
        ],
      };
  }
}
