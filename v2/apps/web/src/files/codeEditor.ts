import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Annotation, Compartment, EditorSelection, EditorState, type Extension, Text } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { fenceHighlighter, languageLabel, loadFenceParser, loadLanguage, SYNTAX_STYLES } from "./languages.js";

export { fenceHighlighter, languageLabel, loadFenceParser, loadLanguage };

export type CodeEditorOptions = {
  parent: HTMLElement;
  doc: string;
  path: string;
  lineSeparator: "\n" | "\r\n";
  readOnly?: boolean;
  /** Called for edits made in the editor. */
  onChange?: (doc: string) => void;
  /** Called for every change to the text, including ones applied with `setDoc`. */
  onDocChange?: () => void;
  onSave?: () => void;
  /** Mod+L. Returns false to leave the key to the editor, which selects the line. */
  onAskAgent?: () => boolean;
};

export type CodeEditorHandle = {
  readonly view: EditorView;
  /** Resolves once the language for the current path has been loaded and applied. */
  readonly ready: Promise<void>;
  getDoc(): string;
  setDoc(doc: string): void;
  setPath(path: string): Promise<void>;
  revealLine(line: number, column?: number): void;
  /** The main selection with the lines it covers, or undefined when nothing is selected. */
  selection(): { startLine: number; endLine: number; text: string } | undefined;
  focus(): void;
  setReadOnly(readOnly: boolean): void;
  openSearch(): void;
  destroy(): void;
};

const zliTheme = EditorView.theme(
  {
    "&": {
      height: "100%",
      backgroundColor: "var(--zli-surface)",
      color: "var(--zli-text)",
      fontSize: "12.5px",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": { fontFamily: "var(--zli-mono)", fontVariantLigatures: "none", lineHeight: "1.55" },
    ".cm-content": { padding: "6px 0", caretColor: "var(--zli-text)" },
    ".cm-line": { padding: "0 12px 0 6px" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--zli-text)", borderLeftWidth: "1.5px" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
      { backgroundColor: "var(--zli-selection)" },
    ".cm-selectionBackground": { backgroundColor: "var(--zli-accent-soft)" },
    ".cm-activeLine": { backgroundColor: "var(--zli-active-line)" },
    ".cm-selectionMatch": { backgroundColor: "var(--zli-active)" },
    "&.cm-focused .cm-matchingBracket": {
      backgroundColor: "var(--zli-active)",
      outline: "1px solid var(--zli-border-hover)",
    },
    "&.cm-focused .cm-nonmatchingBracket": { backgroundColor: "var(--zli-red-soft)" },
    ".cm-gutters": {
      backgroundColor: "var(--zli-surface)",
      color: "var(--zli-dim)",
      borderRight: "1px solid var(--zli-border)",
    },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 10px 0 14px", minWidth: "36px" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--zli-muted)" },
    ".cm-foldGutter .cm-gutterElement": { padding: "0 4px", color: "var(--zli-dim)", cursor: "pointer" },
    ".cm-foldGutter .cm-gutterElement:hover": { color: "var(--zli-text)" },
    ".cm-foldPlaceholder": {
      margin: "0 3px",
      padding: "0 5px",
      border: "1px solid var(--zli-border-strong)",
      borderRadius: "var(--zli-radius-xs)",
      backgroundColor: "var(--zli-raised)",
      color: "var(--zli-muted)",
    },
    ".cm-searchMatch": {
      backgroundColor: "var(--zli-amber-soft)",
      outline: "1px solid var(--zli-amber-line)",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "color-mix(in srgb, var(--zli-amber) 30%, transparent)",
    },
    ".cm-panels": {
      backgroundColor: "var(--zli-raised)",
      color: "var(--zli-text)",
      fontFamily: "inherit",
    },
    ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--zli-border-strong)" },
    ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--zli-border-strong)" },
    ".cm-panel.cm-search": {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      gap: "6px",
      padding: "8px 34px 8px 10px",
      fontSize: "12px",
    },
    ".cm-panel.cm-search br": { flexBasis: "100%", height: 0, content: '""' },
    ".cm-panel.cm-search label": {
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
      color: "var(--zli-muted)",
      fontSize: "11.5px",
    },
    ".cm-panel.cm-search input[type=checkbox]": { margin: 0, accentColor: "var(--zli-accent)" },
    ".cm-textfield": {
      height: "26px",
      margin: 0,
      padding: "0 8px",
      border: "1px solid var(--zli-border-strong)",
      borderRadius: "var(--zli-radius-sm)",
      outline: "none",
      backgroundColor: "var(--zli-well)",
      color: "var(--zli-text)",
      fontSize: "12px",
    },
    ".cm-textfield:focus": {
      borderColor: "var(--zli-accent-line)",
      boxShadow: "0 0 0 3px var(--zli-accent-soft)",
    },
    ".cm-button": {
      height: "26px",
      margin: 0,
      padding: "0 9px",
      border: "1px solid var(--zli-border-strong)",
      borderRadius: "var(--zli-radius-sm)",
      backgroundImage: "none",
      backgroundColor: "var(--zli-surface)",
      color: "var(--zli-text)",
      fontSize: "12px",
      cursor: "pointer",
    },
    ".cm-button:hover": { backgroundColor: "var(--zli-overlay)", borderColor: "var(--zli-border-hover)" },
    ".cm-button:active": { backgroundImage: "none", backgroundColor: "var(--zli-active)" },
    ".cm-panel.cm-search [name=close]": {
      top: "6px",
      right: "8px",
      width: "22px",
      height: "22px",
      borderRadius: "var(--zli-radius-xs)",
      color: "var(--zli-muted)",
      fontSize: "16px",
      lineHeight: "20px",
      cursor: "pointer",
    },
    ".cm-panel.cm-search [name=close]:hover": { backgroundColor: "var(--zli-hover)", color: "var(--zli-text)" },
    ".cm-tooltip": {
      border: "1px solid var(--zli-border-strong)",
      borderRadius: "var(--zli-radius-md)",
      backgroundColor: "var(--zli-raised)",
      color: "var(--zli-text)",
      boxShadow: "var(--zli-shadow-pop)",
    },
    ".cm-tooltip-autocomplete > ul": { fontFamily: "var(--zli-mono)", fontSize: "12px" },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "var(--zli-accent-soft)",
      color: "var(--zli-text)",
    },
  },
  { dark: true },
);

const zliHighlight = HighlightStyle.define(SYNTAX_STYLES.map(({ name: _name, ...style }) => style));

const external = Annotation.define<boolean>();

function readOnlyExtension(readOnly: boolean): Extension {
  return EditorState.readOnly.of(readOnly);
}

export function createCodeEditor(options: CodeEditorOptions): CodeEditorHandle {
  const language = new Compartment();
  const readOnlyConfig = new Compartment();
  let currentPath = options.path;
  let destroyed = false;

  const saveKeymap = keymap.of([
    {
      key: "Mod-s",
      preventDefault: true,
      run: () => {
        options.onSave?.();
        return true;
      },
    },
    { key: "Mod-l", run: () => options.onAskAgent?.() ?? false },
  ]);

  const state = EditorState.create({
    doc: options.doc,
    extensions: [
      EditorState.lineSeparator.of(options.lineSeparator),
      EditorState.tabSize.of(2),
      indentUnit.of("  "),
      EditorState.allowMultipleSelections.of(true),
      readOnlyConfig.of(readOnlyExtension(options.readOnly ?? false)),
      language.of([]),
      lineNumbers(),
      foldGutter(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      autocompletion({ activateOnTyping: false }),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      syntaxHighlighting(zliHighlight, { fallback: true }),
      zliTheme,
      EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
      saveKeymap,
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...completionKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) options.onDocChange?.();
        if (!update.docChanged || !options.onChange) return;
        if (update.transactions.every((tr) => !tr.docChanged || tr.annotation(external))) return;
        options.onChange(update.state.sliceDoc());
      }),
    ],
  });

  const view = new EditorView({ state, parent: options.parent });

  const applyLanguage = async (path: string) => {
    let extension: Extension = [];
    try {
      extension = await loadLanguage(path);
    } catch {
      // A failed chunk load leaves the file editable as plain text.
    }
    if (destroyed || path !== currentPath) return;
    view.dispatch({ effects: language.reconfigure(extension) });
  };

  const handle: CodeEditorHandle = {
    view,
    ready: applyLanguage(currentPath),
    getDoc: () => view.state.sliceDoc(),
    setDoc(text) {
      // Diff in CodeMirror's own coordinates, where every line break is one position whatever the separator.
      const lines = text.split(/\r\n?|\n/u);
      const doc = lines.join("\n");
      const current = view.state.doc.toString();
      if (doc === current) return;
      // Replacing only the differing middle keeps the cursor and scroll anchored for small external changes.
      let start = 0;
      const max = Math.min(doc.length, current.length);
      while (start < max && doc.charCodeAt(start) === current.charCodeAt(start)) start++;
      let endCurrent = current.length;
      let endDoc = doc.length;
      while (
        endCurrent > start &&
        endDoc > start &&
        doc.charCodeAt(endDoc - 1) === current.charCodeAt(endCurrent - 1)
      ) {
        endCurrent--;
        endDoc--;
      }
      view.dispatch({
        changes: { from: start, to: endCurrent, insert: Text.of(doc.slice(start, endDoc).split("\n")) },
        annotations: [external.of(true)],
      });
    },
    setPath(path) {
      currentPath = path;
      return applyLanguage(path);
    },
    revealLine(line, column = 1) {
      const doc = view.state.doc;
      const target = doc.line(Math.min(Math.max(1, Math.floor(line)), doc.lines));
      const pos = target.from + Math.min(Math.max(0, Math.floor(column) - 1), target.length);
      view.dispatch({
        selection: EditorSelection.cursor(pos),
        effects: EditorView.scrollIntoView(pos, { y: "center" }),
      });
      view.focus();
    },
    selection() {
      const range = view.state.selection.main;
      if (range.empty) return undefined;
      const doc = view.state.doc;
      const startLine = doc.lineAt(range.from).number;
      const last = doc.lineAt(range.to);
      // A selection that ends at the start of a line does not cover that line.
      const endLine = last.from === range.to && last.number > startLine ? last.number - 1 : last.number;
      return { startLine, endLine, text: view.state.sliceDoc(range.from, range.to) };
    },
    focus: () => view.focus(),
    setReadOnly(readOnly) {
      view.dispatch({ effects: readOnlyConfig.reconfigure(readOnlyExtension(readOnly)) });
    },
    openSearch() {
      openSearchPanel(view);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      view.destroy();
    },
  };
  return handle;
}
