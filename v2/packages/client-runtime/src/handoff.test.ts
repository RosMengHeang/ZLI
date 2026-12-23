import type { ThreadActivityProjection, ThreadMessageProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { takeoverContext, WORK_RECORD_CHAR_BUDGET, workRecord } from "./handoff.js";

const threadId = "00000000-0000-4000-8000-000000000101" as ThreadMessageProjection["threadId"];
let count = 0;
const step = (over: Partial<ThreadActivityProjection>): ThreadActivityProjection => {
  count += 1;
  return { activityId: `a${count}`, threadId, kind: "command", title: "Run", status: "completed", ...over };
};

describe("workRecord", () => {
  it("lists the plan, files, commands and why a command failed", () => {
    const record = workRecord({
      activities: [
        step({
          kind: "tool",
          title: "Plan",
          todos: [
            { text: "Fix login", status: "completed" },
            { text: "Add tests", status: "in_progress" },
          ],
        }),
        step({ kind: "file-edit", title: "Edit", files: ["src/login.ts"] }),
        step({ kind: "file-edit", title: "Edit", files: ["src/login.ts"] }),
        step({ title: "Install", command: "npm ci", detail: "added 200 packages" }),
        step({ title: "Tests", command: "npm test", status: "failed", detail: "1 failed: login" }),
      ],
    });
    expect(record).toContain("- [x] Fix login\n- [ ] (in progress) Add tests");
    expect(record?.match(/src\/login\.ts/gu)).toHaveLength(1);
    expect(record).toContain("- passed: npm ci\n- failed: npm test");
    expect(record).toContain("    1 failed: login");
    expect(record).not.toContain("added 200 packages");
  });

  it("prefers the folder's changes over edit steps and names the step that was cut off", () => {
    const record = workRecord({
      activities: [
        step({ kind: "file-edit", title: "Edit", files: ["old.ts"] }),
        step({ command: "npm run build", status: "running" }),
        step({ kind: "reasoning", title: "Thinking", status: "running" }),
      ],
      review: {
        files: [{ path: "new.ts", kind: "added", staged: false, additions: 1, deletions: 0, binary: false }],
      },
    });
    expect(record).toContain("## Cut off while running\n\n- npm run build");
    expect(record).toContain("- new.ts (added)");
    expect(record).not.toContain("old.ts");
  });

  it("keeps the newest commands and failures within its budget", () => {
    const activities = Array.from({ length: 40 }, (_, index) =>
      step({ command: `command-${index}-`, status: "failed", detail: "x".repeat(4_000) }),
    );
    const record = workRecord({ activities }) ?? "";
    expect(record.length).toBeLessThanOrEqual(WORK_RECORD_CHAR_BUDGET + 2);
    expect(record).toContain("command-39-");
    expect(record).not.toContain("command-24-");
  });

  it("says nothing when no work was done", () => {
    expect(workRecord({ activities: [step({ kind: "file-read", title: "Read a.ts" })] })).toBeUndefined();
  });
});

describe("takeoverContext", () => {
  const messages: ThreadMessageProjection[] = [{ messageId: "m1", threadId, role: "user", text: "Fix login" }];
  it("puts the record ahead of the conversation, and leaves it out when there is none", () => {
    const base = { branch: "main", messages, nameOf: () => "Codex" };
    const text = takeoverContext({ ...base, record: "## Plan" }) ?? "";
    expect(text.indexOf("<work-so-far>")).toBeGreaterThan(0);
    expect(text.indexOf("<work-so-far>")).toBeLessThan(text.indexOf("<earlier-conversation>"));
    expect(takeoverContext(base)).not.toContain("work-so-far");
  });
});
