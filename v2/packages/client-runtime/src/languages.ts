import { Language, LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { tags as t, tagHighlighter } from "@lezer/highlight";

type LanguageEntry = { label: string; load: () => Promise<Extension> };

const legacy = async <T>(load: () => Promise<StreamParser<T>>) => StreamLanguage.define(await load());

const javascript = (config: { jsx?: boolean; typescript?: boolean }) => async () =>
  (await import("@codemirror/lang-javascript")).javascript(config);

const LANGUAGES = {
  typescript: { label: "TypeScript", load: javascript({ typescript: true }) },
  tsx: { label: "TypeScript JSX", load: javascript({ typescript: true, jsx: true }) },
  javascript: { label: "JavaScript", load: javascript({}) },
  jsx: { label: "JavaScript JSX", load: javascript({ jsx: true }) },
  json: { label: "JSON", load: async () => (await import("@codemirror/lang-json")).json() },
  css: { label: "CSS", load: async () => (await import("@codemirror/lang-css")).css() },
  scss: { label: "SCSS", load: async () => (await import("@codemirror/lang-css")).css() },
  less: { label: "Less", load: async () => (await import("@codemirror/lang-css")).css() },
  html: { label: "HTML", load: async () => (await import("@codemirror/lang-html")).html() },
  vue: { label: "Vue", load: async () => (await import("@codemirror/lang-html")).html() },
  svelte: { label: "Svelte", load: async () => (await import("@codemirror/lang-html")).html() },
  markdown: { label: "Markdown", load: async () => (await import("@codemirror/lang-markdown")).markdown() },
  python: { label: "Python", load: async () => (await import("@codemirror/lang-python")).python() },
  yaml: { label: "YAML", load: async () => (await import("@codemirror/lang-yaml")).yaml() },
  rust: { label: "Rust", load: async () => (await import("@codemirror/lang-rust")).rust() },
  sql: { label: "SQL", load: async () => (await import("@codemirror/lang-sql")).sql() },
  shell: {
    label: "Shell",
    load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/shell")).shell),
  },
  powershell: {
    label: "PowerShell",
    load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/powershell")).powerShell),
  },
  toml: { label: "TOML", load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/toml")).toml) },
  dockerfile: {
    label: "Dockerfile",
    load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile),
  },
  go: { label: "Go", load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/go")).go) },
  java: { label: "Java", load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).java) },
  kotlin: {
    label: "Kotlin",
    load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).kotlin),
  },
  c: { label: "C", load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).c) },
  cpp: { label: "C++", load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).cpp) },
  csharp: {
    label: "C#",
    load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).csharp),
  },
  ruby: { label: "Ruby", load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/ruby")).ruby) },
  lua: { label: "Lua", load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/lua")).lua) },
  swift: {
    label: "Swift",
    load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/swift")).swift),
  },
  xml: { label: "XML", load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/xml")).xml) },
  properties: {
    label: "Properties",
    load: () => legacy(async () => (await import("@codemirror/legacy-modes/mode/properties")).properties),
  },
} satisfies Record<string, LanguageEntry>;

type LanguageId = keyof typeof LANGUAGES;

const BY_EXTENSION: Record<string, LanguageId> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  json5: "json",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  vue: "vue",
  svelte: "svelte",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  py: "python",
  pyw: "python",
  yml: "yaml",
  yaml: "yaml",
  rs: "rust",
  sql: "sql",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  toml: "toml",
  dockerfile: "dockerfile",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  cs: "csharp",
  rb: "ruby",
  lua: "lua",
  swift: "swift",
  xml: "xml",
  svg: "xml",
  csproj: "xml",
  plist: "xml",
  ini: "properties",
  cfg: "properties",
  conf: "properties",
  env: "properties",
  properties: "properties",
  editorconfig: "properties",
};

const BY_FILENAME: Record<string, LanguageId> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  ".bashrc": "shell",
  ".bash_profile": "shell",
  ".zshrc": "shell",
  ".profile": "shell",
  ".env": "properties",
  ".gitconfig": "properties",
  ".npmrc": "properties",
  gemfile: "ruby",
  rakefile: "ruby",
};

function languageId(path: string): LanguageId | null {
  const name = (path.split(/[\\/]/).pop() ?? "").toLowerCase();
  const byName = BY_FILENAME[name];
  if (byName) return byName;
  if (name.startsWith(".env.")) return "properties";
  if (name.startsWith("dockerfile.")) return "dockerfile";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return BY_EXTENSION[name.slice(dot + 1)] ?? null;
}

export function languageLabel(path: string): string {
  const id = languageId(path);
  return id ? LANGUAGES[id].label : "Plain text";
}

const FENCE_ALIASES: Record<string, LanguageId> = {
  "c++": "cpp",
  "c#": "csharp",
  golang: "go",
  docker: "dockerfile",
  pwsh: "powershell",
  ps: "powershell",
  console: "shell",
  shellsession: "shell",
};

/** The parser for a fenced code block's language name, such as `ts` or `python`, when ZLI knows it. */
export async function loadFenceParser(name: string): Promise<Language["parser"] | undefined> {
  const key = name.trim().toLowerCase();
  const id = Object.hasOwn(LANGUAGES, key) ? (key as LanguageId) : (FENCE_ALIASES[key] ?? BY_EXTENSION[key]);
  if (!id) return undefined;
  const extension = await LANGUAGES[id].load();
  if (extension instanceof LanguageSupport) return extension.language.parser;
  if (extension instanceof Language) return extension.parser;
  return undefined;
}

/** Loads the language extension for a path; resolves to an empty extension for plain text. */
export async function loadLanguage(path: string): Promise<Extension> {
  const id = languageId(path);
  return id ? LANGUAGES[id].load() : [];
}

/** `name` is the class suffix code blocks in the Markdown preview use; colors come from the theme tokens. */
export const SYNTAX_STYLES = [
  {
    name: "keyword",
    tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.modifier],
    color: "var(--zli-syntax-keyword)",
  },
  { name: "keyword", tag: [t.definitionKeyword, t.self, t.null], color: "var(--zli-syntax-keyword)" },
  { name: "string", tag: [t.string, t.special(t.string), t.character], color: "var(--zli-syntax-string)" },
  { name: "regexp", tag: [t.regexp, t.escape], color: "var(--zli-syntax-regexp)" },
  { name: "number", tag: [t.number, t.bool, t.atom, t.constant(t.name), t.unit], color: "var(--zli-syntax-number)" },
  {
    name: "comment",
    tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
    color: "var(--zli-syntax-comment)",
  },
  {
    name: "function",
    tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName],
    color: "var(--zli-syntax-function)",
  },
  {
    name: "type",
    tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)],
    color: "var(--zli-syntax-type)",
  },
  { name: "type", tag: [t.tagName, t.angleBracket], color: "var(--zli-syntax-type)" },
  { name: "property", tag: [t.attributeName, t.propertyName, t.labelName], color: "var(--zli-syntax-property)" },
  { name: "variable", tag: [t.definition(t.variableName), t.variableName], color: "var(--zli-syntax-variable)" },
  { name: "operator", tag: [t.operator, t.derefOperator], color: "var(--zli-syntax-operator)" },
  { name: "punctuation", tag: [t.punctuation, t.separator, t.bracket], color: "var(--zli-syntax-punctuation)" },
  { name: "punctuation", tag: [t.meta, t.processingInstruction, t.annotation], color: "var(--zli-syntax-punctuation)" },
  { name: "heading", tag: t.heading, color: "var(--zli-syntax-heading)", fontWeight: "600" },
  { name: "link", tag: [t.link, t.url], color: "var(--zli-syntax-function)", textDecoration: "underline" },
  { name: "emphasis", tag: t.emphasis, fontStyle: "italic" },
  { name: "strong", tag: t.strong, fontWeight: "600" },
  { name: "strikethrough", tag: t.strikethrough, textDecoration: "line-through" },
  { name: "inserted", tag: [t.inserted], color: "var(--zli-syntax-string)" },
  { name: "deleted", tag: [t.deleted], color: "var(--zli-syntax-deleted)" },
  { name: "invalid", tag: t.invalid, color: "var(--zli-syntax-invalid)" },
];

/** Gives highlighted code outside an editor `syntax-*` classes in the editor's colors. */
export const fenceHighlighter = tagHighlighter(
  SYNTAX_STYLES.map(({ name, tag }) => ({ tag, class: `syntax-${name}` })),
);
