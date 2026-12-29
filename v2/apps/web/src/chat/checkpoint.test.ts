import type { ThreadActivityProjection, ThreadMessageProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import {
  checkpointBefore,
  checkpointContext,
  checkpointMarkdown,
  compactionCheckpoint,
  pendingNativeCheckpoint,
} from "./checkpoint.js";
import { contextLowNote, SUMMARY_REQUEST, summaryContext } from "./compaction.js";

const A = "00000000-0000-4000-8000-0000000000a1" as ThreadMessageProjection["threadId"];
const B = "00000000-0000-4000-8000-0000000000b1" as ThreadMessageProjection["threadId"];

let id = 0;
function say(
  role: ThreadMessageProjection["role"],
  text: string,
  fields: Partial<ThreadMessageProjection> = {},
): ThreadMessageProjection {
  id += 1;
  return { messageId: `m${id}`, threadId: A, role, text, ...fields };
}
function step(fields: Partial<ThreadActivityProjection>): ThreadActivityProjection {
  id += 1;
  return {
    activityId: `a${id}`,
    threadId: A,
    kind: "command",
    title: "step",
    status: "completed",
    ...fields,
  } as ThreadActivityProjection;
}

describe("compactionCheckpoint", () => {
  it("keeps the first and latest requests word for word, standing instructions, references, files and checks", () => {
    const messages = [
      say("user", "Build the export page for `src/export/page.tsx`"),
      say("assistant", "On it", { turnId: "t1" }),
      ...Array.from({ length: 7 }, (_, index) => say("user", `Tweak ${index}`)),
      say("user", "Always run pnpm lint before you finish. See https://example.com/spec."),
      say("user", "/compact"),
    ];
    const activities = [
      step({ kind: "file-edit", files: ["src/export/page.tsx"], turnId: "t1" }),
      step({ command: "pnpm test", status: "failed", detail: "1 failed\nexpected 2 to be 3" }),
      step({ command: "pnpm test", status: "completed" }),
      step({ command: "pnpm lint", status: "failed", detail: "lint error in a.ts" }),
      step({ command: "ls", status: "completed" }),
    ];
    const checkpoint = compactionCheckpoint(messages, activities);
    expect(checkpoint).toMatchObject({
      firstRequest: "Build the export page for `src/export/page.tsx`",
      recentRequests: ["Tweak 3", "Tweak 4", "Tweak 5", "Tweak 6", expect.stringContaining("Always run pnpm lint")],
      omittedRequests: 3,
      instructions: [expect.stringContaining("Always run pnpm lint")],
      changedFiles: ["src/export/page.tsx"],
      checks: [
        { command: "pnpm test", passed: true },
        { command: "pnpm lint", passed: false, detail: "lint error in a.ts" },
      ],
    });
    expect(checkpoint?.references).toEqual(expect.arrayContaining(["https://example.com/spec", "src/export/page.tsx"]));
    const text = checkpointMarkdown(checkpoint ?? ({} as never));
    expect(text).toContain("### First request\n\n> Build the export page");
    expect(text).toContain("(3 earlier requests not listed; the full history is kept.)");
    expect(text).toContain("- `pnpm lint` failed: lint error in a.ts");
  });

  it("clips a huge request in the middle and says how much was cut", () => {
    const checkpoint = compactionCheckpoint([say("user", `start ${"x".repeat(10_000)} end`)], []);
    expect(checkpoint?.firstRequest).toMatch(/^start x+\n\n\[[\d,]+ characters left out\]\n\nx+ end$/u);
    expect(checkpoint?.firstRequest?.length).toBeLessThan(1_600);
  });

  it("leaves credentials out of what it hands an agent", () => {
    const kept = checkpointContext(compactionCheckpoint([say("user", "Deploy with API_KEY=abcd1234efgh please")], []));
    expect(kept).toContain("API_KEY=[secret removed]");
    expect(kept).not.toContain("abcd1234efgh");
  });

  it("has nothing to keep from an empty chat", () => {
    expect(compactionCheckpoint([], [])).toBeUndefined();
    expect(checkpointContext(undefined)).toBeUndefined();
  });
});

describe("checkpointBefore", () => {
  it("counts only what was said and done before the request, earlier agents included", () => {
    const earlier = say("user", "Port the parser", { threadId: B });
    const ask = say("user", "Now the CLI");
    const reply = say("assistant", "Done", { turnId: "t-before" });
    const request = say("user", "/compact");
    const after = say("user", "Never touch the lockfile");
    const activities = [
      step({ threadId: B, kind: "file-edit", files: ["parser.ts"] }),
      step({ kind: "file-edit", files: ["cli.ts"], turnId: "t-before" }),
      step({ kind: "file-edit", files: ["later.ts"], turnId: "t-after" }),
    ];
    const kept = checkpointBefore(request.messageId, [earlier, ask, reply, request, after], activities);
    expect(kept?.firstRequest).toBe("Port the parser");
    expect(kept?.recentRequests).toEqual(["Now the CLI"]);
    expect(kept?.instructions).toEqual([]);
    expect(kept?.changedFiles).toEqual(["cli.ts", "parser.ts"]);
    expect(checkpointBefore("missing", [ask], [])).toBeUndefined();
  });
});

describe("pendingNativeCheckpoint", () => {
  it("rides along with the first message after the agent's own /compact, and only then", () => {
    const ask = say("user", "Don't use any new dependencies");
    const request = say("user", "/compact keep decisions");
    const reply = say("assistant", "Compacted.");
    const thread = [ask, request, reply];
    expect(pendingNativeCheckpoint(thread, thread, [], [])?.instructions).toEqual(["Don't use any new dependencies"]);
    expect(pendingNativeCheckpoint([...thread, say("user", "next")], thread, [], [])).toBeUndefined();
    const skipped = [ask, request, say("assistant", "Nothing to compact.")];
    expect(pendingNativeCheckpoint(skipped, skipped, [], [])).toBeUndefined();
    // ZLI's summary way carries its checkpoint to the fresh session instead.
    const summary = [ask, say("user", SUMMARY_REQUEST), say("assistant", "Summary")];
    expect(pendingNativeCheckpoint(summary, summary, [], [])).toBeUndefined();
  });
});

describe("summaryContext with a checkpoint", () => {
  it("puts what ZLI kept after the agent's summary, and says ZLI's record wins", () => {
    const kept = checkpointContext(compactionCheckpoint([say("user", "Keep the API stable")], []));
    const context = summaryContext({
      summary: "We did things.",
      after: [],
      branch: "main",
      nameOf: () => "Codex",
      kept,
    });
    expect(context).toMatch(/<\/summary>\n\n<kept-by-zli>[\s\S]*> Keep the API stable[\s\S]*<\/kept-by-zli>/u);
    expect(context).toContain("Where the summary and this disagree, this is right.");
    expect(context.endsWith("The person's new message:")).toBe(true);
  });
});

describe("contextLowNote", () => {
  const context = (tokens: number, window?: number) => ({ tokens, ...(window ? { window } : {}) });

  it("warns from 80% and says what happens next", () => {
    expect(contextLowNote({ context: context(79_000, 100_000), autoAt: undefined, quiet: false })).toBeUndefined();
    expect(contextLowNote({ context: context(82_000, 100_000), autoAt: undefined, quiet: false })).toBe(
      "Context is 82% full. Compact it to keep room for the work. Your requests, instructions and the files you pointed at are kept word for word, and the messages here stay.",
    );
    expect(contextLowNote({ context: context(82_000, 100_000), autoAt: 0.9, quiet: false })).toContain(
      "It compacts by itself at 90% after a turn ends.",
    );
    expect(contextLowNote({ context: context(120_000, 100_000), autoAt: 0.85, quiet: false })).toMatch(
      /^Context is 100% full\. Compact it/u,
    );
  });

  it("stays quiet without a window, while compacting, and right after a compaction", () => {
    expect(contextLowNote({ context: context(900_000), autoAt: undefined, quiet: false })).toBeUndefined();
    expect(contextLowNote({ context: undefined, autoAt: undefined, quiet: false })).toBeUndefined();
    expect(contextLowNote({ context: context(95_000, 100_000), autoAt: undefined, quiet: true })).toBeUndefined();
  });
});
