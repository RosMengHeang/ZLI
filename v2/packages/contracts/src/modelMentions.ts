import { type Account, USUAL_LOGIN_ACCOUNT_ID, USUAL_LOGIN_LABEL } from "./accounts.js";
import type { ListedProviderKind, ProviderDiscovery } from "./provider.js";

/**
 * One key for the names agents give the same model: "Opus 5.6", "claude-opus-5-6", and "anthropic/claude-opus-5-6"
 * all come out alike.
 */
export function modelNameKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/^.*\//u, "")
    .replace(/^claude[\s_-]+(?=opus|sonnet|haiku|fable|\d)/u, "")
    .replace(/^gpt[\s-]*(?=\d)/u, "")
    .replace(/^gemini[\s_-]+(?=\d+(?:\.\d+)?[\s_-]+neon$)/u, "")
    .replace(/(?<=(?:^|[\s_-])\d{1,2})-(?=\d{1,2}(?:[\s_-]|$))/gu, ".")
    .split(/[\s_-]+/u)
    .sort()
    .join(" ");
}

/** One place a model can run. `account` is absent when the agent has a single login, so there is nothing to tell apart. */
export type ModelRoute = { provider: string; agent: string; account?: string | undefined };

/** A model a message can name as `@Label`, or as `@Label · Agent · Account` when the person says where it runs. */
export type ModelMention = {
  id: string;
  label: string;
  /** Every way an agent writes it, `label` among them. */
  names: readonly string[];
  /** The agent whose mark stands in when the name does not say who made the model. */
  provider: string;
  routes: readonly ModelRoute[];
  isDefault: boolean;
};

export type ModelCatalog = { models: readonly ModelMention[]; pattern: RegExp | undefined };

export const NO_MODELS: ModelCatalog = { models: [], pattern: undefined };
/** Rows that stand for "whatever the agent picks" name no model. */
const NOT_A_MODEL = /^(?:auto|default)\b/iu;
/** A bare id, which gives way to a written name such as "Opus 5.6". */
const BARE_ID = /^[^\sA-Z]*$/u;

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");

/** Stands between a model's name, the agent, and the account. */
export const ROUTE_MARK = " · ";

/** How a model reads in a message. The agent matches these words to the start_agent tool, so they stay plain text. */
export function mentionText(model: ModelMention, route?: ModelRoute | undefined): string {
  return `@${[model.label, route?.agent, route?.account].filter(Boolean).join(ROUTE_MARK)}`;
}

export const agentsOf = (model: ModelMention) => [...new Set(model.routes.map((route) => route.agent))];

const ONE_LOGIN = [undefined];

/**
 * Every model the agents list, once each, even when they write its name differently. The chat's own agent comes first,
 * so its models keep their place. An agent that lists one model twice, such as through two services, keeps both.
 */
export function buildModelCatalog(
  providers: readonly ProviderDiscovery[] | undefined,
  own?: string | undefined,
  logins: (entry: ProviderDiscovery) => readonly (string | undefined)[] = () => ONE_LOGIN,
): ModelCatalog {
  const byKey = new Map<string, ModelMention & { names: string[]; routes: ModelRoute[] }>();
  const found = (providers ?? []).filter((entry) => entry.status === "found");
  for (const entry of [...found].sort((a, b) => Number(b.provider === own) - Number(a.provider === own))) {
    const routes = logins(entry).map((account) => ({ provider: entry.provider, agent: entry.displayName, account }));
    if (routes.length === 0) continue;
    for (const option of entry.models ?? []) {
      const label = option.label.trim();
      if (!label || NOT_A_MODEL.test(label)) continue;
      const key = modelNameKey(label);
      const known = byKey.get(key);
      if (known && !known.routes.some((route) => route.provider === entry.provider)) {
        known.routes.push(...routes);
        if (!known.names.includes(label)) known.names.push(label);
        if (BARE_ID.test(known.label) && !BARE_ID.test(label)) known.label = label;
        continue;
      }
      if (known?.names.includes(label)) continue;
      byKey.set(known ? label : key, {
        id: option.id,
        label,
        names: [label],
        provider: entry.provider,
        routes: [...routes],
        isDefault: option.isDefault === true,
      });
    }
  }
  if (byKey.size === 0) return NO_MODELS;
  // Longest first, so "GPT-6.3 Astra" is not read as "GPT-6.3" with a word after it.
  const names = [...byKey.values()]
    .flatMap((model) => model.names)
    .sort((a, b) => b.length - a.length)
    .map(escaped);
  return {
    models: [...byKey.values()],
    pattern: new RegExp(`(?<![^\\s([{"'])@(${names.join("|")})(?![\\p{L}\\p{N}_-]|\\.\\p{N})`, "gu"),
  };
}

/** `route` is the text after the name that says where it runs, such as " · Droid · Work", or empty. */
export type MentionSpan = { start: number; end: number; model: ModelMention; route: string };

const MORE_OF_THE_NAME = /^(?:[\p{L}\p{N}_-]|\.\p{N})/u;

/** The longest of `names` written at `at` as " · Name", so "Grok" does not stop "Grok Build" short. */
function routePart(text: string, at: number, names: readonly string[]): string | undefined {
  return names
    .filter((name) => {
      const part = ROUTE_MARK + name;
      return text.startsWith(part, at) && !MORE_OF_THE_NAME.test(text.slice(at + part.length, at + part.length + 3));
    })
    .sort((a, b) => b.length - a.length)[0];
}

export function modelSpans(text: string, catalog: ModelCatalog, accounts: readonly Account[] = []): MentionSpan[] {
  if (!catalog.pattern || !text.includes("@")) return [];
  return Array.from(text.matchAll(catalog.pattern), (match) => {
    const label = match[1] as string;
    const listed = catalog.models.find((candidate) => candidate.names.includes(label)) as ModelMention;
    // Shown as the message writes it, which another list of agents may name differently.
    const model = { ...listed, label };
    const named = match.index + match[0].length;
    let end = named;
    const agent = routePart(text, end, agentsOf(model));
    if (agent) {
      end += ROUTE_MARK.length + agent.length;
      const provider = model.routes.find((route) => route.agent === agent)?.provider ?? "";
      const labels = accounts.flatMap((account) => (account.provider === provider ? account.label : []));
      const account = routePart(text, end, [USUAL_LOGIN_LABEL, ...labels]);
      if (account) end += ROUTE_MARK.length + account.length;
    }
    return { start: match.index, end, model, route: text.slice(named, end) };
  });
}

/** A model a message names, and what start_agent takes to run it where the person picked. */
export type PickedModel = {
  /** As the message writes it, with its place. */
  text: string;
  label: string;
  /** Absent when the person left the place open. */
  place?: { provider: ListedProviderKind; model: string; account?: { id: string; label: string } };
};

export function pickedModels(
  text: string,
  providers: readonly ProviderDiscovery[] | undefined,
  accounts: readonly Account[],
): PickedModel[] {
  if (!text.includes("@")) return [];
  const picks = modelSpans(text, buildModelCatalog(providers), accounts).map((span) => {
    const { label } = span.model;
    const [agent, login] = span.route.split(ROUTE_MARK).filter(Boolean);
    const entry = providers?.find(
      (candidate) =>
        candidate.displayName === agent && span.model.routes.some((route) => route.provider === candidate.provider),
    );
    const models = entry?.status === "found" ? (entry.models ?? []) : [];
    const model =
      models.find((option) => option.label.trim() === label) ??
      models.find((option) => modelNameKey(option.label) === modelNameKey(label));
    const account =
      login === USUAL_LOGIN_LABEL
        ? { id: USUAL_LOGIN_ACCOUNT_ID, label: login }
        : accounts.find((candidate) => candidate.provider === entry?.provider && candidate.label === login);
    return {
      text: text.slice(span.start, span.end),
      label,
      ...(entry && model
        ? {
            place: {
              provider: entry.provider,
              model: model.id,
              ...(account ? { account: { id: account.id, label: account.label } } : {}),
            },
          }
        : {}),
    };
  });
  return [...new Map(picks.map((pick) => [pick.text, pick])).values()];
}

/** What to pass start_agent for a pick. */
export function startArguments({ label, place }: PickedModel): string {
  if (!place) return `model "${label}"`;
  const account =
    place.account && (place.account.id === USUAL_LOGIN_ACCOUNT_ID ? place.account.id : place.account.label);
  return `provider "${place.provider}", model "${place.model}"${account ? `, account "${account}"` : ""}`;
}

/** What an agent reads after a message that names models, because to it "@Opus 5.6" is only a word. */
export function pickedModelsNote(picks: readonly PickedModel[]): string | undefined {
  if (picks.length === 0) return undefined;
  return [
    "[Note from ZLI: the person picked these models from ZLI's list. Each is another agent for you to start, not a name for you.",
    ...picks.map((pick) => `- ${pick.text}: ${startArguments(pick)}`),
    "Give each its part of the work with the start_agent tool of the zli MCP server, with exactly these values. If you do not see that tool, search your tools for it. Do not do its part yourself or answer for it. If it cannot start, tell the person why. If they only talk about the model and want nothing from it, start nothing.]",
  ].join("\n");
}
