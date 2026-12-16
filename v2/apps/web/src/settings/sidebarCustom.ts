import type { SidebarView } from "./appSettings.js";

/** The buttons at the top of the sidebar. */
export const SIDEBAR_TOOLS = ["search", "new", "add", "buddies", "prs"] as const;
export type SidebarToolId = (typeof SIDEBAR_TOOLS)[number];

/** What a chat can show besides its title and its state, which always show. */
export const CHAT_DETAILS = ["time", "project", "branch", "pr", "changes", "agent"] as const;
export type ChatDetail = (typeof CHAT_DETAILS)[number];
export type ChatPart = "title" | ChatDetail;

/** Pieces on lines, in order. A piece on no line is hidden, and a line always has a piece. */
export type Lines<Item> = readonly (readonly Item[])[];
/** A line by its place from the top, a new one under the last, or away from the sidebar. */
export type LineTarget = number | "new" | "hidden";

/** How the person set up the sidebar. Each part stays unset until they change it. */
export type SidebarCustom = {
  toolbar?: Lines<SidebarToolId>;
  /** The looks picked for single buttons. */
  looks?: Readonly<Partial<Record<SidebarToolId, Partial<ToolLook>>>>;
  chat?: Lines<ChatPart>;
};

/** How a button looks: with a box around it or not, and long with its name or short with only its icon. */
export type ToolLook = { box: boolean; long: boolean };

/** The sidebar as ZLI ships it. */
export const DEFAULT_SIDEBAR_CUSTOM: SidebarCustom = {};

const USUAL_TOOLBAR: Lines<SidebarToolId> = [["search", "new", "add"], ["buddies"], ["prs"]];
/** Where each detail goes when a click shows it, rather than a drag. */
const CHAT_HOME: Lines<ChatPart> = [
  ["agent", "title", "changes", "time"],
  ["project", "pr", "branch"],
];
/** What each view shows until the person arranges it themselves. */
const usualChat = (view: SidebarView): Lines<ChatPart> =>
  view === "projects"
    ? [["title", "time"]]
    : [
        ["agent", "title", "time"],
        ["project", "pr", "branch"],
      ];

export const toolbarLines = (custom: SidebarCustom): Lines<SidebarToolId> => custom.toolbar ?? USUAL_TOOLBAR;
export const chatLines = (custom: SidebarCustom, view: SidebarView): Lines<ChatPart> => custom.chat ?? usualChat(view);

const BOXED: readonly SidebarToolId[] = ["search", "new", "add"];

/**
 * A button's look on its line. One button on a line is long: the one picked, or else Search, or else the first.
 * The others are short.
 */
export function toolLook(custom: SidebarCustom, tool: SidebarToolId, line: readonly SidebarToolId[]): ToolLook {
  const looks = custom.looks ?? {};
  const usual = line.includes("search") ? "search" : line[0];
  const long = line.find((entry) => looks[entry]?.long) ?? (usual && looks[usual]?.long !== false ? usual : undefined);
  return { box: looks[tool]?.box ?? BOXED.includes(tool), long: tool === long };
}

export const withBox = (custom: SidebarCustom, tool: SidebarToolId, box: boolean): SidebarCustom => ({
  ...custom,
  looks: { ...custom.looks, [tool]: { ...custom.looks?.[tool], box } },
});

/** Makes a button long or short. A long one takes over from the long one on its line. */
export function withLong(
  custom: SidebarCustom,
  tool: SidebarToolId,
  line: readonly SidebarToolId[],
  long: boolean,
): SidebarCustom {
  const looks = { ...custom.looks };
  if (long)
    for (const entry of line) {
      const { long: _old, ...rest } = looks[entry] ?? {};
      if (Object.keys(rest).length > 0) looks[entry] = rest;
      else delete looks[entry];
    }
  looks[tool] = { ...looks[tool], long };
  return { ...custom, looks };
}

export const hiddenItems = <Item>(lines: Lines<Item>, all: readonly Item[]): Item[] =>
  all.filter((item) => !lines.some((line) => line.includes(item)));

/** Puts a piece on a line, before another one or last. A line left empty goes away. */
export function moveItem<Item>(lines: Lines<Item>, item: Item, to: LineTarget, before?: Item): Lines<Item> {
  const next = lines.map((line) => line.filter((entry) => entry !== item));
  if (to === "new") next.push([item]);
  else if (to !== "hidden") {
    const line = next[to];
    const at = before === undefined ? -1 : (line?.indexOf(before) ?? -1);
    line?.splice(at < 0 ? line.length : at, 0, item);
  }
  return next.filter((line) => line.length > 0);
}

/** Swaps a line with the one above it. */
export function raiseLine<Item>(lines: Lines<Item>, index: number): Lines<Item> {
  const above = lines[index - 1];
  const line = lines[index];
  return above && line ? lines.map((entry, at) => (at === index - 1 ? line : at === index ? above : entry)) : lines;
}

/** Shows a hidden piece beside the ones ZLI keeps it with, or on a line of its own when they are gone. */
function showItem<Item>(lines: Lines<Item>, item: Item, home: Lines<Item>): Lines<Item> {
  const mates = home.find((line) => line.includes(item)) ?? [];
  const index = lines.findIndex((line) => line.some((entry) => mates.includes(entry)));
  if (index < 0) return moveItem(lines, item, "new");
  const after = mates.slice(mates.indexOf(item) + 1);
  return moveItem(
    lines,
    item,
    index,
    lines[index]?.find((entry) => after.includes(entry)),
  );
}

const toggle = <Item>(lines: Lines<Item>, item: Item, home: Lines<Item>): Lines<Item> =>
  lines.some((line) => line.includes(item)) ? moveItem(lines, item, "hidden") : showItem(lines, item, home);

export const toggleTool = (lines: Lines<SidebarToolId>, tool: SidebarToolId) => toggle(lines, tool, USUAL_TOOLBAR);
export const togglePart = (lines: Lines<ChatPart>, part: ChatPart) =>
  part === "title" ? lines : toggle(lines, part, CHAT_HOME);

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** Keeps the lines, or nothing when they are the usual ones again. */
export function withToolbar(custom: SidebarCustom, lines: Lines<SidebarToolId>): SidebarCustom {
  const { toolbar: _old, ...rest } = custom;
  return same(lines, USUAL_TOOLBAR) ? rest : { ...rest, toolbar: lines };
}
export function withChat(custom: SidebarCustom, view: SidebarView, lines: Lines<ChatPart>): SidebarCustom {
  const { chat: _old, ...rest } = custom;
  // The title is the chat's first line; everything else goes around it.
  if (!lines[0]?.includes("title")) return custom;
  return same(lines, usualChat(view)) ? rest : { ...rest, chat: lines };
}

/** Saved lines with each known piece once. */
function parseLines<Item extends string>(value: unknown, all: readonly Item[]): Item[][] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<Item>();
  return value
    .map((line: unknown) =>
      (Array.isArray(line) ? line : []).flatMap((entry: unknown) => {
        const item = all.find((known) => known === entry);
        if (!item || seen.has(item)) return [];
        seen.add(item);
        return [item];
      }),
    )
    .filter((line) => line.length > 0);
}

function parseLooks(value: unknown): SidebarCustom["looks"] {
  if (typeof value !== "object" || value === null) return undefined;
  const entries = SIDEBAR_TOOLS.flatMap((tool) => {
    const { box, long } = ((value as Record<string, unknown>)[tool] ?? {}) as Record<string, unknown>;
    const look = {
      ...(typeof box === "boolean" ? { box } : {}),
      ...(typeof long === "boolean" ? { long } : {}),
    };
    return Object.keys(look).length > 0 ? [[tool, look] as const] : [];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function parseSidebarCustom(value: unknown): SidebarCustom {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const toolbar = parseLines(record.toolbar, SIDEBAR_TOOLS);
  const looks = parseLooks(record.looks);
  const chat = parseLines<ChatPart>(record.chat, ["title", ...CHAT_DETAILS]);
  // Never without a title on the first line.
  const titled = chat && (chat[0]?.includes("title") ? chat : [["title" as const], ...hideTitle(chat)]);
  return { ...(toolbar ? { toolbar } : {}), ...(looks ? { looks } : {}), ...(titled ? { chat: titled } : {}) };
}

const hideTitle = (lines: ChatPart[][]) => moveItem<ChatPart>(lines, "title", "hidden");
