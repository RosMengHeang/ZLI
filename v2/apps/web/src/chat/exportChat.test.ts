import type { ThreadMessageProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { conversationMarkdown, exportFileName } from "./exportChat.js";

const message = (role: ThreadMessageProjection["role"], text: string, extra: object = {}) =>
  ({ messageId: `${role}-${text}`, threadId: "t1", role, text, ...extra }) as ThreadMessageProjection;

describe("conversationMarkdown", () => {
  it("keeps every message in order, with who said it and what was attached", () => {
    const long = "x".repeat(60_000);
    const markdown = conversationMarkdown({
      title: "Fix the build",
      messages: [
        message("user", "Why does it fail?", { attachments: [{ name: "log.txt", mimeType: "text/plain" }] }),
        message("assistant", long),
        message("system", "The agent stopped when ZLI restarted."),
        message("assistant", "   "),
      ],
      nameOf: () => "Codex",
      exportedAt: new Date("2026-12-13T10:00:00.000Z"),
    });
    expect(markdown).toBe(
      `# Fix the build\n\nExported from ZLI on 2026-12-13T10:00:00.000Z.\n\n## You\n\nWhy does it fail?\n\nAttached: log.txt\n\n## Codex\n\n${long}\n\n## ZLI\n\nThe agent stopped when ZLI restarted.\n`,
    );
  });
});

describe("conversationMarkdown on a chat past ZLI's history limit", () => {
  it("says the earliest messages are gone instead of passing the rest off as the whole chat", () => {
    const many = Array.from({ length: 1_000 }, (_, index) => message("user", `m${index}`));
    const capped = conversationMarkdown({ title: "Long", messages: many, nameOf: () => "Codex" });
    expect(capped).toContain(
      "ZLI couldn't read this chat's older messages, so this file has the newest 1,000 per agent and not the earliest ones.",
    );
    expect(capped).toContain("## You\n\nm0");
    expect(capped).toContain("## You\n\nm999");
    const short = conversationMarkdown({ title: "Short", messages: many.slice(1), nameOf: () => "Codex" });
    expect(short).not.toContain("earliest");
  });

  it("claims nothing is missing once every stored message was read, and says so when some are gone", () => {
    const many = Array.from({ length: 1_000 }, (_, index) => message("user", `m${index}`));
    const complete = conversationMarkdown({ title: "Long", messages: many, nameOf: () => "Codex", stored: "complete" });
    expect(complete).not.toContain("earliest");
    const lost = conversationMarkdown({ title: "Long", messages: many, nameOf: () => "Codex", stored: "lost" });
    expect(lost).toContain("The earliest messages of this chat are no longer stored, so they are not in this file.");
  });
});

describe("exportFileName", () => {
  it("makes a safe file name from the title", () => {
    expect(exportFileName("Fix: the build / CI?")).toBe("fix-the-build-ci.md");
    expect(exportFileName("???")).toBe("chat.md");
  });
});
