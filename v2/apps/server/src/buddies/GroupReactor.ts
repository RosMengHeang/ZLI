import {
  asksEveryone,
  type BuddyGroup,
  type BuddyMessage,
  CommandId,
  groupMembers,
  type RuntimeCommand,
  type RuntimeEventEnvelope,
  type RuntimeProjection,
} from "@zli-v2/contracts";

import type { Engine } from "../orchestration/Engine.js";
import { latestSlot, parseCron } from "./cron.js";
import { stableId } from "./stableId.js";

export type GroupReactorOptions = {
  now?: () => Date;
  /** How often standups are checked. */
  tickMs?: number;
  onError?: (error: unknown) => void;
};

/** A standup slot missed by more than this, say while ZLI was closed, is skipped rather than run late. */
const STANDUP_LATE_MS = 26 * 60 * 60_000;
/** An @all message older than this is not summed up any more. */
const SUM_UP_WITHIN_MS = 24 * 60 * 60_000;

export const STANDUP_TEXT =
  "@all Standup: in a few lines, say what you did since the last standup, what you are doing next, and anything that blocks you.";

/**
 * Two things a group does on its own. When every member has answered an @all message, its lead gets their answers
 * and sums them up in the group chat. At the times a group's standup is set for, it sends the standup as an @all
 * message, so the lead sums that up too. Every message has an id made from what it answers or the slot it is
 * for, so a restart or a second pass never sends one twice.
 */
export class GroupReactor {
  private readonly unsubscribe: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  private running: Promise<void> | undefined;
  private readonly now: () => Date;
  /** The last standup sent in each group, so its slot is not sent again on every tick. */
  private readonly standups = new Map<string, string>();

  constructor(
    private readonly engine: Engine,
    private readonly options: GroupReactorOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.unsubscribe = engine.subscribe((envelope: RuntimeEventEnvelope) => {
      const type = envelope.event.type;
      if (type === "buddy.chat.replied" || type.startsWith("buddies.group.")) void this.tick();
    });
    this.timer = setInterval(() => void this.tick(), options.tickMs ?? 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    this.unsubscribe();
    clearInterval(this.timer);
  }

  async waitForIdle(): Promise<void> {
    while (this.running) await this.running;
  }

  tick(): Promise<void> {
    return this.exclusive(async () => {
      const state = await this.engine.projection();
      const now = this.now();
      for (const group of state.buddyGroups ?? []) {
        await this.sumUp(state, group, now);
        await this.standup(group, now);
      }
    });
  }

  /** Each @all message every member answered goes to the lead once, with their answers, to sum up. */
  private async sumUp(state: RuntimeProjection, group: BuddyGroup, now: Date): Promise<void> {
    const messages = state.buddyMessages ?? [];
    if (group.paused) return;
    const lead = groupMembers(state, group).find((member) => member.buddyId === group.leadId);
    if (!lead) return;
    const since = new Date(now.getTime() - SUM_UP_WITHIN_MS).toISOString();
    const asked = new Map<string, { text: string; to: Set<string> }>();
    for (const message of messages) {
      if (message.role !== "you" || message.group !== group.groupId || !message.team || message.at < since) continue;
      if (!asksEveryone(message.text)) continue;
      const entry = asked.get(message.team) ?? { text: message.text, to: new Set<string>() };
      entry.to.add(message.buddyId);
      asked.set(message.team, entry);
    }
    const known = new Set(messages.map((message) => message.messageId));
    for (const [team, { text, to }] of asked) {
      if (to.size < 2) continue;
      const messageId = stableId(`group-sum:${team}`);
      if (known.has(messageId)) continue;
      const answers = [...to].map((buddyId) => finalAnswer(messages, buddyId, team));
      if (answers.some((answer) => answer === undefined)) continue;
      const names = new Map(groupMembers(state, group).map((member) => [member.buddyId, member.name]));
      const lines = [
        `Everyone in ${group.name} answered this @all message: "${text.slice(0, 400)}"`,
        "",
        ...[...to].map(
          (buddyId, index) => `${names.get(buddyId) ?? "A member"}: ${answers[index]?.text.slice(0, 1_200)}`,
        ),
        "",
        "As the lead, sum their answers up for the person in a few lines: what they agree on, where they differ, and what should happen next. Do not repeat each answer.",
      ];
      await this.dispatch(
        {
          type: "buddy.chat.send",
          buddyId: lead.buddyId,
          messageId,
          text: lines.join("\n").slice(0, 4_000),
          team,
        },
        `group:${group.groupId}:sum:${team}`,
      );
    }
  }

  /** Sends the standup at its latest slot since it was turned on, if that slot is not too old. */
  private async standup(group: BuddyGroup, now: Date): Promise<void> {
    const standup = group.standup;
    if (!standup?.on || group.paused) return;
    let cron: ReturnType<typeof parseCron>;
    try {
      cron = parseCron(standup.cron);
    } catch {
      return;
    }
    const earliest = Math.max(Date.parse(standup.since), now.getTime() - STANDUP_LATE_MS);
    const slot = latestSlot(cron, new Date(earliest), now);
    if (!slot) return;
    const key = `standup:${group.groupId}:${slot.toISOString()}`;
    if (this.standups.get(group.groupId) === key) return;
    const landed = await this.dispatch(
      { type: "buddies.team.send", messageId: stableId(key), text: STANDUP_TEXT, groupId: group.groupId },
      key,
    );
    if (landed) this.standups.set(group.groupId, key);
  }

  /** Whether the engine answered. It keeps that answer, a refusal too, so sending the same command again is no use. */
  private async dispatch(command: RuntimeCommand, key: string): Promise<boolean> {
    try {
      await this.engine.dispatchPromise({ protocolVersion: 1, commandId: CommandId.parse(stableId(key)), command });
      return true;
    } catch (error) {
      this.options.onError?.(error);
      return false;
    }
  }

  private exclusive(work: () => Promise<void>): Promise<void> {
    const previous = this.running ?? Promise.resolve();
    const next = previous
      .then(work)
      .catch((error) => this.options.onError?.(error))
      .finally(() => {
        if (this.running === next) this.running = undefined;
      });
    this.running = next;
    return next;
  }
}

/** A member's finished answer to a team chat message: not a progress line, and not a message to a teammate. */
function finalAnswer(messages: readonly BuddyMessage[], buddyId: string, team: string): BuddyMessage | undefined {
  return messages.find(
    (message) =>
      message.buddyId === buddyId &&
      message.role === "buddy" &&
      message.team === team &&
      !message.progress &&
      !message.to &&
      !message.from &&
      !message.unanswered,
  );
}
