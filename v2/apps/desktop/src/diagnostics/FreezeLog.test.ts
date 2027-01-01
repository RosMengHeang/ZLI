import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FreezeLog, readFreezes, type WatchedPage } from "./FreezeLog.js";

const TICK = 20;
let folder: string;
let path: string;
let log: FreezeLog | undefined;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "zli-freeze-"));
  path = join(folder, "freezes.log");
});
afterEach(() => {
  log?.stop();
  log = undefined;
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function page(execute: () => Promise<unknown>, stack?: string) {
  const executeJavaScript = vi.fn(execute);
  const watched: WatchedPage = {
    isDestroyed: () => false,
    isCrashed: () => false,
    mainFrame: { executeJavaScript, collectJavaScriptCallStack: async () => stack },
  };
  return { watched, executeJavaScript };
}

function watch(watched: WatchedPage) {
  log = new FreezeLog({ path, version: "1.0.0", tickMs: TICK, targets: () => [{ page: watched, what: "ZLI window" }] });
  log.start();
}

const events = () => readFreezes(path).flatMap((entry) => (entry.what === "ZLI window" ? [entry.event] : []));

describe("FreezeLog", () => {
  it("saves a freeze while it lasts, with what the page was running, and the recovery", async () => {
    const answers: (() => void)[] = [];
    const { watched } = page(() => new Promise<void>((resolve) => answers.push(resolve)), "at loop (app.js:1:1)");
    watch(watched);
    await vi.waitFor(() => expect(events()).toEqual(["froze", "was running"]));
    expect(readFreezes(path).find((entry) => entry.event === "was running")?.stack).toBe("at loop (app.js:1:1)");
    for (const answer of answers) answer();
    await vi.waitFor(() => expect(events()).toContain("recovered"));
  });

  it("stays quiet for a page that answers, or that dropped one ping while navigating", async () => {
    let calls = 0;
    const { watched, executeJavaScript } = page(() =>
      calls++ === 0 ? new Promise(() => undefined) : Promise.resolve(),
    );
    watch(watched);
    await vi.waitFor(() => expect(executeJavaScript.mock.calls.length).toBeGreaterThan(8));
    expect(events()).toEqual([]);
  });

  it("saves a freeze of the main thread from outside it", async () => {
    log = new FreezeLog({ path, version: "1.0.0", tickMs: TICK, targets: () => [] });
    log.start();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const end = Date.now() + 2_000;
    let during: string[] = [];
    while (Date.now() < end && !during.includes("main process froze"))
      during = readFreezes(path).map((entry) => `${entry.what} ${entry.event}`);
    expect(during).toContain("main process froze");
  });

  it("reads back the newest entries, skips broken lines and trims a long file", () => {
    const line = (index: number) => JSON.stringify({ at: "", what: "x".repeat(1_000), event: String(index) });
    writeFileSync(path, `${Array.from({ length: 400 }, (_, index) => line(index)).join("\n")}\n{"cut`);
    expect(readFreezes(path, 3).map((entry) => entry.event)).toEqual(["398", "399"]);
    expect(readFreezes(path, 400)).toHaveLength(2);
    expect(readFreezes(join(folder, "missing.log"))).toEqual([]);
  });
});
