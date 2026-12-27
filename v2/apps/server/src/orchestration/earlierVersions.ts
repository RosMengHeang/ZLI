/**
 * The events that versions up to 0.1.24, which read only `projection_state`, replay to the chats a full snapshot
 * would show them. A stop leaves these for such a version to replay; any other event makes it write the snapshot.
 *
 * Those versions refuse to open the database over a value they do not know, such as a newer provider in
 * `terminal.create.requested`, and skip whole types added since, so a chat that came with `thread.imported` would be
 * missing. earlierVersions.test.ts checks this list against 0.1.24's own schemas and projection.
 */
export const REPLAYED_BY_EARLIER_VERSIONS = [
  "project.registered",
  "project.renamed",
  "project.git.changed",
  "worktree.create.requested",
  "worktree.imported",
  "worktree.status.changed",
  "worktree.branch.changed",
  "worktree.archive.requested",
  "worktree.archived",
  "worktree.remove.requested",
  "worktree.removed",
  "thread.start.requested",
  "thread.message.appended",
  "thread.activity.updated",
  "thread.status.changed",
  "thread.usage.recorded",
  "thread.checkpoint.recorded",
  "thread.send.requested",
  "thread.queued",
  "thread.queue.removed",
  "thread.queue.prioritized",
  "thread.a2a.delivered",
  "thread.interrupt.requested",
  "thread.stop.requested",
  "thread.titled",
  "thread.renamed",
  "thread.provider-session.recorded",
  "thread.request.requested",
  "thread.request.resolved",
  "thread.respond.requested",
  "thread.resume.requested",
  "session.deleted",
  "terminal.activity.changed",
  "terminal.status.changed",
  "review.refresh.requested",
  "review.updated",
  "devserver.detected",
  "devserver.stopped",
] as const;

/** Newer than those versions, which skip them. Each only sets a field they neither show nor act on. */
export const SKIPPED_BY_EARLIER_VERSIONS = [
  "thread.served-model.recorded",
  "thread.suggestion.changed",
  "thread.fork.resolved",
] as const;
