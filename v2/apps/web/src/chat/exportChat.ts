import { MAX_MESSAGES_PER_THREAD, type ThreadMessageProjection } from "@zli-v2/contracts";

/**
 * The whole conversation as Markdown, for the person to keep. Unlike the transcript another chat reads, nothing
 * is left out for length, and ZLI's own notes stay in, marked as such. It is everything ZLI still stores, not
 * just the rows drawn on screen. `stored` says how that went: every stored message was read (`complete`), the
 * oldest ones are no longer stored (`lost`), or the stored ones could not be read and only the newest held in
 * the window are here (`window`, the default).
 */
export function conversationMarkdown(input: {
  title: string;
  messages: readonly ThreadMessageProjection[];
  nameOf(message: ThreadMessageProjection): string;
  exportedAt?: Date;
  stored?: "complete" | "lost" | "window";
}): string {
  const sections: string[] = [];
  for (const message of input.messages) {
    const text = message.text.trim();
    const files = (message.attachments ?? []).map((file) => file.name);
    if (!text && files.length === 0) continue;
    const speaker =
      message.role === "user" ? "You" : message.role === "system" ? "ZLI" : input.nameOf(message) || "Agent";
    const attached = files.length > 0 ? `\n\nAttached: ${files.join(", ")}` : "";
    sections.push(`## ${speaker}\n\n${text}${attached}`);
  }
  const when = (input.exportedAt ?? new Date()).toISOString();
  const stored = input.stored ?? "window";
  const capped =
    stored === "lost"
      ? " The earliest messages of this chat are no longer stored, so they are not in this file."
      : stored === "window" && historyCapped(input.messages)
        ? ` ZLI couldn't read this chat's older messages, so this file has the newest ${MAX_MESSAGES_PER_THREAD.toLocaleString("en-US")} per agent and not the earliest ones.`
        : "";
  return `# ${input.title}\n\nExported from ZLI on ${when}.${capped}\n\n${sections.join("\n\n")}\n`;
}

/** Whether some agent's history in the conversation reached the limit, so older messages were dropped. */
function historyCapped(messages: readonly ThreadMessageProjection[]): boolean {
  const counts = new Map<string, number>();
  for (const message of messages) counts.set(message.threadId, (counts.get(message.threadId) ?? 0) + 1);
  return [...counts.values()].some((count) => count >= MAX_MESSAGES_PER_THREAD);
}

/** A file name from the chat's title that every system accepts. */
export function exportFileName(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replaceAll(/[^\w\s-]/gu, "")
    .trim()
    .replaceAll(/\s+/gu, "-")
    .toLowerCase()
    .slice(0, 60);
  return `${slug || "chat"}.md`;
}

/** Hands the text to the browser as a download, which the desktop app saves where the person picks. */
export function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
