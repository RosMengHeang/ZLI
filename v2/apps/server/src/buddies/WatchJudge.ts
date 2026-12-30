import {
  type BuddyProjection,
  CommandId,
  canJudge,
  type JobProfile,
  MANAGE,
  type ProviderDiscovery,
  type RuntimeCommand,
  type RuntimeProjection,
  WATCH,
} from "@zli-v2/contracts";

import type { CommandReceipt, Engine } from "../orchestration/Engine.js";
import { candidatesFor, pickEngine, qualityFor, trackRecords } from "./autopick.js";
import type { BuddyHomes } from "./homes.js";
import { stableId } from "./stableId.js";
import { type JudgeItem, parseVerdict, type Verdict, watchBrief } from "./watchBrief.js";

export type WatchJudgeOptions = {
  homes: Pick<BuddyHomes, "home">;
  providers: () => Promise<readonly ProviderDiscovery[]>;
  usage?: () => Promise<ReadonlyMap<string, number>>;
  now?: () => Date;
  timeoutMs?: number;
};

const TIMEOUT_MS = 3 * 60_000;
const PROFILE: JobProfile = { kind: "question", size: "s", risk: "low", needsBrowser: false };

/**
 * Asks the Primary what to do about a chat, in a one-off chat of its own with no tools. What the watched chat wrote
 * goes in there and only a verdict comes out, which ZLI checks before it acts on it.
 */
export class WatchJudge {
  constructor(
    private readonly engine: Engine,
    private readonly options: WatchJudgeOptions,
  ) {}

  /** The Primary's verdict, "limit" once it was asked often enough today, or nothing when it gave none. */
  async judge(
    state: RuntimeProjection,
    primary: BuddyProjection,
    items: readonly JudgeItem[],
    signal: AbortSignal,
  ): Promise<Verdict | "limit" | undefined> {
    const said = await this.read(
      state,
      primary,
      { key: `watch-judge:${items.map(({ item }) => item.itemId).join()}`, text: watchBrief(state, primary, items) },
      { judging: true, perDay: WATCH.wakesPerDay },
      signal,
    );
    if (said === undefined || said === "limit") return said;
    const verdict = parseVerdict(said);
    return verdict.answers.length + verdict.asks.length + verdict.passes.length > 0 ? verdict : undefined;
  }

  /** The Primary's words on the next step of a chat it was given. "limit" and nothing mean the same as above. */
  decide(
    state: RuntimeProjection,
    primary: BuddyProjection,
    ask: { key: string; text: string },
    signal: AbortSignal,
  ): Promise<string | undefined> {
    return this.read(state, primary, ask, { judging: "manage", perDay: MANAGE.readsPerDay }, signal);
  }

  private async read(
    state: RuntimeProjection,
    primary: BuddyProjection,
    ask: { key: string; text: string },
    { judging, perDay }: { judging: true | "manage"; perDay: number },
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const now = this.options.now?.() ?? new Date();
    const chats = state.threads.filter((thread) => thread.judging === judging);
    const today = chats.filter((thread) => sameDay(thread.createdAt, now));
    for (const old of chats)
      if (!today.includes(old))
        await this.dispatch(
          { type: "session.delete", sessionId: old.sessionId ?? old.threadId } as RuntimeCommand,
          `watch-judge-clear:${old.threadId}`,
        );
    if (today.length >= perDay) return "limit";

    const [providers, used] = await Promise.all([this.options.providers(), this.options.usage?.()]);
    const pick = pickEngine({
      buddy: primary,
      profile: PROFILE,
      candidates: candidatesFor(providers, primary).filter(({ provider }) => canJudge(provider)),
      records: trackRecords(state.tasks ?? []),
      quality: qualityFor(primary, state.buddySettings),
      ...(used ? { used } : {}),
      now: now.toISOString(),
    });
    const home = pick && (await this.options.homes.home(state, primary));
    if (!home || signal.aborted) return undefined;

    const threadId = stableId(ask.key);
    const started = await this.dispatch(
      {
        type: "thread.start",
        threadId,
        worktreeId: home.worktreeId,
        provider: pick.provider,
        cwd: home.path,
        permissionMode: "read-only",
        unattended: true,
        buddyChat: primary.buddyId,
        judging,
        shareWorktree: true,
        ...(pick.model ? { model: pick.model } : {}),
      } as RuntimeCommand,
      `watch-judge-start:${threadId}`,
    );
    if (started.status === "rejected") return undefined;
    try {
      const ended = this.ended(threadId, signal);
      await this.dispatch(
        {
          type: "thread.queue",
          threadId,
          queueId: `watch-judge:${threadId}`,
          text: ask.text,
          ...(pick.effort ? { reasoningEffort: pick.effort } : {}),
        } as RuntimeCommand,
        `watch-judge-ask:${threadId}`,
      );
      if (!(await ended)) return undefined;
      const { messages = [] } = await this.engine.projection();
      return messages
        .filter((message) => message.threadId === threadId && message.role === "assistant")
        .map((message) => message.text)
        .join("\n");
    } finally {
      await this.dispatch({ type: "thread.stop", threadId } as RuntimeCommand, `watch-judge-stop:${threadId}`);
    }
  }

  /** Whether the chat's turn went through, once it is over, took too long or ZLI closes. */
  private ended(threadId: string, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (went: boolean) => {
        clearTimeout(timer);
        off();
        signal.removeEventListener("abort", stop);
        resolve(went);
      };
      const stop = () => finish(false);
      const look = async () => {
        const state = await this.engine.projection();
        const thread = state.threads.find((entry) => entry.threadId === threadId);
        // Nobody sees this chat, so a question the agent asks in it is never answered.
        if (!thread || ["failed", "stopped", "waiting"].includes(thread.status)) finish(false);
        else if (
          thread.status === "idle" &&
          state.turns?.some((turn) => turn.threadId === threadId && turn.status === "completed")
        )
          finish(true);
      };
      const timer = setTimeout(stop, this.options.timeoutMs ?? TIMEOUT_MS);
      const off = this.engine.subscribe(({ event }) => {
        if (event.type === "thread.status.changed" && event.threadId === threadId) void look().catch(stop);
      });
      signal.addEventListener("abort", stop);
      if (signal.aborted) stop();
      else void look().catch(stop);
    });
  }

  private dispatch(command: RuntimeCommand, key: string): Promise<CommandReceipt> {
    return this.engine.dispatchPromise({ protocolVersion: 1, commandId: CommandId.parse(stableId(key)), command });
  }
}

/** On the person's own calendar, not in UTC. */
function sameDay(at: string | undefined, now: Date): boolean {
  return at !== undefined && new Date(at).toDateString() === now.toDateString();
}
