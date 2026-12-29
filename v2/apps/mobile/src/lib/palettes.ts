import type { ThemeName } from "./prefs.js";
import type { Tone } from "./views.js";

export type Palette = {
  readonly scheme: "light" | "dark";
  /** The page. Lists, settings and replies sit straight on it. */
  readonly canvas: string;
  /** A box on the page: the composer, a request, the terminal. Never an ordinary row. */
  readonly surface: string;
  /** The box around what waits on the person. Opaque, because swipe actions hide behind its rows. */
  readonly attention: string;
  /** A sheet over the page. */
  readonly sheet: string;
  /** The picked option on a segmented track. */
  readonly thumb: string;
  /** Controls, the composer, and the user's own messages. */
  readonly raised: string;
  /** Pressed controls. */
  readonly overlay: string;
  /** Sunken fields, code, and segmented tracks. */
  readonly well: string;
  readonly separator: string;
  readonly border: string;
  readonly borderStrong: string;
  readonly text: string;
  readonly muted: string;
  readonly dim: string;
  /** The one accent: work in progress, keyboard focus, the cursor, and a picked option. */
  readonly accent: string;
  readonly accentPressed: string;
  readonly accentInk: string;
  /** Primary buttons are ink pills, as on the desktop, so the accent keeps meaning "working". */
  readonly primary: string;
  readonly primaryPressed: string;
  readonly primaryInk: string;
  readonly link: string;
  readonly danger: string;
  readonly dangerPressed: string;
  readonly dangerInk: string;
  readonly tones: Record<Tone, { readonly ink: string; readonly soft: string }>;
  /** Code colors, the same as the desktop theme's. */
  readonly syntax: Readonly<Record<SyntaxName, string>>;
};

export type SyntaxName =
  | "keyword"
  | "string"
  | "regexp"
  | "number"
  | "comment"
  | "function"
  | "type"
  | "property"
  | "variable"
  | "operator"
  | "punctuation"
  | "heading"
  | "deleted"
  | "invalid";

/** The desktop's Dark (onyx) theme, with boxes lifted one step off the black page. */
export const dark: Palette = {
  scheme: "dark",
  canvas: "#000000",
  surface: "#111113",
  attention: "#1c1710",
  sheet: "#111113",
  thumb: "#2b2b31",
  raised: "#18181b",
  overlay: "#26262b",
  well: "#0a0a0b",
  separator: "rgba(255, 255, 255, 0.07)",
  border: "rgba(255, 255, 255, 0.09)",
  borderStrong: "rgba(255, 255, 255, 0.18)",
  text: "#ededed",
  muted: "#a3a3a3",
  dim: "#949494",
  accent: "#4a6fdc",
  accentPressed: "#3f60c4",
  accentInk: "#ffffff",
  primary: "#ededed",
  primaryPressed: "#cfcfcf",
  primaryInk: "#0a0a0b",
  link: "#a3b8f0",
  danger: "#c2413f",
  dangerPressed: "#a83634",
  dangerInk: "#ffffff",
  tones: {
    neutral: { ink: "#a3a3a3", soft: "rgba(255, 255, 255, 0.07)" },
    blue: { ink: "#a3b8f0", soft: "rgba(163, 184, 240, 0.13)" },
    green: { ink: "#57c487", soft: "rgba(87, 196, 135, 0.13)" },
    amber: { ink: "#e3b45f", soft: "rgba(227, 180, 95, 0.13)" },
    red: { ink: "#ef7b7b", soft: "rgba(239, 123, 123, 0.13)" },
  },
  syntax: {
    keyword: "#b3a6dc",
    string: "#a3c49a",
    regexp: "#d3a283",
    number: "#d8b67e",
    comment: "#8a8a8a",
    function: "#8fb0e3",
    type: "#80bfb8",
    property: "#a9bad6",
    variable: "#dcdcdc",
    operator: "#a3a3a3",
    punctuation: "#8a8a8a",
    heading: "#e6e6e6",
    deleted: "#de8f8f",
    invalid: "#ec7272",
  },
};

/** The desktop's Light (daylight) theme: the page is the desktop's white work card, and boxes are its soft gray. */
export const light: Palette = {
  scheme: "light",
  canvas: "#ffffff",
  surface: "#f7f7f5",
  attention: "#fbf4e6",
  sheet: "#ffffff",
  thumb: "#ffffff",
  raised: "#eeeeec",
  overlay: "#e4e4e1",
  well: "#f3f3f1",
  separator: "rgba(0, 0, 0, 0.07)",
  border: "rgba(0, 0, 0, 0.08)",
  borderStrong: "rgba(0, 0, 0, 0.16)",
  text: "#161616",
  muted: "#55554f",
  dim: "#62625d",
  accent: "#2f5fe0",
  accentPressed: "#1f45ad",
  accentInk: "#ffffff",
  primary: "#161616",
  primaryPressed: "#2e2e2e",
  primaryInk: "#fafaf9",
  link: "#2551c8",
  danger: "#c62828",
  dangerPressed: "#b01f1f",
  dangerInk: "#ffffff",
  tones: {
    neutral: { ink: "#55554f", soft: "rgba(0, 0, 0, 0.05)" },
    blue: { ink: "#2551c8", soft: "rgba(47, 95, 224, 0.1)" },
    green: { ink: "#1a7444", soft: "rgba(26, 116, 68, 0.1)" },
    amber: { ink: "#875500", soft: "rgba(135, 85, 0, 0.1)" },
    red: { ink: "#b3261e", soft: "rgba(179, 38, 30, 0.1)" },
  },
  syntax: {
    keyword: "#7c3aed",
    string: "#15803d",
    regexp: "#b45309",
    number: "#a16207",
    comment: "#71717a",
    function: "#1d4ed8",
    type: "#0f766e",
    property: "#475a7a",
    variable: "#27272a",
    operator: "#52525b",
    punctuation: "#71717a",
    heading: "#18181b",
    deleted: "#b91c1c",
    invalid: "#dc2626",
  },
};

/** The desktop's Midnight theme: near black with soft charcoal boxes and a calm blue accent. */
export const midnight: Palette = {
  ...dark,
  canvas: "#0f0f0f",
  surface: "#1a1a1a",
  attention: "#221e16",
  sheet: "#1a1a1a",
  thumb: "#313131",
  raised: "#212121",
  overlay: "#2c2c2c",
  well: "#121212",
  muted: "#b0b0b0",
  dim: "#9a9a9a",
  link: "#9fbaf5",
  tones: {
    ...dark.tones,
    blue: { ink: "#9fbaf5", soft: "rgba(122, 162, 247, 0.14)" },
  },
};

/** The desktop's Tide theme: deep ocean blues, a bright blue accent, and cool white text. */
export const tide: Palette = {
  scheme: "dark",
  canvas: "#070b16",
  surface: "#0d1324",
  attention: "#1c1c1e",
  sheet: "#0d1324",
  thumb: "#243156",
  raised: "#131b31",
  overlay: "#1c2643",
  well: "#0a0f1d",
  separator: "rgba(167, 179, 214, 0.1)",
  border: "rgba(167, 179, 214, 0.13)",
  borderStrong: "rgba(167, 179, 214, 0.26)",
  text: "#e8eeff",
  muted: "#a7b3d6",
  dim: "#8e9bc2",
  accent: "#5b8cff",
  accentPressed: "#4a78e8",
  accentInk: "#06102a",
  primary: "#e8eeff",
  primaryPressed: "#c9d3f0",
  primaryInk: "#070b16",
  link: "#8fb0ff",
  danger: "#c2413f",
  dangerPressed: "#a83634",
  dangerInk: "#ffffff",
  tones: {
    neutral: { ink: "#a7b3d6", soft: "rgba(167, 179, 214, 0.1)" },
    blue: { ink: "#8fb0ff", soft: "rgba(143, 176, 255, 0.14)" },
    green: { ink: "#4fd1a1", soft: "rgba(79, 209, 161, 0.13)" },
    amber: { ink: "#f2c46b", soft: "rgba(242, 196, 107, 0.13)" },
    red: { ink: "#ff7d8f", soft: "rgba(255, 125, 143, 0.13)" },
  },
  syntax: {
    keyword: "#a99bff",
    string: "#7fd8b4",
    regexp: "#f0a97a",
    number: "#f2c46b",
    comment: "#7d8ab0",
    function: "#7aa2ff",
    type: "#5fd3e6",
    property: "#b6c4ea",
    variable: "#e8eeff",
    operator: "#97a5cc",
    punctuation: "#7d8ab0",
    heading: "#ffffff",
    deleted: "#ff7d8f",
    invalid: "#ff5c73",
  },
};

export const PALETTES: Record<ThemeName, Palette> = { light, dark, midnight, tide };

/** `from` moved toward `to` by `amount`, from 0 to 1. Both are `#rrggbb`. */
export function mixHex(from: string, to: string, amount: number): string {
  const channel = (hex: string, at: number) => Number.parseInt(hex.slice(at, at + 2), 16);
  const mixed = [1, 3, 5].map((at) => Math.round(channel(from, at) + (channel(to, at) - channel(from, at)) * amount));
  return `#${mixed.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}
