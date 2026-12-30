import {
  agentNameKey,
  buddiesInOrder,
  type ListedProviderKind,
  type PermissionMode,
  type ProviderDiscovery,
  type RuntimeProjection,
} from "@zli-v2/contracts";

import { BUDDY_COLOR_NAMES, type Buddy, parseBuddy } from "./buddies.js";

/**
 * An agent a chat can bring in: a name, an avatar color, an agent and model, and standing instructions.
 * Buddies join chats this way; teammates saved before buddies existed are read in this shape and turned into buddies.
 */
export type Teammate = {
  id: string;
  name: string;
  buddy: Buddy;
  provider: ListedProviderKind;
  model?: string | undefined;
  /** Read by the teammate before anything else whenever it joins a chat. */
  instructions?: string | undefined;
  permissionMode?: PermissionMode | undefined;
};

export const MAX_TEAMMATES = 12;
export const MAX_TEAMMATE_INSTRUCTIONS = 4_000;
const permissions: readonly PermissionMode[] = ["read-only", "supervised", "full-access"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A teammate name works as an @mention: letters, digits, spaces, dots, dashes and underscores. */
export function cleanTeammateName(value: string): string {
  return value
    .replace(/[^\p{L}\p{N} ._-]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 40);
}

export function parseTeammates(value: unknown): Teammate[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const teammates: Teammate[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || teammates.length >= MAX_TEAMMATES) continue;
    const name = typeof entry.name === "string" ? cleanTeammateName(entry.name) : "";
    const provider = typeof entry.provider === "string" && entry.provider ? entry.provider : "";
    const id = typeof entry.id === "string" && entry.id ? entry.id : "";
    if (!name || !provider || !id || seen.has(agentNameKey(name))) continue;
    seen.add(agentNameKey(name));
    const instructions =
      typeof entry.instructions === "string" && entry.instructions.trim()
        ? entry.instructions.trim().slice(0, MAX_TEAMMATE_INSTRUCTIONS)
        : undefined;
    teammates.push({
      id,
      name,
      // Older settings hold a body or an animal; each maps to its color.
      buddy: parseBuddy(entry.buddy) ?? parseBuddy(entry.animal) ?? "tangerine",
      provider: provider as ListedProviderKind,
      ...(typeof entry.model === "string" && entry.model ? { model: entry.model } : {}),
      ...(instructions ? { instructions } : {}),
      ...(permissions.includes(entry.permissionMode as PermissionMode)
        ? { permissionMode: entry.permissionMode as PermissionMode }
        : {}),
    });
  }
  return teammates;
}

/** The buddy an agent wears when nobody picked one: each agent CLI has its own, so it reads the same everywhere. */
const providerBuddy: Partial<Record<string, Buddy>> = {
  "claude-code": "tangerine",
  codex: "paper",
  droid: "jade",
  "cursor-agent": "sky",
  gemini: "indigo",
  opencode: "slate",
  copilot: "clay",
  kimi: "rose",
  qwen: "slate",
  grok: "butter",
  devin: "lime",
  antigravity: "jade",
  vibe: "tomato",
};

export function defaultBuddy(provider: string): Buddy {
  return providerBuddy[provider] ?? "tangerine";
}

/** The agent's own color, or the first color nobody in `taken` wears yet. */
export function freeBuddy(provider: string, taken: Iterable<Buddy>): Buddy {
  const used = new Set(taken);
  const preferred = defaultBuddy(provider);
  if (!used.has(preferred)) return preferred;
  return BUDDY_COLOR_NAMES.find((color) => !used.has(color)) ?? preferred;
}

/** The guest an agent was started as, found by its name. */
/**
 * The team's buddies, as guests a chat can bring in: each joins on its own agent and model, or on the first agent
 * ZLI finds when the buddy lets ZLI pick, and reads its standing instructions and what it remembers first.
 */
export function buddyGuests(
  projection: Pick<RuntimeProjection, "buddies"> & { providers?: readonly ProviderDiscovery[] | undefined },
): Teammate[] {
  const found = (projection.providers ?? []).find((entry) => entry.status === "found")?.provider;
  const guests: Teammate[] = [];
  for (const buddy of buddiesInOrder(projection)) {
    const provider = buddy.engine.mode === "auto" ? found : buddy.engine.provider;
    if (!provider) continue;
    const notes = buddy.memory.map((note) => `- ${note.text}`);
    const instructions = [
      buddy.instructions?.trim() ?? "",
      notes.length > 0 ? `What you know:\n${notes.join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    guests.push({
      id: buddy.buddyId,
      name: buddy.name,
      buddy: buddy.color,
      provider,
      ...(buddy.engine.mode === "locked" && buddy.engine.model ? { model: buddy.engine.model } : {}),
      ...(instructions ? { instructions: instructions.slice(0, MAX_TEAMMATE_INSTRUCTIONS) } : {}),
      permissionMode: buddy.permissionMode,
    });
  }
  return guests;
}

export function teammateNamed(teammates: readonly Teammate[], name: string | undefined): Teammate | undefined {
  if (!name) return undefined;
  const key = agentNameKey(name);
  return teammates.find((teammate) => agentNameKey(teammate.name) === key);
}

/**
 * The buddy each member of a chat wears. A buddy keeps its own color; anyone else wears their agent's
 * buddy, or the next free color when someone in the chat already has it.
 */
export function roomBuddies(
  members: readonly { id: string; provider: string; name?: string | undefined; buddy?: Buddy | undefined }[],
  teammates: readonly Teammate[],
): Map<string, Buddy> {
  const buddies = new Map<string, Buddy>();
  for (const member of members) {
    const own = teammateNamed(teammates, member.name)?.buddy ?? member.buddy;
    if (own) buddies.set(member.id, own);
  }
  for (const member of members) {
    if (buddies.has(member.id)) continue;
    buddies.set(member.id, freeBuddy(member.provider, buddies.values()));
  }
  return buddies;
}

/** A name nobody in the project has yet: the wanted one, or the same with a number after it. */
export function freeAgentName(wanted: string, taken: Iterable<string | undefined>): string {
  const used = new Set<string>();
  for (const name of taken) if (name) used.add(agentNameKey(name));
  if (!used.has(agentNameKey(wanted))) return wanted;
  for (let number = 2; number < 100; number += 1) {
    const candidate = `${wanted} ${number}`;
    if (!used.has(agentNameKey(candidate))) return candidate;
  }
  return `${wanted} ${Date.now() % 1000}`;
}

/**
 * The names a message opens with, such as "@Owl @Reviewer check this". Names can hold spaces, so the
 * longest name that fits wins. A longer model name wins too: with a teammate called Claude, "@Claude Opus 5"
 * still names the model. Returns the names found and the message after them.
 */
export function leadingMentions(
  text: string,
  names: readonly string[],
  models: readonly string[] = [],
): { names: string[]; rest: string } {
  const sorted = [...names].sort((left, right) => right.length - left.length);
  const found: string[] = [];
  let rest = text.trimStart();
  for (;;) {
    if (!rest.startsWith("@")) break;
    const after = rest.slice(1);
    const match = sorted.find((name) => {
      if (after.length < name.length) return false;
      if (agentNameKey(after.slice(0, name.length)) !== agentNameKey(name)) return false;
      const next = after.charAt(name.length);
      return next === "" || /[\s,:;!?]/u.test(next);
    });
    if (!match) break;
    if (models.some((model) => model.length > match.length && after.startsWith(model))) break;
    if (!found.some((name) => agentNameKey(name) === agentNameKey(match))) found.push(match);
    rest = after
      .slice(match.length)
      .replace(/^[,:;]?\s*/u, "")
      .trimStart();
  }
  return { names: found, rest };
}
