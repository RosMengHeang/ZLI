/**
 * Delivery of one message to one or more recipients, tracked per recipient under the message's own id, so a
 * retry goes only to those that did not get it.
 *
 * A send whose answer never came back may still have landed. It is sent again with the same command id and the
 * same command: ZLI's background service keeps a receipt per command id, so a repeat returns the first outcome
 * instead of running twice. A send that was refused is tried afresh, under a new command id.
 *
 * The state lives in this browser's storage, so a retry after a restart still skips those already reached. It
 * is kept until the message reaches everyone or the person discards it, never dropped for age: a forgotten
 * message would go again to those who already have it. Commands too big for storage, such as ones carrying
 * images, are kept in memory only; after a restart one is built again under its first command id.
 */

export type DeliveryOutcome =
  | { kind: "accepted" }
  | { kind: "rejected"; message: string }
  /** No answer, or the connection broke: the command may or may not have landed. */
  | { kind: "unknown"; message: string };

export type RecipientDelivery = {
  /** Stable across retries of the same message, such as the thread id it goes to. */
  key: string;
  /** How the person knows this recipient, for messages about it. */
  label: string;
  /** The command for this recipient. `id` is its command id, also used as its queue, message or task id. */
  command: (id: string) => Record<string, unknown>;
};

type RecipientState =
  | { status: "sent" }
  | { status: "rejected"; message: string }
  /** `command` is absent when it was too big to store and the app has restarted since. */
  | { status: "unknown"; commandId: string; command?: Record<string, unknown>; message: string };

type MessageState = { at: number; recipients: Record<string, RecipientState> };

export type DeliveryResult = {
  sent: string[];
  failed: { label: string; message: string; unknown: boolean }[];
};

/** How ZLI's background service refuses a command id it already ran with other content. */
export const COMMAND_ID_REUSED = /already been used for a different intent/u;

const STORAGE_KEY = "zli.outbox";
/**
 * Messages tracked at most, the oldest going first. Only messages that missed someone stay, each tied to an
 * unsent message that forgets it when dropped, so this is a backstop well above what those keep.
 */
const LIMIT = 1000;
/** The longest command kept in storage. A bigger one, such as one carrying images, stays in memory. */
const MAX_STORED_COMMAND = 64_000;

let states: Map<string, MessageState> | undefined;

function load(): Map<string, MessageState> {
  if (states) return states;
  states = new Map();
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "[]") as unknown;
    if (Array.isArray(saved))
      for (const entry of saved)
        if (Array.isArray(entry) && typeof entry[0] === "string" && isMessageState(entry[1]))
          states.set(entry[0], entry[1]);
  } catch {
    // Unreadable or blocked storage: start empty.
  }
  return states;
}

function isMessageState(value: unknown): value is MessageState {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as MessageState).at === "number" &&
    typeof (value as MessageState).recipients === "object" &&
    (value as MessageState).recipients !== null
  );
}

/** A message's state as stored: commands too big for storage are left out. */
function storable(state: MessageState): MessageState {
  const recipients: Record<string, RecipientState> = {};
  for (const [key, recipient] of Object.entries(state.recipients)) {
    if (recipient.status === "unknown" && recipient.command) {
      if (JSON.stringify(recipient.command).length > MAX_STORED_COMMAND) {
        const { command: _, ...slim } = recipient;
        recipients[key] = slim;
        continue;
      }
    }
    recipients[key] = recipient;
  }
  return { at: state.at, recipients };
}

function save(map: Map<string, MessageState>): void {
  while (map.size > LIMIT) map.delete(map.keys().next().value as string);
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify([...map].map(([id, state]) => [id, storable(state)])));
  } catch {
    // Full or blocked storage: the state still lives in memory.
  }
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Sends `messageId` to every recipient that has not had it yet, one after another, and remembers each outcome.
 * Recipients that already took it are skipped, so calling this again for the same message is a safe retry.
 */
export async function deliver(
  messageId: string,
  recipients: readonly RecipientDelivery[],
  dispatch: (commandId: string, command: Record<string, unknown>) => Promise<DeliveryOutcome>,
  now: () => number = Date.now,
): Promise<DeliveryResult> {
  const map = load();
  const state: MessageState = map.get(messageId) ?? { at: now(), recipients: {} };
  map.delete(messageId);
  map.set(messageId, state);
  const result: DeliveryResult = { sent: [], failed: [] };
  for (const recipient of recipients) {
    const prior = state.recipients[recipient.key];
    if (prior?.status === "sent") {
      result.sent.push(recipient.label);
      continue;
    }
    // An unanswered send goes again exactly as it was, so the service's receipt for its id answers it.
    const commandId = prior?.status === "unknown" ? prior.commandId : newId();
    const command = (prior?.status === "unknown" ? prior.command : undefined) ?? recipient.command(commandId);
    // Written before the send, so a crash in the middle still reconciles instead of sending twice.
    state.recipients[recipient.key] = { status: "unknown", commandId, command, message: "Sending." };
    save(map);
    let outcome: DeliveryOutcome;
    try {
      outcome = await dispatch(commandId, command);
    } catch (cause) {
      outcome = { kind: "unknown", message: cause instanceof Error ? cause.message : "The message could not be sent." };
    }
    if (outcome.kind === "accepted") {
      state.recipients[recipient.key] = { status: "sent" };
      result.sent.push(recipient.label);
    } else if (outcome.kind === "rejected") {
      state.recipients[recipient.key] = { status: "rejected", message: outcome.message };
      result.failed.push({ label: recipient.label, message: outcome.message, unknown: false });
    } else {
      state.recipients[recipient.key] = { status: "unknown", commandId, command, message: outcome.message };
      result.failed.push({ label: recipient.label, message: outcome.message, unknown: true });
    }
    save(map);
  }
  if (result.failed.length === 0) map.delete(messageId);
  save(map);
  return result;
}

/** Keep receipt ids for reconciliation, but never replay bytes from before an attachment was replaced. */
export function rebuildPendingCommands(messageId: string): void {
  const map = load();
  const state = map.get(messageId);
  if (!state) return;
  for (const recipient of Object.values(state.recipients)) {
    if (recipient.status === "unknown") delete recipient.command;
  }
  save(map);
}

/** Forgets an unanswered message unless what it sent still `fits`, so a changed one is not taken for a repeat. */
export function forgetChangedDelivery(messageId: string, fits: (command: Record<string, unknown>) => boolean): void {
  const state = load().get(messageId);
  if (!state) return;
  const same = Object.values(state.recipients).every(
    (recipient) => recipient.status !== "unknown" || (recipient.command !== undefined && fits(recipient.command)),
  );
  if (!same) forgetDelivery(messageId);
}

/** Forgets a message, as when the person discards it. */
export function forgetDelivery(messageId: string): void {
  const map = load();
  if (map.delete(messageId)) save(map);
}

/** One sentence on a delivery that did not reach everyone, or undefined when it did. */
export function deliveryProblem(result: DeliveryResult): string | undefined {
  if (result.failed.length === 0) return undefined;
  const [only] = result.failed;
  if (result.sent.length === 0 && result.failed.length === 1 && only) return only.message;
  const reached = result.sent.length > 0 ? `Sent to ${listNames(result.sent)}. ` : "";
  const missed = result.failed.map((entry) => `${entry.label}: ${trimStop(entry.message)}`).join("; ");
  const retry =
    result.sent.length > 0 ? ` Retry sends it only to ${listNames(result.failed.map((entry) => entry.label))}.` : "";
  return `${reached}Not sent to ${missed}.${retry}`;
}

function trimStop(text: string): string {
  return text.replace(/\.\s*$/u, "");
}

function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Forgets every tracked delivery in memory, so tests start clean. */
export function resetDeliveriesForTests(): void {
  states = undefined;
}
