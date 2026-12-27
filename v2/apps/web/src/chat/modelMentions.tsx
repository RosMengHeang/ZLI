import {
  type Account,
  type ProviderDiscovery,
  type RuntimeProjection,
  USUAL_LOGIN_ACCOUNT_ID,
} from "@zli-v2/contracts";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";

import { accountsFor, savedAccounts, USUAL_LOGIN_LABEL, useAccounts, useSavedAccounts } from "../accounts/accounts.js";
import { agentStatus, agentUsable } from "../agent/agentStatus.js";
import { loginOff, type OffList, pickableDiscoveries, useOffList } from "../agent/agentsOff.js";
import { useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { ModelMark, modelMaker } from "../ui/ModelMark.js";
import { linkedText } from "./LinkedText.js";
import "./modelMentions.css";

/** One place a model can run. `account` is absent when the agent has a single login, so there is nothing to tell apart. */
export type ModelRoute = { provider: string; agent: string; account?: string | undefined };

/** A model a message can name as `@Label`, or as `@Label · Agent · Account` when the person says where it runs. */
export type ModelMention = {
  id: string;
  label: string;
  /** The agent whose mark stands in when the name does not say who made the model. */
  provider: string;
  routes: readonly ModelRoute[];
  isDefault: boolean;
};

export type ModelCatalog = { models: readonly ModelMention[]; pattern: RegExp | undefined };

const NO_MODELS: ModelCatalog = { models: [], pattern: undefined };
/** Rows that stand for "whatever the agent picks" name no model. */
const NOT_A_MODEL = /^(?:auto|default)\b/iu;

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");

const ROUTE_MARK = " · ";

/** How a model reads in a message. The agent matches these words to the start_agent tool, so they stay plain text. */
export function mentionText(model: ModelMention, route?: ModelRoute | undefined): string {
  return `@${[model.label, route?.agent, route?.account].filter(Boolean).join(ROUTE_MARK)}`;
}

export const agentsOf = (model: ModelMention) => [...new Set(model.routes.map((route) => route.agent))];

const ONE_LOGIN = [undefined];

/**
 * The logins of an agent the person can send work to, by the names start_agent takes. The usual login is left out
 * while it cannot run, and one login on its own needs no name.
 */
export function loginNames(
  entry: ProviderDiscovery,
  accounts: readonly Account[],
  off: OffList,
): readonly (string | undefined)[] {
  const saved = accountsFor(accounts, entry.provider)
    .filter((account) => !loginOff(off, entry.provider, account.id))
    .map((account) => account.label);
  const usual = agentUsable(agentStatus(entry)) && !loginOff(off, entry.provider, USUAL_LOGIN_ACCOUNT_ID);
  if (saved.length === 0) return usual ? ONE_LOGIN : [];
  return usual ? [USUAL_LOGIN_LABEL, ...saved] : saved;
}

/** Every model the agents list, one per name. The chat's own agent comes first, so its models keep their place. */
export function buildModelCatalog(
  providers: readonly ProviderDiscovery[] | undefined,
  own?: string | undefined,
  logins: (entry: ProviderDiscovery) => readonly (string | undefined)[] = () => ONE_LOGIN,
): ModelCatalog {
  const byLabel = new Map<string, ModelMention & { routes: ModelRoute[] }>();
  const found = (providers ?? []).filter((entry) => entry.status === "found");
  for (const entry of [...found].sort((a, b) => Number(b.provider === own) - Number(a.provider === own))) {
    const routes = logins(entry).map((account) => ({ provider: entry.provider, agent: entry.displayName, account }));
    if (routes.length === 0) continue;
    for (const option of entry.models ?? []) {
      const label = option.label.trim();
      if (!label || NOT_A_MODEL.test(label)) continue;
      const known = byLabel.get(label);
      if (known) {
        if (!known.routes.some((route) => route.provider === entry.provider)) known.routes.push(...routes);
        continue;
      }
      byLabel.set(label, {
        id: option.id,
        label,
        provider: entry.provider,
        routes: [...routes],
        isDefault: option.isDefault === true,
      });
    }
  }
  if (byLabel.size === 0) return NO_MODELS;
  // Longest first, so "GPT-6.3 Astra" is not read as "GPT-6.3" with a word after it.
  const names = [...byLabel.keys()].sort((a, b) => b.length - a.length).map(escaped);
  return {
    models: [...byLabel.values()],
    pattern: new RegExp(`(?<![^\\s([{"'])@(${names.join("|")})(?![\\p{L}\\p{N}_-]|\\.\\p{N})`, "gu"),
  };
}

const catalogs = new WeakMap<readonly ProviderDiscovery[], ModelCatalog>();
const providersOf = (projection: RuntimeProjection | undefined) => projection?.providers;

/** The models `text` names, among every model any agent lists. */
export function useModelSpans(text: string): MentionSpan[] {
  const catalog = useModelCatalog();
  const accounts = useSavedAccounts();
  return useMemo(() => modelSpans(text, catalog, accounts), [text, catalog, accounts]);
}

function useModelCatalog(): ModelCatalog {
  return catalogOf(useRuntimeSelector(providersOf));
}

function catalogOf(providers: readonly ProviderDiscovery[] | undefined): ModelCatalog {
  if (!providers) return NO_MODELS;
  let catalog = catalogs.get(providers);
  if (!catalog) {
    catalog = buildModelCatalog(providers);
    catalogs.set(providers, catalog);
  }
  return catalog;
}

/** The models "@" offers: those of agents with a login that can run now and is not switched off. */
export function useOfferedModels(own: string | undefined): readonly ModelMention[] {
  const providers = useRuntimeSelector(providersOf);
  const off = useOffList();
  const { accounts } = useAccounts();
  return useMemo(
    () =>
      buildModelCatalog(pickableDiscoveries(providers, off, accounts), own, (entry) => loginNames(entry, accounts, off))
        .models,
    [providers, off, accounts, own],
  );
}

const compact = (text: string) => text.toLowerCase().replace(/[\s_-]+/gu, "");

const MODEL_LIMIT = 6;

/**
 * Models for an "@" query. Any word of the name can start it, and spaces can be left out, so "opus" and
 * "opus5" both find Claude Opus 5. With no query, one model for each agent, as a hint that they are there.
 */
export function matchModels(query: string, models: readonly ModelMention[], limit = MODEL_LIMIT): ModelMention[] {
  const wanted = compact(query);
  if (!wanted) {
    const first = new Map<string, ModelMention>();
    for (const model of models) {
      const held = first.get(model.provider);
      if (!held || (model.isDefault && !held.isDefault)) first.set(model.provider, model);
    }
    return [...first.values()].slice(0, 4);
  }
  return models
    .filter((model) =>
      [...model.label.matchAll(/[^\s_-]+/gu)].some((word) => compact(model.label.slice(word.index)).startsWith(wanted)),
    )
    .slice(0, limit);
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
    const model = catalog.models.find((candidate) => candidate.label === match[1]) as ModelMention;
    const named = match.index + match[0].length;
    let end = named;
    const agent = routePart(text, end, agentsOf(model));
    if (agent) {
      end += ROUTE_MARK.length + agent.length;
      const provider = model.routes.find((route) => route.agent === agent)?.provider ?? "";
      const labels = accountsFor(accounts, provider).map((account) => account.label);
      const account = routePart(text, end, [USUAL_LOGIN_LABEL, ...labels]);
      if (account) end += ROUTE_MARK.length + account.length;
    }
    return { start: match.index, end, model, route: text.slice(named, end) };
  });
}

/** `text` with its model names but not where they run, for a chat's title. */
export function withoutRoutes(text: string, providers: readonly ProviderDiscovery[] | undefined): string {
  if (!text.includes(ROUTE_MARK.trim())) return text;
  return replaceRoutes(text, modelSpans(text, catalogOf(providers), savedAccounts()), () => "");
}

function replaceRoutes(text: string, spans: readonly MentionSpan[], swap: (route: string) => string): string {
  let shown = "";
  let last = 0;
  for (const { end, route } of spans) {
    shown += text.slice(last, end - route.length) + swap(route);
    last = end;
  }
  return shown + text.slice(last);
}

/** Every route the message box has hidden in this window. A hidden route is its index here, so undo can restore it. */
const hiddenRoutes: string[] = [];
const HIDDEN_ROUTE = /[\ufe00-\ufe0f]{4,}/gu;

/**
 * The draft as the message box holds it: a route becomes variation selectors, which have no width and which the caret
 * passes as part of the letter before them. The length stays the same, so a position in one is a position in the other.
 */
export function hideRoutes(draft: string, spans: readonly MentionSpan[]): string {
  return replaceRoutes(draft, spans, (route) => {
    if (!route) return "";
    let index = hiddenRoutes.indexOf(route);
    if (index === -1) index = hiddenRoutes.push(route) - 1;
    return Array.from(index.toString(16).padStart(route.length, "0"), (digit) =>
      String.fromCharCode(0xfe00 + Number.parseInt(digit, 16)),
    ).join("");
  });
}

/** The draft behind the message box's text. */
export function revealRoutes(shown: string): string {
  return shown.replace(HIDDEN_ROUTE, (run) => {
    const index = Array.from(run, (char) => (char.charCodeAt(0) - 0xfe00).toString(16)).join("");
    const route = hiddenRoutes[Number.parseInt(index, 16)];
    return route?.length === run.length ? route : "";
  });
}

/** Copy and Cut take the words of a hidden route, so they still mean something outside this box. */
export function copyWithRoutes(event: ClipboardEvent<HTMLTextAreaElement>): void {
  const { selectionStart, selectionEnd, value } = event.currentTarget;
  const shown = value.slice(selectionStart, selectionEnd);
  const text = revealRoutes(shown);
  if (text === shown) return;
  event.preventDefault();
  event.clipboardData.setData("text/plain", text);
  // The browser's own delete keeps undo working.
  if (event.type === "cut") document.execCommand("delete");
}

/** Where a named model runs, in words: "Runs on Droid, Work". */
const routeHint = (route: string) => `Runs on ${route.split(ROUTE_MARK).filter(Boolean).join(", ")}`;

/**
 * Backspace right after a model's name takes the whole name. Selecting it and leaving the key to the browser keeps
 * undo working.
 */
export function selectNameBeforeCaret(event: KeyboardEvent<HTMLTextAreaElement>, spans: readonly MentionSpan[]): void {
  if (event.key !== "Backspace" || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const { selectionStart, selectionEnd } = event.currentTarget;
  if (selectionStart !== selectionEnd) return;
  const named = spans.find((span) => span.end === selectionStart);
  if (named) event.currentTarget.setSelectionRange(named.start, named.end);
}

function withSpans(text: string, spans: readonly MentionSpan[], draw: (span: MentionSpan) => ReactNode): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const span of spans) {
    if (span.start > last) nodes.push(text.slice(last, span.start));
    nodes.push(draw(span));
    last = span.end;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

const mentionClass = (model: ModelMention) => `model-mention is-${modelMaker(model.id, model.label) ?? "unknown"}`;

/** A sent message's words, with its links, and the models it names as their logo and name. */
export function MessageText({ text }: { text: string }) {
  const catalog = useModelCatalog();
  const accounts = useSavedAccounts();
  let named = 0;
  return linkedText(text).flatMap((node) =>
    typeof node === "string"
      ? withSpans(node, modelSpans(node, catalog, accounts), ({ model, route }) => {
          const space = model.label.search(/\s/u);
          const head = space === -1 ? model.label : model.label.slice(0, space);
          named += 1;
          return (
            <span
              key={`model-${named}`}
              className={mentionClass(model)}
              data-tooltip={route ? routeHint(route) : undefined}
              data-tooltip-side="top"
            >
              {/* The logo never ends a line without the first word of its name. */}
              <span className="model-mention-head">
                <ModelMark id={model.id} label={model.label} agent={model.provider} size={14} />
                {head}
              </span>
              {model.label.slice(head.length)}
              {route ? <span className="sr-only">{route}</span> : null}
            </span>
          );
        })
      : [node],
  );
}

/**
 * Draws the message box's text over it, because a text box cannot hold a logo or a second color. The box keeps
 * the real text, caret, and selection, so every character here must be exactly as wide as it is there: the logo
 * takes the place of the "@", and the name is thickened with a stroke instead of a heavier, wider weight. `text` is
 * what the box holds, with routes hidden; resting the pointer on a name tells its route.
 */
export function MentionLayer({
  text,
  spans,
  textareaRef,
}: {
  text: string;
  spans: readonly MentionSpan[];
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: new text can scroll the box without a scroll event yet.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    const layer = layerRef.current;
    if (!textarea || !layer) return;
    const follow = () => {
      layer.scrollTop = textarea.scrollTop;
    };
    // The box is on top for the pointer, so it carries the hint for the name drawn under it.
    const hint = ({ clientX: x, clientY: y }: PointerEvent) => {
      const under = [...layer.querySelectorAll<HTMLElement>("[data-route]")].find((name) =>
        [...name.getClientRects()].some((at) => x >= at.left && x <= at.right && y >= at.top && y <= at.bottom),
      );
      textarea.title = under?.dataset.route ?? "";
    };
    follow();
    textarea.addEventListener("scroll", follow);
    textarea.addEventListener("pointermove", hint);
    return () => {
      textarea.removeEventListener("scroll", follow);
      textarea.removeEventListener("pointermove", hint);
      textarea.title = "";
    };
  }, [text, textareaRef]);
  return (
    <div className="composer-mentions" ref={layerRef} aria-hidden="true">
      {withSpans(text, spans, ({ start, end, model, route }) => (
        <span key={start} className={mentionClass(model)} data-route={route ? routeHint(route) : undefined}>
          <span className="model-mention-slot">
            @
            <ModelMark id={model.id} label={model.label} agent={model.provider} size={12} />
          </span>
          {model.label}
          {text.slice(end - route.length, end)}
        </span>
      ))}
      {/* A line break at the very end only gets its line once something follows it. */}
      {"\u200b"}
    </div>
  );
}
