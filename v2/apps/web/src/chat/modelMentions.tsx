import {
  type Account,
  buildModelCatalog,
  type MentionSpan,
  type ModelCatalog,
  type ModelLogin,
  type ModelMention,
  modelSpans,
  NO_MODELS,
  type ProviderDiscovery,
  type RuntimeProjection,
  routeWords,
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

import { accountsFor, USUAL_LOGIN_LABEL, useAccounts } from "../accounts/accounts.js";
import { agentStatus, agentUsable } from "../agent/agentStatus.js";
import { loginOff, type OffList, pickableDiscoveries, useOffList } from "../agent/agentsOff.js";
import { useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { ModelMark, modelMaker } from "../ui/ModelMark.js";
import { linkedText } from "./LinkedText.js";
import "./modelMentions.css";

export {
  agentsOf,
  buildModelCatalog,
  type MentionSpan,
  type ModelMention,
  type ModelRoute,
  mentionText,
  modelSpans,
} from "@zli-v2/contracts";

/**
 * The logins of an agent the person can send work to. The usual login is left out while it cannot run, and it needs no
 * name when it is the only one. Logins with the same name get a number that no other login is called by.
 */
export function loginNames(
  entry: ProviderDiscovery,
  accounts: readonly Account[],
  off: OffList,
): readonly ModelLogin[] {
  const saved = accountsFor(accounts, entry.provider)
    .filter((account) => !loginOff(off, entry.provider, account.id))
    .map((account) => ({ id: account.id, name: account.label }));
  const usual = agentUsable(agentStatus(entry)) && !loginOff(off, entry.provider, USUAL_LOGIN_ACCOUNT_ID);
  if (saved.length === 0) return usual ? [{ id: USUAL_LOGIN_ACCOUNT_ID }] : [];
  const logins = usual ? [{ id: USUAL_LOGIN_ACCOUNT_ID, name: USUAL_LOGIN_LABEL }, ...saved] : saved;
  const taken = new Set(logins.map((login) => login.name));
  return logins.map(({ id, name }) => {
    if (logins.filter((login) => login.name === name).length === 1) return { id, name };
    let number = 1;
    while (taken.has(`${name} (${number})`)) number += 1;
    taken.add(`${name} (${number})`);
    return { id, name: `${name} (${number})` };
  });
}

const catalogs = new WeakMap<readonly ProviderDiscovery[], ModelCatalog>();
const providersOf = (projection: RuntimeProjection | undefined) => projection?.providers;

/** The models `text` names, among every model any agent lists. */
export function useModelSpans(text: string): MentionSpan[] {
  const catalog = useModelCatalog();
  return useMemo(() => modelSpans(text, catalog), [text, catalog]);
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

function replaceRoutes(
  text: string,
  spans: readonly MentionSpan[],
  swap: (route: string, name: string) => string,
): string {
  let shown = "";
  let last = 0;
  for (const { start, end, route } of spans) {
    const nameEnd = end - route.length;
    shown += text.slice(last, nameEnd) + swap(route, text.slice(start, nameEnd));
    last = end;
  }
  return shown + text.slice(last);
}

/**
 * Every route the message box has hidden in this window, with the name it was picked for. A hidden route is its index
 * here, so undo can restore it, and it counts only behind that name: "@Claude Opus" edited to "@Claude Sonnet" must not
 * keep starting Opus.
 */
const hiddenRoutes: { name: string; route: string }[] = [];
const HIDDEN_ROUTE = /[\ufe00-\ufe0f]{4,}/gu;

/**
 * The draft as the message box holds it: a route becomes variation selectors, which have no width and which the caret
 * passes as part of the letter before them. The length stays the same, so a position in one is a position in the other.
 */
export function hideRoutes(draft: string, spans: readonly MentionSpan[]): string {
  return replaceRoutes(draft, spans, (route, name) => {
    if (!route) return "";
    let index = hiddenRoutes.findIndex((hidden) => hidden.route === route && hidden.name === name);
    if (index === -1) index = hiddenRoutes.push({ name, route }) - 1;
    return Array.from(index.toString(16).padStart(route.length, "0"), (digit) =>
      String.fromCharCode(0xfe00 + Number.parseInt(digit, 16)),
    ).join("");
  });
}

function routeBehind(run: string, before: string): string {
  const index = Array.from(run, (char) => (char.charCodeAt(0) - 0xfe00).toString(16)).join("");
  const hidden = hiddenRoutes[Number.parseInt(index, 16)];
  return hidden?.route.length === run.length && before.endsWith(hidden.name) ? hidden.route : "";
}

/** The draft behind the message box's text. */
export function revealRoutes(shown: string): string {
  return shown.replace(HIDDEN_ROUTE, (run, at: number) => routeBehind(run, shown.slice(0, at)));
}

/**
 * The draft after the person changed the box. The route of an edited name is taken out of the box here, because a new
 * value from React would send the caret to the end while they type.
 */
export function draftInBox(box: HTMLTextAreaElement): string {
  const { value } = box;
  for (const { 0: run, index } of [...value.matchAll(HIDDEN_ROUTE)].reverse())
    if (!routeBehind(run, value.slice(0, index))) box.setRangeText("", index, index + run.length, "preserve");
  return revealRoutes(box.value);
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
const routeHint = (route: string) => `Runs on ${routeWords(route)}`;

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
  let named = 0;
  return linkedText(text).flatMap((node) =>
    typeof node === "string"
      ? withSpans(node, modelSpans(node, catalog), ({ model, route }) => {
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
              {route ? <span className="sr-only">, {routeHint(route)}</span> : null}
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
