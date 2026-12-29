import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

import { closeDesktop, createGitFixture, type DesktopFixture, launchDesktop } from "./desktop-fixtures.js";

/** Long enough for the 8 seconds a freeze takes to count, and for reading what the page was running. */
const FREEZE_MS = 13_000;

test("a frozen window and a frozen main process are saved to disk while they last", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const { app, page } = fixture;
    const entries = async () =>
      (await readFile(join(root, "freezes.log"), "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { what: string; event: string; stack?: string });
    // The window counts as looked at, whatever else has the focus on the computer running the test.
    await app.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) window.isFocused = () => true;
    });

    let thawed = false;
    const freeze = page
      .evaluate((ms) => {
        function stuckForTheTest() {
          const end = Date.now() + ms;
          while (Date.now() < end);
        }
        stuckForTheTest();
      }, FREEZE_MS)
      .then(() => {
        thawed = true;
      });
    await expect
      .poll(async () => (await entries()).find((entry) => entry.event === "was running")?.stack)
      .toContain("stuckForTheTest");
    expect(thawed).toBe(false);
    await freeze;
    await expect
      .poll(async () => (await entries()).map((entry) => `${entry.what} ${entry.event}`))
      .toEqual(["ZLI window froze", "ZLI window was running", "ZLI window recovered"]);

    await app.evaluate((_electron, ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end);
    }, FREEZE_MS);
    await expect
      .poll(async () => (await entries()).map((entry) => `${entry.what} ${entry.event}`))
      .toEqual(expect.arrayContaining(["main process froze", "main process recovered"]));
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
