import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { type ProviderDiscovery, ReasoningEffort } from "@zli-v2/contracts";
import * as z from "zod";

/** What an agent said about reasoning in a session: the model it ran and the levels that model takes. */
export type ReasoningState = {
  /** The model the session runs; undefined when the agent did not say. */
  model?: string | undefined;
  /** The levels the agent offers for that model, in its own order. Empty when the model takes none. */
  levels: readonly string[];
  /** The level the agent runs at when none is picked, when it said. */
  current?: string | undefined;
};

/** The key for a session whose agent did not name its model. */
const UNNAMED = "";

const Remembered = z.object({
  levels: z.array(ReasoningEffort).max(20),
  current: ReasoningEffort.optional(),
});
const Saved = z.record(z.string(), z.record(z.string(), Remembered));
type Saved = z.infer<typeof Saved>;

/**
 * The reasoning levels agents reported in earlier sessions, per agent and model, kept as JSON next to the
 * database. Agents that speak ACP only say which levels they take once a session runs; remembering it lets a
 * new chat offer them before its first message. Agents whose CLI lists levels on its own keep their own list.
 */
export class ReasoningMemory {
  private saved: Saved = {};
  private saving: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  /** The last list filled in, kept so the same discovery read twice gives back the same list. */
  private applied: { input: readonly ProviderDiscovery[]; output: readonly ProviderDiscovery[] } | undefined;

  /** Without a path the memory lasts for this run only. */
  constructor(private readonly path?: string) {}

  async load(): Promise<void> {
    if (!this.path) return;
    try {
      const parsed = Saved.safeParse(JSON.parse(await readFile(this.path, "utf8")));
      this.saved = parsed.success ? parsed.data : {};
    } catch {
      this.saved = {};
    }
  }

  /** Called after something new was learned, so clients can be sent the fuller agent list. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Records what a session reported. Returns whether it changed what is remembered. */
  learn(provider: string, state: ReasoningState): boolean {
    const levels = state.levels.filter((level) => ReasoningEffort.safeParse(level).success).slice(0, 20);
    const current = state.current && levels.includes(state.current) ? state.current : undefined;
    const key = state.model ?? UNNAMED;
    const before = this.saved[provider]?.[key];
    if (before && sameLevels(before.levels, levels) && before.current === current) return false;
    this.saved = {
      ...this.saved,
      [provider]: { ...this.saved[provider], [key]: { levels, ...(current ? { current } : {}) } },
    };
    this.applied = undefined;
    this.persist();
    for (const listener of this.listeners) listener();
    return true;
  }

  /**
   * Fills in levels the CLI did not list: each model's own, and the agent's for chats on its default model. A list
   * the CLI gave always stays.
   */
  apply(discoveries: readonly ProviderDiscovery[]): readonly ProviderDiscovery[] {
    if (this.applied?.input === discoveries) return this.applied.output;
    let changed = false;
    const output = discoveries.map((entry) => {
      const known = this.saved[entry.provider];
      if (entry.status !== "found" || !known) return entry;
      const models = entry.models?.map((model) => {
        const remembered = known[model.id];
        if (model.reasoningEfforts || !remembered) return model;
        return {
          ...model,
          reasoningEfforts: [...remembered.levels],
          ...(remembered.current ? { defaultReasoningEffort: remembered.current } : {}),
        };
      });
      const defaultModel = entry.models?.find((model) => model.isDefault)?.id;
      const forDefault = (defaultModel ? known[defaultModel] : undefined) ?? known[UNNAMED];
      const reasoningEfforts =
        entry.reasoningEfforts ?? (forDefault && forDefault.levels.length > 0 ? [...forDefault.levels] : undefined);
      changed = true;
      return {
        ...entry,
        ...(models ? { models } : {}),
        ...(reasoningEfforts ? { reasoningEfforts } : {}),
      };
    });
    const result = changed ? output : discoveries;
    this.applied = { input: discoveries, output: result };
    return result;
  }

  private persist(): void {
    const path = this.path;
    if (!path) return;
    const snapshot = this.saved;
    this.saving = this.saving
      .then(async () => {
        await mkdir(dirname(path), { recursive: true });
        // A temporary file per save, renamed into place, so a crash never leaves half a file.
        const temp = `${path}.${randomUUID()}.tmp`;
        await writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
        await rename(temp, path);
      })
      .catch(() => undefined);
  }
}

function sameLevels(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((level, index) => level === right[index]);
}
