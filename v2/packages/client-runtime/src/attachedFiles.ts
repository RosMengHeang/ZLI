/** Heads the list of files picked from disk. Agents read them from there, so the bytes never upload. */
const HEADING = "Attached files:";
const ITEM = /^- (?:`([^`\n]+)`|(.+))$/u;

/** The message with the picked files listed after it, one path per line. */
export function withAttachedFiles(paths: readonly string[], message: string): string {
  if (paths.length === 0) return message;
  const list = paths.map((path) => (path.includes("`") ? `- ${path}` : `- \`${path}\``)).join("\n");
  return message ? `${message}\n\n${HEADING}\n${list}` : `${HEADING}\n${list}`;
}

/** Undoes `withAttachedFiles`, so a sent message can show its files apart from what the person typed. */
export function splitAttachedFiles(text: string): { text: string; paths: string[] } {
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
