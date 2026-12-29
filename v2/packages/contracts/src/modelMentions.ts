import { type Account, USUAL_LOGIN_ACCOUNT_ID, USUAL_LOGIN_LABEL } from "./accounts.js";
import { ListedProviderKind, type ProviderDiscovery } from "./provider.js";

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

/** A login an agent can run under. `name` is absent when it is the only one, so there is nothing to tell apart. */
export type ModelLogin = { id: string; name?: string | undefined };

/** One place a model can run. `accountId` decides; `account` is only its name for the person. */
export type ModelRoute = { provider: string; agent: string; accountId: string; account?: string | undefined };

/** A model a message can name as `@Label`, with a route after it when the person says where it runs. */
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
const ROUTE_IDS = / \[([^[\]/]+)\/([^[\]/]+)\]$/u;

/**
 * How a model reads in a message: "@Claude Opus 5.5 · Droid · Work [droid/<account id>]". Account names can repeat,
 * change, or hold any character, so the ids at the end decide where it runs. ZLI shows only the model's name.
 */
export function mentionText(model: ModelMention, route?: ModelRoute | undefined): string {
  if (!route) return `@${model.label}`;
  const words = [route.agent, route.account]
    .filter(Boolean)
    .join(ROUTE_MARK)
    .replace(/[\s[\]]+/gu, " ")
    .trim();
  return `@${model.label}${ROUTE_MARK}${words} [${route.provider}/${route.accountId}]`;
}

/** A model's name with its route. The name cannot run past another "@", so an earlier mention never swallows it. */
const PLACED = /(?<![^\s([{"'])@((?:(?![\s([{"']@)[^\n·])+?)( · [^\n[\]]+ \[([a-z][\w:.-]*)\/[\w.-]+\])/gu;

/** `text` with the names of its models but not where they run. */
export function withoutRoutes(text: string): string {
  return text.includes(ROUTE_MARK) ? text.replace(PLACED, "@$1") : text;
}

/** The agent and account a route names, in words: "Droid, Work". */
export const routeWords = (route: string) => route.replace(ROUTE_IDS, "").split(ROUTE_MARK).filter(Boolean).join(", ");

export const agentsOf = (model: ModelMention) => [...new Set(model.routes.map((route) => route.agent))];

const USUAL_ONLY: readonly ModelLogin[] = [{ id: USUAL_LOGIN_ACCOUNT_ID }];

/**
 * Every model the agents list, once each, even when they write its name differently. The chat's own agent comes first,
 * so its models keep their place. An agent that lists one model twice, such as through two services, keeps both.
 */
export function buildModelCatalog(
  providers: readonly ProviderDiscovery[] | undefined,
  own?: string | undefined,
  logins: (entry: ProviderDiscovery) => readonly ModelLogin[] = () => USUAL_ONLY,
): ModelCatalog {
  const byKey = new Map<string, ModelMention & { names: string[]; routes: ModelRoute[] }>();
  const found = (providers ?? []).filter((entry) => entry.status === "found");
  for (const entry of [...found].sort((a, b) => Number(b.provider === own) - Number(a.provider === own))) {
    const routes = logins(entry).map((login) => ({
      provider: entry.provider,
      agent: entry.displayName,
      accountId: login.id,
      account: login.name,
    }));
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

/** `route` is the text after the name that says where it runs, or empty. */
export type MentionSpan = { start: number; end: number; model: ModelMention; route: string };

/** The models `text` names. One with a route is found without the catalog, which may be old or not loaded yet. */
export function modelSpans(text: string, catalog: ModelCatalog): MentionSpan[] {
  if (!text.includes("@")) return [];
  const spans = Array.from(text.matchAll(PLACED), (match): MentionSpan => {
    const [whole, label = "", route = "", provider = ""] = match;
    const key = modelNameKey(label);
    const listed =
      catalog.models.find((candidate) => candidate.names.includes(label)) ??
      catalog.models.find((candidate) => candidate.names.some((name) => modelNameKey(name) === key));
    return {
      start: match.index,
      end: match.index + whole.length,
      // Shown as the message writes it, which another list of agents may name differently.
      model: listed
        ? { ...listed, label }
        : { id: label, label, names: [label], provider, routes: [], isDefault: false },
      route,
    };
  });
  for (const match of catalog.pattern ? text.matchAll(catalog.pattern) : []) {
    const [whole, label = ""] = match;
    const [start, end] = [match.index, match.index + whole.length];
    const listed = catalog.models.find((candidate) => candidate.names.includes(label));
    if (listed && !spans.some((span) => start < span.end && end > span.start))
      spans.push({ start, end, model: { ...listed, label }, route: "" });
  }
  return spans.sort((a, b) => a.start - b.start);
}

/** A model a message names, and what start_agent takes to run it where the person picked. */
export type PickedModel = {
  /** As the person knows it, such as "@Claude Opus 5.5 · Droid · Work". */
  text: string;
  label: string;
  /** Absent when the person left the place open. */
  place?: { provider: ListedProviderKind; model: string; account: { id: string; label: string; removed: boolean } };
};

/** `accounts` is undefined when ZLI could not read them, which does not mean the picked one was removed. */
export function pickedModels(
  text: string,
  providers: readonly ProviderDiscovery[] | undefined,
  accounts: readonly Account[] | undefined,
): PickedModel[] {
  if (!text.includes("@")) return [];
  const picks = new Map<string, PickedModel>();
  for (const { start, end, model, route } of modelSpans(text, buildModelCatalog(providers))) {
    const { label } = model;
    const written = text.slice(start, end);
    const ids = ROUTE_IDS.exec(route);
    const provider = ListedProviderKind.safeParse(ids?.[1]);
    const id = ids?.[2];
    if (!provider.success || !id) {
      picks.set(written, { text: `@${label}`, label });
      continue;
    }
    const entry = providers?.find((candidate) => candidate.provider === provider.data);
    const models = entry?.status === "found" ? (entry.models ?? []) : [];
    const option =
      models.find((candidate) => candidate.label.trim() === label) ??
      models.find((candidate) => modelNameKey(candidate.label) === modelNameKey(label));
    const usual = id === USUAL_LOGIN_ACCOUNT_ID;
    const saved = accounts?.find((account) => account.id === id && account.provider === provider.data);
    picks.set(written, {
      text: written.replace(ROUTE_IDS, ""),
      label,
      place: {
        provider: provider.data,
        model: option?.id ?? label,
        account: {
          id,
          label: usual ? USUAL_LOGIN_LABEL : (saved?.label ?? id),
          removed: !usual && accounts !== undefined && !saved,
        },
      },
    });
  }
  return [...picks.values()];
}

/** What to pass start_agent for a pick. */
export function startArguments({ label, place }: PickedModel): string {
  if (!place) return `model "${label}"`;
  return `provider "${place.provider}", model "${place.model}", account "${place.account.id}"`;
}

/** What an agent reads after a message that names models, because to it "@Opus 5.6" is only a word. */
export function pickedModelsNote(picks: readonly PickedModel[]): string | undefined {
  if (picks.length === 0) return undefined;
  return [
    "[Note from ZLI: the person picked these models from ZLI's list. Each is another agent for you to start, not a name for you.",
    ...picks.map((pick) =>
      pick.place?.account.removed
        ? `- ${pick.text}: this account was removed from ZLI, so it cannot start. Tell the person to pick again.`
        : `- ${pick.text}: ${startArguments(pick)}`,
    ),
    "Give each its part of the work with the start_agent tool of the zli MCP server, with exactly these values. If you do not see that tool, search your tools for it. Do not do its part yourself or answer for it. If it cannot start, tell the person why. If they only talk about the model and want nothing from it, start nothing.]",
  ].join("\n");
}
