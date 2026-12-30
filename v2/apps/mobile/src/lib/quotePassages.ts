/** A message in the pieces a person would quote: its paragraphs, headings and list items, with a code block kept whole. */
export function quotePassages(text: string): string[] {
  const passages: string[] = [];
  let lines: string[] = [];
  let fence: string | undefined;
  const close = () => {
    const passage = lines.join("\n").trim();
    if (passage) passages.push(passage);
    lines = [];
  };
  for (const line of text.replace(/\r\n?/gu, "\n").split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (!fence && !mark && !line.trim()) {
      close();
      continue;
    }
    if (!fence && mark) {
      close();
      fence = mark;
      lines.push(line);
      continue;
    }
    // Each step of a plan can be picked on its own; what is indented under it stays with it.
    if (!fence && /^(?:[-*+]|\d{1,3}[.)])\s/u.test(line)) close();
    lines.push(line);
    if (fence && mark?.startsWith(fence)) {
      fence = undefined;
      close();
    }
  }
  close();
  return passages;
}
