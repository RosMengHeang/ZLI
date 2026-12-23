/** Heads the list of files a buddy message carries, as the desktop's buddy chat and the runtime write it. */
const HEADING = "Attached files:";
const ITEM = /^- (?:`([^`\n]+)`|(.+))$/u;

/** Splits a message into what the person typed and the file paths listed after it. */
export function splitAttachedFiles(raw: string): { text: string; paths: string[] } {
  const text = raw.replace(/\r\n?/gu, "\n");
  const marker = `\n\n${HEADING}\n`;
  const at = text.lastIndexOf(marker);
  const [body, list] =
    at !== -1
      ? [text.slice(0, at), text.slice(at + marker.length)]
      : text.startsWith(`${HEADING}\n`)
        ? ["", text.slice(HEADING.length + 1)]
        : [text, undefined];
  if (list === undefined) return { text, paths: [] };
  const paths: string[] = [];
  for (const line of list.replace(/\n+$/u, "").split("\n")) {
    const match = ITEM.exec(line);
    const path = match?.[1] ?? match?.[2];
    if (!path) return { text, paths: [] };
    paths.push(path);
  }
  return { text: body, paths };
}

/** The last part of a Windows or POSIX path. */
export function fileName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "");
  return trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1) || trimmed;
}
