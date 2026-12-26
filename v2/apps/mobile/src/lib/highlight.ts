import type { SyntaxName } from "./palettes.js";

/** One run of code in one color. `style` is left out for plain text. */
export type CodeRun = { text: string; style?: CodeStyle };
export type CodeStyle = SyntaxName | "link" | "emphasis" | "strong" | "strikethrough" | "inserted";

/** Longer blocks stay plain, as on the desktop. */
const MAX_HIGHLIGHT_CHARS = 40_000;
const MAX_KEPT = 40;
const done = new Map<string, CodeRun[][] | undefined>();

const keyOf = (language: string, text: string) => `${language}\n${text}`;

/** The colored lines worked out before, so a block scrolled back into view shows them on its first draw. */
export function knownHighlight(language: string, text: string): CodeRun[][] | undefined {
  return done.get(keyOf(language, text));
}

/**
 * Code as lines of colored runs, using the desktop's parsers and color names. Undefined for a language ZLI does not
 * know. The parsers load on first use, so opening the app does not pay for them.
 */
export async function highlightCode(language: string, text: string): Promise<CodeRun[][] | undefined> {
  if (!language || !text || text.length > MAX_HIGHLIGHT_CHARS) return undefined;
  const key = keyOf(language, text);
  if (done.has(key)) return done.get(key);
  const [{ highlightCode: walk }, { fenceHighlighter, loadFenceParser }] = await Promise.all([
    import("@lezer/highlight"),
    import("@zli-v2/client-runtime/languages"),
  ]);
  const parser = await loadFenceParser(language);
  let lines: CodeRun[][] | undefined;
  if (parser) {
    let line: CodeRun[] = [];
    lines = [line];
    walk(
      text,
      parser.parse(text),
      fenceHighlighter,
      (chunk, classes) => {
        const style = classes.split(" ")[0]?.replace("syntax-", "");
        line.push(style ? { text: chunk, style: style as CodeStyle } : { text: chunk });
      },
      () => {
        line = [];
        lines?.push(line);
      },
    );
  }
  done.set(key, lines);
  for (const oldest of done.keys()) {
    if (done.size <= MAX_KEPT) break;
    done.delete(oldest);
  }
  return lines;
}
