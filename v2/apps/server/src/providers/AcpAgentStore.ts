import { readFile } from "node:fs/promises";

import { type CustomAcpAgentDraft, DynamicAcpProviderId, SavedAcpAgent } from "@zli-v2/contracts";
import * as z from "zod";

import { writeFileAtomic } from "../browser-tool/browserTool.js";

const StoredFile = z.object({
  version: z.literal(1),
  agents: z.array(SavedAcpAgent),
});

export type RegistryAgentInput = {
  registryId: string;
  name: string;
  description?: string;
  version?: string;
  iconUrl?: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
};

function slugify(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/gu, "")
    .slice(0, 56);
  return cleaned || "agent";
}

export class AcpAgentError extends Error {}

export class AcpAgentStore {
  // State managed below via ensureLoaded + serialize.
  private agents: SavedAcpAgent[] = [];

  constructor(private readonly filePath: string) {}

  async load(): Promise<SavedAcpAgent[]> {
    await this.ensureLoaded();
    return [...this.agents];
  }

  async list(): Promise<SavedAcpAgent[]> {
    await this.ensureLoaded();
    return [...this.agents];
  }

  listSync(): readonly SavedAcpAgent[] {
    return this.agents;
  }

  getSync(id: DynamicAcpProviderId): SavedAcpAgent | undefined {
    return this.agents.find((agent) => agent.id === id);
  }

  private loaded = false;
  private loadPromise: Promise<void> | undefined;
  private writeQueue: Promise<void> = Promise.resolve();

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async saveRegistryAgent(input: RegistryAgentInput): Promise<SavedAcpAgent> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const existingRegistry = this.agents.find(
        (candidate) => candidate.source === "registry" && candidate.registryId === input.registryId,
      );
      const preferredId = DynamicAcpProviderId.parse(`acp:${slugify(input.registryId)}`);
      const collides = !existingRegistry && this.agents.some((candidate) => candidate.id === preferredId);
      const id = existingRegistry?.id ?? (collides ? this.nextCustomId(`${input.registryId}-acp`) : preferredId);
      const saved = SavedAcpAgent.parse({
        id,
        source: "registry",
        registryId: input.registryId,
        name: input.name.trim().slice(0, 80),
        ...(input.description?.trim() ? { description: input.description.trim().slice(0, 400) } : {}),
        ...(input.version?.trim() ? { version: input.version.trim().slice(0, 80) } : {}),
        ...(input.iconUrl?.trim() ? { iconUrl: input.iconUrl.trim().slice(0, 1_000) } : {}),
        command: input.command.trim(),
        args: input.args,
        ...(input.env && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
        addedAt: existingRegistry?.addedAt ?? new Date().toISOString(),
      });
      const next = [...this.agents.filter((candidate) => candidate.id !== id), saved];
      await this.persistAgents(next);
      this.agents = next;
      return saved;
    });
  }

  async saveCustomAgent(draft: CustomAcpAgentDraft): Promise<SavedAcpAgent> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const existing = draft.id ? this.agents.find((candidate) => candidate.id === draft.id) : undefined;
      if (existing && existing.source !== "custom") {
        throw new Error(`Cannot overwrite registry agent "${existing.name}" with a custom agent.`);
      }
      const id = draft.id ?? this.nextCustomId(draft.name);
      const saved = SavedAcpAgent.parse({
        id,
        source: "custom",
        name: draft.name.trim(),
        ...(draft.description?.trim() ? { description: draft.description.trim() } : {}),
        command: draft.command.trim(),
        args: [...(draft.args ?? [])],
        ...(draft.env && Object.keys(draft.env).length > 0 ? { env: draft.env } : {}),
        addedAt: existing?.addedAt ?? new Date().toISOString(),
      });
      const next = [...this.agents.filter((candidate) => candidate.id !== id), saved];
      await this.persistAgents(next);
      this.agents = next;
      return saved;
    });
  }

  async remove(id: DynamicAcpProviderId): Promise<boolean> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const next = this.agents.filter((candidate) => candidate.id !== id);
      if (next.length === this.agents.length) return false;
      await this.persistAgents(next);
      this.agents = next;
      return true;
    });
  }

  private nextCustomId(name: string): DynamicAcpProviderId {
    const base = slugify(name);
    const existingIds = new Set(this.agents.map((agent) => agent.id));
    const first = `acp:${base}`;
    if (!existingIds.has(first)) return DynamicAcpProviderId.parse(first);
    for (let n = 2; n < 1_000; n += 1) {
      const candidate = `acp:${base.slice(0, 50)}-${n}`;
      if (!existingIds.has(candidate)) return DynamicAcpProviderId.parse(candidate);
    }
    throw new Error("Too many custom ACP agents with the same name.");
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loadPromise ??= (async () => {
      try {
        const text = await readFile(this.filePath, "utf8");
        const raw = JSON.parse(text) as unknown;
        const parsed = StoredFile.safeParse(raw);
        if (!parsed.success) {
          throw new Error(`Invalid ACP agents file at ${this.filePath}.`);
        }
        this.agents = parsed.data.agents;
        this.loaded = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          this.agents = [];
          this.loaded = true;
          return;
        }
        throw error;
      } finally {
        this.loadPromise = undefined;
      }
    })();
    return this.loadPromise;
  }

  private async persistAgents(agents: SavedAcpAgent[]): Promise<void> {
    await writeFileAtomic(this.filePath, `${JSON.stringify({ version: 1, agents }, null, 2)}\n`);
  }
}
