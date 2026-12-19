import type { ThreadActivityProjection, ThreadMessageProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { handoffMessage, takeoverContext } from "./handoff.js";
import { handoffBrief } from "./handoffBrief.js";

const threadId = "00000000-0000-4000-8000-000000000301" as ThreadMessageProjection["threadId"];
let id = 0;
function say(role: ThreadMessageProjection["role"], text: string): ThreadMessageProjection {
  id += 1;
  return { messageId: `m${id}`, threadId, role, text };
}
function step(fields: Partial<ThreadActivityProjection>): ThreadActivityProjection {
  id += 1;
  return {
    activityId: `a${id}`,
    threadId,
    kind: "command",
    title: "step",
    status: "completed",
    ...fields,
  } as ThreadActivityProjection;
}

const messages = [
  say("user", "Add CSV export to the reports page"),
  say("assistant", "Started on it."),
  say("user", "Let's go with papaparse instead of a hand-written writer"),
  say("user", "What's the weather"),
  say("assistant", "Export works and all tests pass."),
];
const activities = [
  step({ kind: "file-edit", files: ["src/reports/export.ts"] }),
  step({ command: "pnpm vitest run", status: "failed", detail: "FAIL export.test.ts\n1 failed" }),
  step({
    kind: "tool",
    todos: [
      { text: "Write the exporter", status: "completed" },
      { text: "Add the button", status: "in_progress" },
    ],
  }),
];

describe("handoffBrief", () => {
  it("splits git and recorded steps, the person's words, and the earlier agent's claims", () => {
    const brief =
      handoffBrief({ messages, activities, git: { git: true, branch: "feat/csv", commit: "abc1234" }, branch: "x" }) ??
      "";
    const verified = brief.slice(brief.indexOf("### Verified by ZLI"), brief.indexOf("### In the person's words"));
    expect(verified).toContain("Branch: feat/csv, commit abc1234.");
    expect(verified).toContain("- `pnpm vitest run` failed: 1 failed");
    const person = brief.slice(brief.indexOf("### In the person's words"), brief.indexOf("### Claimed"));
    expect(person).toContain("Original request:\n> Add CSV export to the reports page");
    expect(person).toContain("> Let's go with papaparse instead of a hand-written writer");
    expect(person).not.toContain("weather");
    const claimed = brief.slice(brief.indexOf("### Claimed by the earlier agent"), brief.indexOf("### Outstanding"));
    expect(claimed).toContain("Not checked by ZLI.");
    expect(claimed).toContain("- Write the exporter");
    expect(claimed).toContain("> Export works and all tests pass.");
    const outstanding = brief.slice(brief.indexOf("### Outstanding"));
    expect(outstanding).toContain("- `pnpm vitest run` failed on its latest run");
    expect(outstanding).toContain("- Add the button (open in the earlier agent's plan)");
  });

  it("says what it could not verify: no git, no repository, no checks", () => {
    const unread = handoffBrief({ messages: [say("user", "Fix it")], branch: "main" }) ?? "";
    expect(unread).toContain("Branch: main, as ZLI has it on record. Git could not be read, so the commit is unknown.");
    expect(unread).toContain("No test, type-check, lint or build command was recorded in this chat.");
    expect(unread).not.toContain("### Claimed");
    expect(handoffBrief({ messages: [say("user", "Fix it")], git: { git: false }, branch: "main" })).toContain(
      "This folder is not a Git repository",
    );
    expect(
      handoffBrief({ messages: [say("user", "Fix it")], git: { git: true, branch: "main" }, branch: "main" }),
    ).toContain("Branch: main, no commits yet.");
    expect(handoffBrief({ messages: [], branch: "main" })).toBeUndefined();
  });

  it("goes to the next agent on both handoff paths", () => {
    const git = { git: true, branch: "feat/csv", commit: "abc1234" };
    const takeover = takeoverContext({ branch: "feat/csv", messages, activities, git, nameOf: () => "Codex" }) ?? "";
    expect(takeover).toMatch(/## Handoff brief[\s\S]*commit abc1234[\s\S]*The person's new message:$/u);
    const handoff = handoffMessage({ title: "CSV", fromName: "Codex", branch: "feat/csv", messages, activities, git });
    expect(handoff.transcript.text).toContain("## Handoff brief");
    expect(handoff.transcript.text).toContain("commit abc1234");
  });
});
