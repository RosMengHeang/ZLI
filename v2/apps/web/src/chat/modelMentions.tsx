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
  useCallback,
  useLayoutEffect,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { accountsFor, USUAL_LOGIN_LABEL, useAccounts } from "../accounts/accounts.js";
import { agentStatus, agentUsable } from "../agent/agentStatus.js";
import { loginOff, type OffList, pickableDiscoveries, useOffList } from "../agent/agentsOff.js";
import { useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { Icon } from "../ui/Icon.js";
import { ModelMark, modelMaker } from "../ui/ModelMark.js";
import { shortcutText } from "../ui/shortcuts.js";
import { skillSpans } from "./composerTriggers.js";
import { linkedText, linkSpans } from "./LinkedText.js";
import { hostOf, SiteIcon, useOpenWebLink } from "./Sources.js";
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

/** Something the text names that is drawn as an icon and a name: a model, a skill, or a web address. */
export type NameSpan = { start: number; end: number } & (
  | { kind: "model"; model: ModelMention; route: string }
  | { kind: "skill"; name: string }
  | { kind: "link"; url: string }
);

const modelName = (span: MentionSpan): NameSpan => ({ kind: "model", ...span });
const linkNames = (text: string): NameSpan[] => linkSpans(text).map((span) => ({ kind: "link", ...span }));

/** What `text` names, in order. A name inside another, such as a "$name" in an address, is part of that one. */
export function nameSpans(text: string, models: readonly MentionSpan[], skillNames: ReadonlySet<string>): NameSpan[] {
  const found: NameSpan[] = [
    ...linkNames(text),
    ...models.map(modelName),
    ...skillSpans(text, skillNames).map((span): NameSpan => ({ kind: "skill", ...span })),
  ].sort((a, b) => a.start - b.start);
  let last = 0;
  return found.filter((span) => {
    if (span.start < last) return false;
    last = span.end;
    return true;
  });
}

/** The letters of "https://" that stay in the box. They are as wide as the site's icon, which is drawn over them. */
const LINK_SLOT = 3;
const schemeEnd = (span: { start: number; url: string }) => span.start + span.url.indexOf("//") + 2;

/** Stands in the box for the "$" of a skill, which is too narrow to draw an icon over. */
const WIDE_DOLLAR = "\uff04";
const WIDE_DOLLARS = /(?<!\S)\uff04(?=[a-zA-Z])/gu;

/** The part of a name the message box holds as something else: where a model runs, the rest of "https://", the "$". */
function hiddenPart(span: NameSpan): { start: number; end: number } {
  if (span.kind === "model") return { start: span.end - span.route.length, end: span.end };
  if (span.kind === "link") return { start: span.start + LINK_SLOT, end: schemeEnd(span) };
  return { start: span.start, end: span.start + 1 };
}

function replaceHidden(
  text: string,
  spans: readonly NameSpan[],
  swap: (hidden: string, span: NameSpan, name: string) => string,
): string {
  let shown = "";
  let last = 0;
  for (const span of spans) {
    const { start, end } = hiddenPart(span);
    shown += text.slice(last, start) + swap(text.slice(start, end), span, text.slice(span.start, start));
    last = end;
  }
  return shown + text.slice(last);
}

/**
 * Every part the message box has hidden in this window, with the name before it. A hidden part is its index here, so
 * undo can restore it, and it counts only behind that name: "@Claude Opus" edited to "@Claude Sonnet" must not
 * keep starting Opus.
 */
const hiddenRoutes: { name: string; route: string }[] = [];
const HIDDEN_ROUTE = /[\ufe00-\ufe0f]{4,}/gu;

/**
 * The draft as the message box holds it: a hidden part becomes variation selectors, which have no width and which the
 * caret passes as part of the letter before them. The length stays the same, so a position in one is a position in the other.
 */
export function hideRoutes(draft: string, spans: readonly NameSpan[]): string {
  return replaceHidden(draft, spans, (route, { kind }, name) => {
    if (kind === "skill") return WIDE_DOLLAR;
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
  const text = shown.replace(WIDE_DOLLARS, () => "$");
  return text.replace(HIDDEN_ROUTE, (run, at: number) => routeBehind(run, text.slice(0, at)));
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

/** What the draft names, and the draft as the message box holds it. */
export function useBoxNames(
  draft: string,
  skillNames: ReadonlySet<string>,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
): { names: readonly NameSpan[]; shown: string } {
  const catalog = useModelCatalog();
  const namesIn = useCallback(
    (text: string) => nameSpans(text, modelSpans(text, catalog), skillNames),
    [catalog, skillNames],
  );
  const names = useMemo(() => namesIn(draft), [namesIn, draft]);
  const shown = hideRoutes(draft, names);
  const typed = useRef<{ value: string; caret: number }>(undefined);
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const insert = (event: InputEvent) => insertNamesHidden(event, textarea, namesIn);
    const remember = () => {
      typed.current = { value: textarea.value, caret: textarea.selectionStart };
    };
    textarea.addEventListener("beforeinput", insert);
    textarea.addEventListener("input", remember);
    return () => {
      textarea.removeEventListener("beforeinput", insert);
      textarea.removeEventListener("input", remember);
    };
  }, [textareaRef, namesIn]);
  // An edit can still make or break an address, such as deleting the last letter of its host. The box then gets a new
  // value, which sends the caret to the end.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    const last = typed.current;
    typed.current = undefined;
    if (!textarea || !last || last.value === shown || revealRoutes(last.value) !== draft) return;
    textarea.setSelectionRange(last.caret, last.caret);
  }, [draft, shown, textareaRef]);
  return { names, shown };
}

/**
 * Typing or pasting an address or a skill puts it in the box with its "https://" or "$" already swapped. Swapping it
 * afterwards would replace the box's value, which throws away the browser's undo history.
 */
function insertNamesHidden(
  event: InputEvent,
  textarea: HTMLTextAreaElement,
  namesIn: (text: string) => readonly NameSpan[],
): void {
  if (!event.cancelable || event.isComposing) return;
  if (event.inputType !== "insertText" && event.inputType !== "insertFromPaste") return;
  const data = (event.data ?? event.dataTransfer?.getData("text/plain") ?? "").replace(/\r\n?/gu, "\n");
  if (!data) return;
  const { selectionStart, selectionEnd, value } = textarea;
  const next = value.slice(0, selectionStart) + data + value.slice(selectionEnd);
  const draft = revealRoutes(next);
  const hidden = hideRoutes(draft, namesIn(draft));
  if (hidden === next || hidden.length !== next.length) return;
  const insertEnd = selectionStart + data.length;
  if (hidden.slice(insertEnd) !== next.slice(insertEnd)) return;
  let from = 0;
  while (from < selectionStart && hidden[from] === next[from]) from += 1;
  // The browser cannot select from between a letter and the selectors on it, only from the letter.
  while (from > 0 && /[\ufe00-\ufe0f]/u.test(value[from] ?? "")) from -= 1;
  event.preventDefault();
  textarea.setSelectionRange(from, selectionEnd);
  document.execCommand("insertText", false, hidden.slice(from, insertEnd));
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
 * Backspace right after a model's or a skill's name takes the whole name. An address is edited letter by letter, and
 * only its hidden "https://" goes at once. Selecting it and leaving the key to the browser keeps undo working.
 */
export function selectNameBeforeCaret(event: KeyboardEvent<HTMLTextAreaElement>, spans: readonly NameSpan[]): void {
  if (event.key !== "Backspace" || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const { selectionStart, selectionEnd } = event.currentTarget;
  if (selectionStart !== selectionEnd) return;
  const named = spans.find((span) => (span.kind === "link" ? schemeEnd(span) : span.end) === selectionStart);
  if (named) event.currentTarget.setSelectionRange(named.start, selectionStart);
}

function withSpans(text: string, spans: readonly NameSpan[], draw: (span: NameSpan) => ReactNode): ReactNode[] {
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

/** A sent message's words, with its links, and the models and skills it names as their icon and name. */
export function MessageText({ text, skills }: { text: string; skills: ReadonlySet<string> }) {
  const catalog = useModelCatalog();
  let named = 0;
  return linkedText(text).flatMap((node) =>
    typeof node === "string"
      ? withSpans(node, nameSpans(node, modelSpans(node, catalog), skills), (span) => {
          named += 1;
          if (span.kind === "link") return null;
          if (span.kind === "skill") {
            return (
              <SentName
                key={`name-${named}`}
                className="model-mention"
                name={span.name}
                icon={<Icon name="puzzle" size={14} aria-hidden="true" />}
                hint={`Asked for the ${span.name} skill`}
              />
            );
          }
          const { model, route } = span;
          return (
            <SentName
              key={`name-${named}`}
              className={mentionClass(model)}
              name={model.label}
              icon={<ModelMark id={model.id} label={model.label} agent={model.provider} size={14} />}
              hint={route ? routeHint(route) : undefined}
              spoken={route ? `, ${routeHint(route)}` : undefined}
            />
          );
        })
      : [node],
  );
}

function SentName({
  className,
  name,
  icon,
  hint,
  spoken,
}: {
  className: string;
  name: string;
  icon: ReactNode;
  hint: string | undefined;
  spoken?: string | undefined;
}) {
  const space = name.search(/\s/u);
  const head = space === -1 ? name : name.slice(0, space);
  return (
    <span className={className} data-tooltip={hint} data-tooltip-side="top">
      {/* The logo never ends a line without the first word of its name. */}
      <span className="model-mention-head">
        {icon}
        {head}
      </span>
      {name.slice(head.length)}
      {spoken ? <span className="sr-only">{spoken}</span> : null}
    </span>
  );
}

/** Long enough that an address typed by hand is whole before its site's icon is asked for. */
const SETTLE_MS = 400;

function LinkIcon({ url }: { url: string }) {
  const host = hostOf(url);
  const [settled, setSettled] = useState<string>();
  useEffect(() => {
    const timer = setTimeout(() => setSettled(host), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [host]);
  return settled === host ? <SiteIcon key={host} host={host} /> : <Icon name="globe" size={12} />;
}

/** How a name looks in the message box, the characters its icon is drawn over, and what resting on it says. */
function boxLook(span: NameSpan): { className: string; slot: number; icon: ReactNode; hint?: string | undefined } {
  switch (span.kind) {
    case "model":
      return {
        className: mentionClass(span.model),
        slot: 1,
        icon: <ModelMark id={span.model.id} label={span.model.label} agent={span.model.provider} size={12} />,
        hint: span.route ? routeHint(span.route) : undefined,
      };
    case "skill":
      return { className: "model-mention is-skill", slot: 1, icon: <Icon name="puzzle" size={12} /> };
    case "link":
      return {
        className: "model-mention is-link",
        slot: LINK_SLOT,
        icon: <LinkIcon url={span.url} />,
        hint: `${span.url}\n${shortcutText("Mod")}+click to open`,
      };
  }
}

/**
 * Draws the message box's text over it, because a text box cannot hold a logo or a second color. The box keeps
 * the real text, caret, and selection, so every character here must be exactly as wide as it is there: the icon
 * takes the place of the "@", the wide "$", or the start of "https://", and a name is thickened with a stroke instead of a
 * heavier, wider weight. `text` is what the box holds, with hidden parts hidden.
 */
export function MentionLayer({
  text,
  spans,
  textareaRef,
}: {
  text: string;
  spans: readonly NameSpan[];
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const openLink = useOpenWebLink();
  // biome-ignore lint/correctness/useExhaustiveDependencies: new text can scroll the box without a scroll event yet.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    const layer = layerRef.current;
    if (!textarea || !layer) return;
    const follow = () => {
      layer.scrollTop = textarea.scrollTop;
    };
    // The box is on top for the pointer, so it carries the hint and the click for the name drawn under it.
    const nameAt = ({ clientX: x, clientY: y }: MouseEvent) =>
      [...layer.querySelectorAll<HTMLElement>(".model-mention")].find((name) =>
        [...name.getClientRects()].some((at) => x >= at.left && x <= at.right && y >= at.top && y <= at.bottom),
      );
    const hint = (event: MouseEvent) => {
      textarea.title = nameAt(event)?.dataset.hint ?? "";
    };
    const click = (event: MouseEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      const url = nameAt(event)?.dataset.url;
      if (url) openLink(url);
    };
    follow();
    textarea.addEventListener("scroll", follow);
    textarea.addEventListener("pointermove", hint);
    textarea.addEventListener("click", click);
    return () => {
      textarea.removeEventListener("scroll", follow);
      textarea.removeEventListener("pointermove", hint);
      textarea.removeEventListener("click", click);
      textarea.title = "";
    };
  }, [text, textareaRef, openLink]);
  let drawn = 0;
  return (
    <div className="composer-mentions" ref={layerRef} aria-hidden="true">
      {withSpans(text, spans, (span) => {
        const { className, slot, icon, hint } = boxLook(span);
        drawn += 1;
        return (
          // Counted, not placed, so typing before a name does not draw its icon anew.
          <span
            key={`${span.kind}-${drawn}`}
            className={className}
            data-hint={hint}
            data-url={span.kind === "link" ? span.url : undefined}
          >
            <span className="model-mention-slot">
              {text.slice(span.start, span.start + slot)}
              {icon}
            </span>
            {text.slice(span.start + slot, span.end)}
          </span>
        );
      })}
      {/* A line break at the very end only gets its line once something follows it. */}
      {"\u200b"}
    </div>
  );
}
