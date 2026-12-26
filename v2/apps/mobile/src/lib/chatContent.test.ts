import type { ReviewFileProjection, ReviewProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { changedFile } from "./changes.js";
import { framePage, frameTheme, readHeight } from "./framePage.js";
import { highlightCode, knownHighlight } from "./highlight.js";
import { mentionedMedia, parseMarkdown } from "./markdown.js";
import { PALETTES } from "./palettes.js";
import { regenerable, regenerateCommand } from "./regenerate.js";
import { sourcesByTurn, type TranscriptItem, transcript, workTime } from "./transcript.js";
import { drawingSize, fit, RESTING, settle, zoomAt } from "./zoom.js";

describe("zoom", () => {
  const screen = { width: 400, height: 800 };

  it("fits a picture inside the screen", () => {
    expect(fit({ width: 800, height: 400 }, screen)).toEqual({ width: 400, height: 200 });
    expect(fit({ width: 100, height: 400 }, screen)).toEqual({ width: 200, height: 800 });
  });

  it("keeps the point under the fingers in place", () => {
    const point = { x: 60, y: -40 };
    const view = zoomAt({ scale: 2, x: 10, y: 5 }, 3, point);
    expect((point.x - view.x) / view.scale).toBeCloseTo((60 - 10) / 2);
    expect((point.y - view.y) / view.scale).toBeCloseTo((-40 - 5) / 2);
  });

  it("rests without a gap beside the picture, and in the middle where it does not fill the screen", () => {
    const wide = { width: 400, height: 200 };
    expect(settle({ scale: 2, x: 900, y: 50 }, wide, screen)).toEqual({ scale: 2, x: 200, y: 0 });
    expect(settle({ scale: 0.6, x: 30, y: 30 }, wide, screen)).toEqual(RESTING);
    expect(settle({ scale: 9, x: 0, y: 0 }, wide, screen).scale).toBe(5);
  });

  it("reads a drawing's shape", () => {
    expect(drawingSize('<svg viewBox="0 0 240 120">')).toEqual({ width: 240, height: 120 });
    expect(drawingSize('<svg width="30px" height="60">')).toEqual({ width: 30, height: 60 });
    expect(drawingSize('<svg width="100%">')).toEqual({ width: 4, height: 3 });
  });
});

describe("videos and pictures in a reply", () => {
  it("shows files a reply names or links, each once, and leaves the rest alone", () => {
    const blocks = parseMarkdown(
      "Saved `out/demo.mp4` and [the shot](out/shot.png), see `src/app.ts`, `*.mp4`, [site](https://a.dev/x.png).\n\n![x](out/seen.mp4)\n\nAgain `out/seen.mp4`.",
    );
    expect(mentionedMedia(blocks)).toEqual(["out/demo.mp4", "out/shot.png"]);
  });

  it("takes a video's caption", () => {
    expect(parseMarkdown('<video src="a.mkv" title="Signing in"></video>')).toEqual([
      { kind: "video", src: "a.mkv", title: "Signing in" },
    ]);
  });
});

describe("code colors", () => {
  it("splits code into colored lines that spell the same text, and remembers them", async () => {
    const code = 'const a = "b";\n\nreturn a;';
    const lines = await highlightCode("ts", code);
    expect(lines?.map((line) => line.map((run) => run.text).join("")).join("\n")).toBe(code);
    expect(lines?.[0]?.[0]).toEqual({ text: "const", style: "keyword" });
    expect(lines?.[0]?.some((run) => run.style === "string")).toBe(true);
    expect(knownHighlight("ts", code)).toBe(lines);
  });

  it("leaves unknown languages plain", async () => {
    expect(await highlightCode("no-such-language", "x")).toBeUndefined();
  });
});

describe("pages", () => {
  it("frames a page so none of its markup reaches the outer document", () => {
    const page = framePage('</iframe><script>steal()</script>"', true);
    expect(page).toContain('sandbox="allow-scripts"');
    expect(page).not.toContain("allow-same-origin");
    expect(page).not.toContain("<script>steal()");
    expect(page).toContain("&lt;/iframe&gt;&lt;script&gt;steal()&lt;/script&gt;&quot;");
    expect(framePage("x", false)).toContain('sandbox=""');
  });

  it("takes only a sensible height from a page", () => {
    expect([readHeight("320"), readHeight("3"), readHeight("1e9"), readHeight('{"a":1}')]).toEqual([
      320,
      40,
      undefined,
      undefined,
    ]);
  });

  it("hands a page the theme's colors", () => {
    expect(frameTheme(PALETTES.dark)).toContain(`--foreground: ${PALETTES.dark.text};`);
  });
});

describe("a path in a reply", () => {
  const file = (path: string) =>
    ({
      path,
      kind: "modified",
      additions: 1,
      deletions: 0,
      staged: false,
      unstaged: true,
      binary: false,
    }) as unknown as ReviewFileProjection;
  const review = {
    baseRef: "HEAD",
    files: [file("src/auth/session.ts"), file("a/index.ts"), file("b/index.ts")],
  } as unknown as ReviewProjection;

  it("finds the changed file it means", () => {
    for (const path of [
      "src/auth/session.ts",
      "./src/auth/session.ts:12",
      "session.ts",
      "D:\\app\\src\\auth\\session.ts:3:4",
    ]) {
      expect(changedFile(review, path)).toBe("src/auth/session.ts");
    }
  });

  it("does not guess", () => {
    expect(changedFile(review, "index.ts")).toBeUndefined();
    expect(changedFile(review, "auth/session.ts")).toBeUndefined();
    expect(changedFile(review, "src/other.ts")).toBeUndefined();
    expect(changedFile(undefined, "a.ts")).toBeUndefined();
  });
});

describe("a finished turn", () => {
  const message = (messageId: string, role: string, text: string, extra = {}) =>
    ({ messageId, threadId: "t", role, text, ...extra }) as never;
  const step = (kind: string, extra: object) =>
    ({ activityId: kind, threadId: "t", turnId: "1", kind, title: kind, status: "completed", ...extra }) as never;
  const items: TranscriptItem[] = transcript(
    [message("a", "user", "Look it up"), message("b", "assistant", "Done", { turnId: "1" })],
    [
      step("web", {
        urls: [{ url: "https://a.dev/x" }, { url: "https://b.dev/" }],
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:01:05.000Z",
      }),
    ],
  );

  it("numbers the pages it looked at", () => {
    const found = sourcesByTurn(items).get("1");
    expect(found?.sources).toHaveLength(2);
    expect(found?.citations.get("https://b.dev")).toMatchObject({ number: 2, host: "b.dev" });
    expect(sourcesByTurn(items).get("1")).toBe(found);
  });

  it("says how long the work took", () => {
    const work = items.find((item) => item.kind === "work");
    expect(work?.kind === "work" && workTime(work.work)).toBe("1m 05s");
  });

  it("asks again with the person's own words", () => {
    const last = regenerable(items, "t");
    expect(last?.messageId).toBe("a");
    expect(last && regenerateCommand("t", last, "q")).toMatchObject({ type: "thread.queue", text: "Look it up" });
    expect(regenerable(items, "another")).toBeUndefined();
    const files = [{ name: "a.png", mimeType: "image/png", path: "/a.png" }];
    expect(regenerable(transcript([message("a", "user", "Look", { attachments: files })], []), "t")).toBeUndefined();
  });
});
