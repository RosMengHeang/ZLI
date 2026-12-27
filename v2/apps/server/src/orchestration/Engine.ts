import { createHash, randomUUID } from "node:crypto";
import {
  type EnvironmentDescriptor,
  EventId,
  ProjectRegisterResult,
  RpcRequest,
  type RuntimeCommand,
  RuntimeEvent,
  RuntimeEventEnvelope,
  type RuntimeProjection,
  type ThreadActivityProjection,
  type ThreadHistoryResult,
  type ThreadId,
  type ThreadMessageProjection,
  type ThreadStepsResult,
} from "@zli-v2/contracts";
import * as Effect from "effect/Effect";

import { type Database, MESSAGE_ARCHIVE_MIGRATION } from "../db/Database.js";
import { ParkedSteps } from "../db/ParkedSteps.js";
import { ProjectionEntries } from "../db/ProjectionEntries.js";
import { packJson, type StoredJson, unpackJson } from "../db/storedJson.js";
import { type LogCorrelation, StructuredLogger } from "../diagnostics/StructuredLogger.js";
import { DomainError, decide } from "./decider.js";
import { REPLAYED_BY_EARLIER_VERSIONS, SKIPPED_BY_EARLIER_VERSIONS } from "./earlierVersions.js";
import { type HistoryRequest, MessageHistory } from "./MessageHistory.js";
import { createEmptyProjection, projectEvent } from "./projector.js";
import { type NamedReactor, type Reactor, type ReactorContext, ReactorRunner } from "./ReactorRunner.js";

export type CommandReceipt = {
  commandId: string;
  status: "accepted" | "rejected";
  firstSequence: number | null;
  lastSequence: number | null;
  eventTypes: string[];
  result?: { projectId: string };
  error?: { code: string; message: string };
};

export type ProjectEvent = (projection: RuntimeProjection, event: RuntimeEventEnvelope) => RuntimeProjection;

/**
 * The stored projection is written after this many events or this much time rather than on every commit.
 * Events committed since then are replayed when it is loaded. Per-thread entries are written only when
 * they changed, see ProjectionEntries.
 */
const SNAPSHOT_EVERY_EVENTS = 100;
const SNAPSHOT_EVERY_MS = 2_000;
/**
 * How often the whole projection is also written in the format earlier versions read (`projection_state`, every
 * list inline). An earlier version opened on this database loads that snapshot and replays the plain-text
 * events after it, so it shows every chat. It is also written when the runtime stops, unless that version can
 * replay what is new. Writing it holds up every chat and terminal for as long as the whole history takes to
 * serialize, and nothing in this version reads it while `projection_snapshot` is as new, so it is written seldom.
 */
const FULL_SNAPSHOT_EVERY_MS = 6 * 60 * 60_000;
/**
 * How far behind the full snapshot may be when the runtime stops. An earlier version replays that many events when
 * it opens the database, which takes it about 4 ms each on a large account, and the log keeps them as plain text.
 */
const FULL_SNAPSHOT_MAX_BEHIND = 1_000;
/** How many log entries one compression batch looks through, so finding the next long ones never takes long. */
const SCAN_EVENTS = 5_000;
/** The newest events stay plain text: support bundles and reconnecting clients of any version read them. */
const RECENT_PLAIN_EVENTS = 1_000;

export type EngineOptions = {
  database: Database;
  environment: EnvironmentDescriptor;
  logger?: StructuredLogger;
  projectEvent?: ProjectEvent;
  reactors?: readonly (NamedReactor | Reactor)[];
  /** How many of the newest events compression leaves as plain text. Tests set it lower. */
  recentPlainEvents?: number;
  /** How many events a stop may leave for an earlier version to replay. Tests set it lower. */
  fullSnapshotMaxBehind?: number;
};

export class StoredEventCompatibilityError extends Error {
  constructor(
    readonly sequence: number,
    cause: unknown,
  ) {
    super(`Stored event at sequence ${sequence} is incompatible with the current protocol.`, {
      cause,
    });
    this.name = "StoredEventCompatibilityError";
  }
}

const KNOWN_EVENT_TYPES = new Set<string>(RuntimeEvent.options.map((option) => option.shape.type.value));

/**
 * A stored envelope whose event type this build does not know, as a placeholder that keeps its place in the
 * sequence. Anything else that fails to parse stays an error.
 */
function unknownEventPlaceholder(json: string): RuntimeEventEnvelope | undefined {
  try {
    const stored = JSON.parse(json) as { event?: { type?: unknown } };
    const type = stored?.event?.type;
    if (typeof type !== "string" || KNOWN_EVENT_TYPES.has(type)) return undefined;
    const placeholder = RuntimeEventEnvelope.safeParse({
      ...stored,
      event: { type: "runtime.event.unknown", originalType: type.slice(0, 200) },
    });
    return placeholder.success ? placeholder.data : undefined;
  } catch {
    return undefined;
  }
}

export class Engine {
  private readonly skippedEventTypes = new Set<string>();
  readonly database: Database;
  private readonly environment: EnvironmentDescriptor;
  private readonly applyEvent: ProjectEvent;
  private readonly reactorRunner: ReactorRunner;
  private readonly logger: StructuredLogger;
  private readonly listeners = new Set<(event: RuntimeEventEnvelope) => void>();
  private commandQueue: Promise<void> = Promise.resolve();
  private reactorTasks = new Set<Promise<void>>();
  /** The engine is the only writer of the projection, so the latest one is kept in memory. */
  private current: RuntimeProjection | undefined;
  private snapshotSequence = 0;
  private snapshotAt = 0;
  /** The last sequence written to `projection_state`, the snapshot earlier versions read. */
  private fullSnapshotSequence = 0;
  private fullSnapshotAt = 0;
  private readonly entries: ProjectionEntries;
  private readonly parked: ParkedSteps;
  /** The projection the running transaction saves, if it saves one. */
  private saving: RuntimeProjection | undefined;
  private readonly messageHistory: MessageHistory;
  private readonly recentPlainEvents: number;
  private readonly fullSnapshotMaxBehind: number;

  constructor(options: EngineOptions) {
    this.database = options.database;
    this.entries = new ProjectionEntries(options.database);
    this.parked = new ParkedSteps(options.database);
    this.messageHistory = new MessageHistory(
      options.database,
      (messageId) => this.entries.messageOrdinal(messageId),
      (message, detail) => this.logger.record("info", message, {}, detail),
    );
    this.recentPlainEvents = options.recentPlainEvents ?? RECENT_PLAIN_EVENTS;
    this.fullSnapshotMaxBehind = options.fullSnapshotMaxBehind ?? FULL_SNAPSHOT_MAX_BEHIND;
    this.environment = options.environment;
    this.logger = options.logger ?? new StructuredLogger();
    this.applyEvent = options.projectEvent ?? projectEvent;
    this.reactorRunner = new ReactorRunner(
      (options.reactors ?? []).map((reactor, index) =>
        typeof reactor === "function" ? { name: `reactor-${index + 1}`, run: reactor } : reactor,
      ),
    );
  }

  dispatch(request: RpcRequest): Effect.Effect<CommandReceipt, Error> {
    return Effect.tryPromise({
      try: () => this.dispatchPromise(request),
      catch: toError,
    });
  }

  /** Promise interop for existing async boundaries; new orchestration code should compose dispatch(). */
  dispatchPromise(request: RpcRequest): Promise<CommandReceipt> {
    const parsed = RpcRequest.parse(request);
    const operation = this.commandQueue.then(() => this.dispatchSerialized(parsed));
    this.commandQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  eventsAfter(sequence: number): Promise<RuntimeEventEnvelope[]> {
    return this.commandQueue.then(() => this.readEventsAfter(sequence));
  }

  /**
   * Every stored event of the given types, oldest first. Reactors that recover intents after a restart use
   * this instead of eventsAfter(0), which would read and parse the whole log into memory.
   */
  eventsOfTypes(types: readonly string[]): Promise<RuntimeEventEnvelope[]> {
    return this.commandQueue.then(() => this.readEventsOfTypes(types));
  }

  /**
   * Deletes log entries older than `before` that the stored snapshot already includes, and command receipts
   * no remaining event points to. Event types in `keep` stay, because reactors read them back after a
   * restart. Once trimmed, the log no longer starts at 1, so a full replay keeps the stored snapshot instead.
   */
  trimHistory(before: Date, keep: readonly string[]): Promise<{ events: number; receipts: number }> {
    const operation = this.commandQueue.then(() => {
      const projection = this.current;
      // Events after the stored snapshot are still needed to rebuild it on the next start, by this version
      // or an earlier one, so the snapshot both read is written first.
      if (projection && projection.lastSequence !== this.fullSnapshotSequence) {
        this.transact(() => this.saveProjection(projection, true));
      }
      const cutoff = before.toISOString();
      const keepList = keep.length > 0 ? `AND event_type NOT IN (${keep.map(() => "?").join(", ")})` : "";
      const removed = this.transact(() => {
        // The newest event always stays: the next sequence number is counted from it.
        const events = this.database.raw
          .prepare(
            `DELETE FROM events WHERE occurred_at < ? AND sequence <= ? AND sequence < (SELECT MAX(sequence) FROM events) ${keepList}`,
          )
          .run(cutoff, this.fullSnapshotSequence, ...keep).changes;
        const receipts = this.database.raw
          .prepare(
            "DELETE FROM commands WHERE created_at < ? AND command_id NOT IN (SELECT command_id FROM events WHERE command_id IS NOT NULL)",
          )
          .run(cutoff).changes;
        return { events: Number(events), receipts: Number(receipts) };
      });
      if (removed.events + removed.receipts > 0) this.database.reclaimSpace();
      return removed;
    });
    this.commandQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /**
   * Deflates up to `limit` long log entries after `after`, looking at no more than SCAN_EVENTS of them. Returns
   * how many it rewrote, the bytes it saved, and where the next call continues, undefined at the end. Events are
   * written as plain text, and only those an earlier version never reads are compressed: the ones the full
   * snapshot already includes, except the newest ones and the types in `keep`, which reactors of every version
   * read back after a restart.
   */
  compressStoredEvents(
    limit: number,
    keep: readonly string[] = [],
    after = 0,
  ): Promise<{ rewritten: number; savedBytes: number; next: number | undefined }> {
    const operation = this.commandQueue.then(() =>
      this.transact(() => {
        const last = Math.min(this.fullSnapshotSequence, this.latestSequence() - this.recentPlainEvents);
        const until = Math.min(last, after + SCAN_EVENTS);
        const keepList = keep.length > 0 ? `AND event_type NOT IN (${keep.map(() => "?").join(", ")})` : "";
        const rows = this.database.raw
          .prepare(
            `SELECT sequence, event_json FROM events WHERE typeof(event_json) = 'text' AND length(event_json) >= 512 AND sequence > ? AND sequence <= ? ${keepList} ORDER BY sequence LIMIT ?`,
          )
          .all(after, until, ...keep, limit) as Array<{ sequence: number; event_json: string }>;
        const update = this.database.raw.prepare("UPDATE events SET event_json = ? WHERE sequence = ?");
        let savedBytes = 0;
        for (const row of rows) {
          const packed = packJson(row.event_json);
          savedBytes +=
            Buffer.byteLength(row.event_json) - (typeof packed === "string" ? packed.length : packed.byteLength);
          update.run(packed, row.sequence);
        }
        const reached = rows.length < limit ? until : (rows.at(-1)?.sequence ?? until);
        return { rewritten: rows.length, savedBytes, next: reached < last ? reached : undefined };
      }),
    );
    this.commandQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /** The projection without the steps of parked chats, which `projectionJson` and `threadSteps` read. */
  projection(): Promise<RuntimeProjection> {
    return this.commandQueue.then(() => this.readProjection());
  }

  /**
   * The projection, and the chats whose steps it leaves out, as of the same event: the parked ones, and those
   * `quiet` picks among the rest, which are still in memory here.
   */
  projectionAndParked(
    quiet: (projection: RuntimeProjection) => readonly string[] = () => [],
  ): Promise<{ projection: RuntimeProjection; parkedThreads: ThreadId[] }> {
    return this.commandQueue.then(() => {
      const projection = this.readProjection();
      const picked = new Set(quiet(projection));
      const parkedThreads = projection.threads
        .map((thread) => thread.threadId)
        .filter((threadId) => this.parked.has(threadId) || picked.has(threadId));
      if (picked.size === 0) return { projection, parkedThreads };
      const activities = (projection.activities ?? []).filter((step) => !picked.has(step.threadId));
      return { projection: { ...projection, activities }, parkedThreads };
    });
  }

  /** The whole projection as JSON, every chat's steps included, for readers that expect all of it. */
  projectionJson(extra: Partial<RuntimeProjection> = {}): Promise<{ json: string; lastSequence: number }> {
    return this.commandQueue.then(() => {
      const projection = { ...this.readProjection(), ...extra };
      return { json: this.wholeJson(projection), lastSequence: projection.lastSequence };
    });
  }

  /**
   * These chats' steps as of `sequence`, read from disk for parked chats without bringing them back to memory.
   * `deliver` runs before anything else commits, so what it sends is level with the events sent so far.
   */
  threadSteps(threadIds: readonly string[], deliver?: (steps: ThreadStepsResult) => void): Promise<ThreadStepsResult> {
    return this.commandQueue.then(() => {
      const projection = this.readProjection();
      const wanted = new Set(threadIds);
      const activities = this.parkedThreads(projection)
        .filter((threadId) => wanted.has(threadId))
        .flatMap((threadId) => JSON.parse(`[${this.parked.json(threadId)}]`) as ThreadActivityProjection[]);
      for (const step of projection.activities ?? []) if (wanted.has(step.threadId)) activities.push(step);
      const steps = { sequence: projection.lastSequence, activities };
      deliver?.(steps);
      return steps;
    });
  }

  /**
   * Leaves the steps of the chats `choose` picks on disk and drops them from memory. Returns how many steps went.
   * The steps are saved first, then recorded as parked in a transaction of its own, so a stop at any point
   * leaves them either loaded as before or parked, never missing.
   */
  parkSteps(choose: (projection: RuntimeProjection) => readonly string[]): Promise<number> {
    const operation = this.commandQueue.then(() => {
      const projection = this.readProjection();
      const chosen = new Set(choose(projection));
      if (chosen.size === 0) return 0;
      if (projection.lastSequence !== this.snapshotSequence || !this.entries.stepsSaved(projection))
        this.transact(() => this.saveProjection(projection));
      if (!this.entries.stepsSaved(projection)) return 0;
      const ranges = this.entries.stepRanges(chosen);
      this.database.transaction(() => this.parked.storeParked(projection.lastSequence, ranges));
      this.parked.parked(ranges);
      const slim = this.entries.forgetSteps(projection, chosen);
      this.current = slim;
      return (projection.activities?.length ?? 0) - (slim.activities?.length ?? 0);
    });
    this.commandQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /** Brings parked chats' steps back, for a change that builds on them. */
  private unpark(projection: RuntimeProjection, threadIds: readonly (string | undefined)[]): RuntimeProjection {
    const parked = threadIds.filter((id): id is string => id !== undefined && this.parked.has(id));
    if (parked.length === 0) return projection;
    const steps = parked.flatMap((threadId) => this.parked.read(threadId));
    const whole = this.entries.restoreSteps(projection, steps);
    for (const threadId of parked) this.parked.release(threadId);
    return whole;
  }

  /** Parked chats, without ones deleted since the last save, whose stored steps go with the next one. */
  private parkedThreads(projection: RuntimeProjection): ThreadId[] {
    return projection.threads.map((thread) => thread.threadId).filter((threadId) => this.parked.has(threadId));
  }

  private wholeJson(projection: RuntimeProjection): string {
    const parked = this.parkedThreads(projection);
    if (parked.length === 0) return JSON.stringify(projection);
    const { activities, ...rest } = projection;
    const steps = parked.map((threadId) => this.parked.json(threadId));
    for (const step of activities ?? []) steps.push(JSON.stringify(step));
    return `${JSON.stringify(rest).slice(0, -1)},"activities":[${steps.join(",")}]}`;
  }

  /**
   * Messages older than the projection keeps, oldest first (see `thread.history`). The snapshot is written
   * first, since a message leaves the projection before the snapshot that archives it is stored.
   */
  async history(request: HistoryRequest): Promise<ThreadHistoryResult> {
    const saved = this.commandQueue.then(() => {
      const projection = this.readProjection();
      if (projection.lastSequence !== this.snapshotSequence) this.transact(() => this.saveProjection(projection));
    });
    this.commandQueue = saved.then(
      () => undefined,
      () => undefined,
    );
    await saved;
    for (const threadId of new Set(request.threadIds)) await this.messageHistory.recover(threadId, () => this.current);
    return this.commandQueue.then(() => this.messageHistory.read(this.readProjection(), request));
  }

  /**
   * Stores the older messages of a chat that is arriving from another machine, before its import. What the
   * import then adds reads as newer. Doing it again replaces the same rows.
   */
  async archiveMessages(messages: readonly ThreadMessageProjection[]): Promise<void> {
    if (messages.length === 0) return;
    const operation = this.commandQueue.then(() => {
      const projection = this.readProjection();
      this.transact(() => {
        // Messages said since the last snapshot are numbered first, so they stay ahead of the arriving ones.
        if (projection.lastSequence !== this.snapshotSequence) this.saveProjection(projection);
      });
      this.transact(() => this.entries.archive(messages));
    });
    this.commandQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    await operation;
  }

  receipt(commandId: string): Promise<CommandReceipt | undefined> {
    return this.commandQueue.then(() => this.readReceipt(commandId));
  }

  subscribe(listener: (event: RuntimeEventEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async rebuildProjection(): Promise<void> {
    const operation = this.commandQueue.then(() => {
      const events = this.readEventsAfter(0);
      let projection = createEmptyProjection(this.environment);
      for (const event of events) {
        projection = this.applyEvent(projection, event);
      }
      this.parked.reset();
      this.transact(() => {
        this.saveProjection(projection, true);
      });
      this.current = projection;
      return undefined;
    });
    this.commandQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    await operation;
  }

  /**
   * Writes the in-memory projection if events were committed since it was last stored. Called when the runtime
   * stops. The whole projection is written too, for an earlier version opened next, unless that version can replay
   * the few events since it was last written: serializing every chat's history holds up quitting.
   */
  async flushProjection(): Promise<void> {
    const operation = this.commandQueue.then(() => {
      const projection = this.current;
      if (!projection || projection.lastSequence === this.fullSnapshotSequence) return;
      const full = !this.earlierVersionsCanReplay(projection);
      if (!full && projection.lastSequence === this.snapshotSequence) return;
      this.transact(() => {
        this.saveProjection(projection, full);
      });
    });
    this.commandQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    await operation;
  }

  /** Whether an earlier version shows the same chats from the last full snapshot and the events after it. */
  private earlierVersionsCanReplay(projection: RuntimeProjection): boolean {
    if (this.fullSnapshotSequence === 0) return false;
    if (projection.lastSequence - this.fullSnapshotSequence > this.fullSnapshotMaxBehind) return false;
    const replayed = [...REPLAYED_BY_EARLIER_VERSIONS, ...SKIPPED_BY_EARLIER_VERSIONS];
    const other = this.database.raw
      .prepare(
        `SELECT 1 FROM events WHERE sequence > ? AND event_type NOT IN (${replayed.map(() => "?").join(", ")}) LIMIT 1`,
      )
      .get(this.fullSnapshotSequence, ...replayed);
    return other === undefined && !this.turnEndClosedSteps(projection);
  }

  /**
   * Whether a turn that ended since the last full snapshot left steps running, which its end then closed. Earlier
   * versions do not close them, and would show them running for good.
   */
  private turnEndClosedSteps(projection: RuntimeProjection): boolean {
    const rows = this.database.raw
      .prepare("SELECT event_json FROM events WHERE sequence > ? AND event_type = 'thread.status.changed'")
      .all(this.fullSnapshotSequence) as Array<{ event_json: StoredJson }>;
    const ends = new Map<string, Set<string>>();
    for (const row of rows) {
      const { event, occurredAt } = JSON.parse(unpackJson(row.event_json)) as RuntimeEventEnvelope;
      if (event.type !== "thread.status.changed" || !["idle", "failed", "stopped"].includes(event.status)) continue;
      ends.set(event.threadId, (ends.get(event.threadId) ?? new Set()).add(occurredAt));
    }
    // A step closed this way ends at the moment the turn did.
    const closed = (step: ThreadActivityProjection) =>
      step.completedAt !== undefined && ends.get(step.threadId)?.has(step.completedAt) === true;
    return (
      (projection.activities ?? []).some(closed) ||
      this.parkedThreads(projection).some(
        (threadId) =>
          ends.has(threadId) &&
          (JSON.parse(`[${this.parked.json(threadId)}]`) as ThreadActivityProjection[]).some(closed),
      )
    );
  }

  async waitForReactors(): Promise<void> {
    while (this.reactorTasks.size > 0) {
      await Promise.all([...this.reactorTasks]);
    }
  }

  private async dispatchSerialized(request: RpcRequest): Promise<CommandReceipt> {
    this.logger.record("info", "runtime command received", commandCorrelation(request, this.environment.environmentId));
    const intentHash = hashIntent(request.command);
    const existing = this.readReceiptRow(request.commandId);
    if (existing) {
      const storedIntentHash = this.readIntentHash(request.commandId);
      if (storedIntentHash !== intentHash) {
        return {
          commandId: request.commandId,
          status: "rejected",
          firstSequence: null,
          lastSequence: null,
          eventTypes: [],
          error: {
            code: "command_id_conflict",
            message: "The command id has already been used for a different intent.",
          },
        };
      }
      return existing;
    }

    const projection = this.unpark(this.readProjection(), stepsNeeded(request.command));
    this.current = projection;
    try {
      const decisions = decide(projection, request.command);
      const committed = this.commitAccepted(request, intentHash, projection, decisions);
      this.publish(committed.events);
      this.scheduleReactors(committed.events, committed.projection);
      this.logger.record(
        "info",
        "runtime command accepted",
        commandCorrelation(request, this.environment.environmentId),
        {
          eventCount: committed.events.length,
        },
      );
      return committed.receipt;
    } catch (error) {
      if (!(error instanceof DomainError)) {
        throw error;
      }
      const receipt: CommandReceipt = {
        commandId: request.commandId,
        status: "rejected",
        firstSequence: null,
        lastSequence: null,
        eventTypes: [],
        error: { code: error.code, message: error.message },
      };
      this.transact(() => {
        this.insertReceipt(receipt, intentHash);
      });
      this.logger.record(
        "warn",
        "runtime command rejected",
        commandCorrelation(request, this.environment.environmentId),
        { code: error.code },
      );
      return receipt;
    }
  }

  private commitAccepted(
    request: RpcRequest,
    intentHash: string,
    projection: RuntimeProjection,
    decisions: ReturnType<typeof decide>,
  ): { receipt: CommandReceipt; events: RuntimeEventEnvelope[]; projection: RuntimeProjection } {
    let nextProjection = projection;
    let nextSequence = this.latestSequence();
    const events: RuntimeEventEnvelope[] = [];

    for (const decision of decisions) {
      nextSequence += 1;
      const event = RuntimeEvent.parse(decision);
      const envelope: RuntimeEventEnvelope = {
        protocolVersion: 1,
        sequence: nextSequence,
        eventId: EventId.parse(randomUUID()),
        occurredAt: new Date().toISOString(),
        event,
      };
      nextProjection = this.applyEvent(nextProjection, envelope);
      events.push(envelope);
    }

    const firstSequence = events[0]?.sequence ?? null;
    const lastSequence = events.at(-1)?.sequence ?? null;
    const firstEvent = events[0]?.event;
    const result =
      firstEvent?.type === "project.registered"
        ? ProjectRegisterResult.parse({ projectId: firstEvent.project.projectId })
        : undefined;
    const receipt: CommandReceipt = {
      commandId: request.commandId,
      status: "accepted",
      firstSequence,
      lastSequence,
      eventTypes: events.map((event) => event.event.type),
      ...(result ? { result } : {}),
    };

    this.transact(() => {
      this.insertReceipt(receipt, intentHash);
      for (const event of events) {
        this.database.execute(
          "INSERT INTO events (sequence, event_id, command_id, event_type, event_version, event_json, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [
            event.sequence,
            event.eventId,
            request.commandId,
            event.event.type,
            1,
            JSON.stringify(event),
            event.occurredAt,
          ],
        );
      }
      if (this.snapshotDue(nextProjection)) this.saveProjection(nextProjection);
    });
    this.current = nextProjection;

    return { receipt, events, projection: nextProjection };
  }

  private scheduleReactors(events: RuntimeEventEnvelope[], projection: RuntimeProjection): void {
    const task = this.runReactors({ events, projection });
    this.reactorTasks.add(task);
    void task.then(
      () => this.reactorTasks.delete(task),
      () => this.reactorTasks.delete(task),
    );
  }

  private async runReactors(context: ReactorContext): Promise<void> {
    const failures = await this.reactorRunner.run(context);
    for (const failure of failures) {
      await this.appendReactorFailure(failure.name, errorMessage(failure.error));
    }
  }

  private async appendReactorFailure(reactor: string, message: string): Promise<void> {
    const operation = this.commandQueue.then(() => {
      const projection = this.readProjection();
      const sequence = this.latestSequence() + 1;
      const event: RuntimeEventEnvelope = {
        protocolVersion: 1,
        sequence,
        eventId: EventId.parse(randomUUID()),
        occurredAt: new Date().toISOString(),
        event: { type: "runtime.reactor.failed", reactor, message },
      };
      const nextProjection = this.applyEvent(projection, event);
      this.transact(() => {
        this.database.execute(
          "INSERT INTO events (sequence, event_id, command_id, event_type, event_version, event_json, occurred_at) VALUES (?, ?, NULL, ?, ?, ?, ?)",
          [sequence, event.eventId, event.event.type, 1, JSON.stringify(event), event.occurredAt],
        );
        if (this.snapshotDue(nextProjection)) this.saveProjection(nextProjection);
      });
      this.current = nextProjection;
      this.publish([event]);
    });
    this.commandQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    await operation;
  }

  private readProjection(): RuntimeProjection {
    if (this.current) return this.current;
    const rebuilt = this.rebuildIfRequested();
    if (rebuilt) {
      this.current = rebuilt;
      this.noteHistoryGaps(rebuilt);
      return rebuilt;
    }
    const full = this.database.raw.prepare("SELECT revision FROM projection_state WHERE projection_id = 1").get() as
      | { revision: number }
      | undefined;
    const lean = this.database.raw.prepare("SELECT revision FROM projection_snapshot WHERE snapshot_id = 1").get() as
      | { revision: number }
      | undefined;
    // The full one is newer only after an earlier version ran on this database. Its projection lacks what that
    // version does not know, so the lean one and the events after it are used while the log still has them all.
    // Only the one used is read: the full one is every chat's history in one value.
    const useLean = lean && (!full || lean.revision >= full.revision || this.logReaches(lean.revision, full.revision));
    const newest = useLean
      ? "SELECT snapshot_json AS json FROM projection_snapshot WHERE snapshot_id = 1"
      : "SELECT projection_json AS json FROM projection_state WHERE projection_id = 1";
    // Which steps are parked is known only next to the snapshot it was saved with.
    if (useLean) this.parked.load(lean.revision);
    const json = (this.database.raw.prepare(newest).get() as { json: string } | undefined)?.json;
    const stored = json
      ? this.entries.load(JSON.parse(json) as RuntimeProjection, this.parked.ranges())
      : createEmptyProjection(this.environment);
    let projection = stored;
    for (const event of this.readEventsAfter(stored.lastSequence)) {
      if (event.event.type === "thread.activity.updated")
        projection = this.unpark(projection, [event.event.activity.threadId]);
      projection = this.applyEvent(projection, event);
    }
    this.current = projection;
    this.snapshotSequence = stored.lastSequence;
    this.snapshotAt = Date.now();
    this.fullSnapshotSequence = full?.revision ?? 0;
    this.fullSnapshotAt = Date.now();
    this.noteHistoryGaps(projection);
    return projection;
  }

  /** Whether the log has every event after `from`, up to at least `to`. */
  private logReaches(from: number, to: number): boolean {
    const row = this.database.raw
      .prepare("SELECT COUNT(*) AS count, MAX(sequence) AS last FROM events WHERE sequence > ?")
      .get(from) as { count: number; last: number | null };
    return row.last !== null && row.last >= to && row.count === row.last - from;
  }

  /** On the first start with the message archive, lists the chats that may have dropped messages before it. */
  private noteHistoryGaps(projection: RuntimeProjection): void {
    if (!this.database.appliedNow.delete(MESSAGE_ARCHIVE_MIGRATION)) return;
    this.messageHistory.noteGaps(projection);
  }

  /**
   * A migration can ask for one replay of the whole log, for example after a projection rule changed. The
   * request is cleared either way: when an old event no longer parses, the stored snapshot stays in use.
   */
  private rebuildIfRequested(): RuntimeProjection | undefined {
    const pending = this.database.raw.prepare("SELECT reason FROM projection_rebuilds").all() as Array<{
      reason: string;
    }>;
    if (pending.length === 0) return undefined;
    let projection: RuntimeProjection | undefined;
    try {
      const events = this.readEventsAfter(0);
      if (events.length > 0) {
        projection = createEmptyProjection(this.environment);
        for (const event of events) projection = this.applyEvent(projection, event);
      }
    } catch (error) {
      projection = undefined;
      this.logger.record(
        "warn",
        "projection rebuild skipped",
        {},
        {
          reasons: pending.map((entry) => entry.reason),
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
    this.transact(() => {
      if (projection) this.saveProjection(projection, true);
      this.database.execute("DELETE FROM projection_rebuilds");
    });
    return projection;
  }

  /** A transaction that keeps the saved-entry state in step with whether it committed. */
  private transact<T>(callback: () => T): T {
    const { snapshotSequence, fullSnapshotSequence } = this;
    try {
      const result = this.database.transaction(callback);
      this.entries.commit();
      if (this.saving) this.parked.commit(threadIdsOf(this.saving));
      return result;
    } catch (error) {
      this.entries.discard();
      // Trimming and compression go by these, and must not touch events no stored snapshot includes.
      this.snapshotSequence = snapshotSequence;
      this.fullSnapshotSequence = fullSnapshotSequence;
      throw error;
    } finally {
      this.saving = undefined;
    }
  }

  private snapshotDue(projection: RuntimeProjection): boolean {
    return (
      projection.lastSequence - this.snapshotSequence >= SNAPSHOT_EVERY_EVENTS ||
      Date.now() - this.snapshotAt >= SNAPSHOT_EVERY_MS
    );
  }

  /**
   * Writes the entries that changed and the rest of the projection. Every few hours, or when `full` is set,
   * the whole projection also goes to `projection_state` in the format earlier versions read. Callers run
   * this inside a transaction and keep `current` in step once it commits.
   */
  private saveProjection(projection: RuntimeProjection, full = false): void {
    // Not `execute`: a kept statement holds on to its last values, here a second copy of the history.
    this.database.raw
      .prepare(
        "INSERT INTO projection_snapshot (snapshot_id, revision, snapshot_json) VALUES (1, ?, ?) ON CONFLICT(snapshot_id) DO UPDATE SET revision = excluded.revision, snapshot_json = excluded.snapshot_json",
      )
      .run(projection.lastSequence, JSON.stringify(this.entries.save(projection)));
    this.parked.save(projection.lastSequence, threadIdsOf(projection));
    this.saving = projection;
    this.snapshotSequence = projection.lastSequence;
    this.snapshotAt = Date.now();
    if (!full && Date.now() - this.fullSnapshotAt < FULL_SNAPSHOT_EVERY_MS) return;
    this.database.raw
      .prepare(
        "INSERT INTO projection_state (projection_id, revision, projection_json) VALUES (1, ?, ?) ON CONFLICT(projection_id) DO UPDATE SET revision = excluded.revision, projection_json = excluded.projection_json",
      )
      .run(projection.lastSequence, this.wholeJson(projection));
    this.fullSnapshotSequence = projection.lastSequence;
    this.fullSnapshotAt = Date.now();
  }

  private readEventsAfter(sequence: number): RuntimeEventEnvelope[] {
    const rows = this.database.raw
      .prepare("SELECT sequence, event_json FROM events WHERE sequence > ? ORDER BY sequence ASC")
      .all(sequence) as Array<{ sequence: number; event_json: StoredJson }>;
    return this.parseEventRows(rows);
  }

  private readEventsOfTypes(types: readonly string[]): RuntimeEventEnvelope[] {
    if (types.length === 0) return [];
    const rows = this.database.raw
      .prepare(
        `SELECT sequence, event_json FROM events WHERE event_type IN (${types.map(() => "?").join(", ")}) ORDER BY sequence ASC`,
      )
      .all(...types) as Array<{ sequence: number; event_json: StoredJson }>;
    return this.parseEventRows(rows);
  }

  private parseEventRows(rows: ReadonlyArray<{ sequence: number; event_json: StoredJson }>): RuntimeEventEnvelope[] {
    const events: RuntimeEventEnvelope[] = [];
    for (const row of rows) {
      const json = unpackJson(row.event_json);
      try {
        events.push(RuntimeEventEnvelope.parse(JSON.parse(json)));
      } catch (error) {
        const placeholder = unknownEventPlaceholder(json);
        if (placeholder?.event.type !== "runtime.event.unknown" || placeholder.sequence !== row.sequence)
          throw new StoredEventCompatibilityError(row.sequence, error);
        this.noteUnknownEvent(row.sequence, placeholder.event.originalType);
        events.push(placeholder);
      }
    }
    return events;
  }

  /**
   * A newer or side build wrote an event this one cannot read. Its effects are left out instead of the app
   * refusing to open the data; a known event that no longer parses still stops the load.
   */
  private noteUnknownEvent(sequence: number, type: string): void {
    if (this.skippedEventTypes.has(type)) return;
    this.skippedEventTypes.add(type);
    this.logger.record("warn", "stored event of an unknown type skipped", {}, { sequence, type });
  }

  private readReceipt(commandId: string): CommandReceipt | undefined {
    const row = this.readReceiptRow(commandId);
    return row;
  }

  private readReceiptRow(commandId: string): CommandReceipt | undefined {
    const row = this.database.prepare("SELECT receipt_json FROM commands WHERE command_id = ?").get(commandId) as
      | { receipt_json?: string }
      | undefined;
    return row?.receipt_json ? (JSON.parse(row.receipt_json) as CommandReceipt) : undefined;
  }

  private readIntentHash(commandId: string): string | undefined {
    const row = this.database.prepare("SELECT intent_hash FROM commands WHERE command_id = ?").get(commandId) as
      | { intent_hash?: string }
      | undefined;
    return row?.intent_hash;
  }

  private insertReceipt(receipt: CommandReceipt, intentHash: string): void {
    this.database.execute(
      "INSERT INTO commands (command_id, intent_hash, status, receipt_json, created_at) VALUES (?, ?, ?, ?, ?)",
      [receipt.commandId, intentHash, receipt.status, JSON.stringify(receipt), new Date().toISOString()],
    );
  }

  private latestSequence(): number {
    const row = this.database.prepare("SELECT COALESCE(MAX(sequence), 0) AS sequence FROM events").get() as
      | { sequence?: number }
      | undefined;
    return row?.sequence ?? 0;
  }

  private publish(events: RuntimeEventEnvelope[]): void {
    for (const event of events) {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // A disconnected subscriber cannot invalidate a committed command.
        }
      }
    }
  }
}

function threadIdsOf(projection: RuntimeProjection): Set<string> {
  return new Set(projection.threads.map((thread) => thread.threadId));
}

/** The chats whose earlier steps deciding or folding this command reads. */
function stepsNeeded(command: RuntimeCommand): Array<string | undefined> {
  if (command.type === "thread.activity") return [command.activity.threadId];
  if (command.type === "thread.start" && command.nativeTaskId) return [command.startedBy];
  return [];
}

function hashIntent(command: RuntimeCommand): string {
  return createHash("sha256").update(JSON.stringify(command)).digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function commandCorrelation(request: RpcRequest, workspaceId: string): LogCorrelation {
  const command = request.command;
  return {
    commandId: request.commandId,
    workspaceId,
    ...(command.type === "thread.a2a"
      ? { threadId: command.targetThreadId }
      : command.type.startsWith("thread.") && "threadId" in command && typeof command.threadId === "string"
        ? { threadId: command.threadId }
        : {}),
    ...(command.type.startsWith("terminal.") && "terminalId" in command && typeof command.terminalId === "string"
      ? { terminalId: command.terminalId }
      : {}),
    ...(command.type.startsWith("browser.") &&
    "tab" in command &&
    typeof command.tab === "object" &&
    command.tab !== null &&
    "browserTabId" in command.tab &&
    typeof command.tab.browserTabId === "string"
      ? { browserTabId: command.tab.browserTabId }
      : {}),
  };
}
