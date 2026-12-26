import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type ElectronApplication, expect, type Page, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  freePort,
  launchDesktop,
  openCreateWorktree,
  openNewAgentOptions,
  startTerminal,
  togglePanel,
  waitForWorktreeReady,
  worktreeFolderOf,
} from "./desktop-fixtures.js";

test("shrinks the side panel and terminal drawer to fit a smaller window", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const { app, page } = fixture;
    await expect(page.locator(".project-label")).toContainText("repo");
    // Zooming in shrinks the page further than the window's minimum size does, so allow a small window here.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setMinimumSize(640, 480));
    await resize(app, page, 1440, 900);

    await openCreateWorktree(page);
    const dialog = page.getByRole("dialog", { name: "Create worktree" });
    await dialog.getByLabel("Branch").fill("fit");
    await dialog.getByRole("button", { name: "Create worktree" }).click();
    await waitForWorktreeReady(page, "fit");
    await openNewAgentOptions(page);
    const newAgent = page.getByRole("dialog", { name: "New agent" });
    await newAgent.getByText("Codex", { exact: true }).click();
    await newAgent.getByText("Chat", { exact: true }).click();
    await newAgent.getByRole("button", { name: "Start agent" }).click();
    await expect(page.getByRole("textbox", { name: "Message Codex" })).toBeEnabled({ timeout: 20_000 });

    const terminalToggle = page.getByRole("button", { name: "Terminal", exact: true });
    if ((await terminalToggle.getAttribute("aria-pressed")) !== "true") await terminalToggle.click();
    await startTerminal(page);
    const drawerHandle = page.getByRole("separator", { name: "Resize terminal drawer" });
    await expect(drawerHandle).toBeVisible({ timeout: 10_000 });
    await togglePanel(page, "Files");
    const panelHandle = page.getByRole("separator", { name: "Resize side panel" });
    await expect(page.getByRole("complementary", { name: "Files panel" })).toBeVisible();

    const start = await layout(page);
    await drag(page, panelHandle, { x: 0 });
    await drag(page, drawerHandle, { y: 0 });
    const wide = await layout(page);
    await capture(app, "max-1440.png");
    expect(wide.panel.width).toBeGreaterThanOrEqual(start.panel.width);
    expect(wide.drawer.height).toBeGreaterThan(start.drawer.height);
    expectFits(wide);

    await resize(app, page, 1000, 560);
    await settle(page);
    await capture(app, "shrunk-1000x560.png");
    expectFits(await layout(page));

    // The size the person chose comes back once the window has room for it again.
    await resize(app, page, 1440, 900);
    await expect.poll(async () => (await layout(page)).panel.width, { timeout: 5_000 }).toBe(wide.panel.width);
    await settle(page);
    const restored = await layout(page);
    // A window capped at the screen, as on macOS CI, can come back a few pixels shorter, and the drawer gives those up.
    const shorter = Math.max(0, wide.window.height - restored.window.height);
    const detail = JSON.stringify({ wide, restored });
    expect(restored.drawer.height, detail).toBeGreaterThanOrEqual(wide.drawer.height - shorter);
    expect(restored.drawer.height, detail).toBeLessThanOrEqual(wide.drawer.height);
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});

test("keeps the computer column from scrolling sideways when a running command is long", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const { app, page } = fixture;
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setMinimumSize(640, 480));
    await resize(app, page, 1440, 900);
    await openCreateWorktree(page);
    const dialog = page.getByRole("dialog", { name: "Create worktree" });
    await dialog.getByLabel("Branch").fill(LONG_BRANCH);
    await dialog.getByRole("button", { name: "Create worktree" }).click();
    await waitForWorktreeReady(page, LONG_BRANCH);
    await openNewAgentOptions(page);
    const newAgent = page.getByRole("dialog", { name: "New agent" });
    await newAgent.getByText("Codex", { exact: true }).click();
    await newAgent.getByText("Chat", { exact: true }).click();
    await newAgent.getByRole("button", { name: "Start agent" }).click();
    await expect(page.getByRole("textbox", { name: "Message Codex" })).toBeEnabled({ timeout: 20_000 });

    const port = await freePort();
    const folder = await worktreeFolderOf(page, LONG_BRANCH);
    await writeFile(
      join(folder, "serve.mjs"),
      `import { createServer } from "node:http";
createServer((_request, response) => response.end("ok")).listen(${port}, "127.0.0.1", () => {
  console.log("Local: http://localhost:${port}/");
});
`,
      "utf8",
    );
    const started = await page.evaluate(
      async ({ branch, cwd, shell, title }) => {
        const projection = await window.zli?.runtime.getProjection();
        const worktreeId = projection?.worktrees.find((worktree) => worktree.branch === branch)?.worktreeId;
        if (!worktreeId) throw new Error("The worktree is not in the projection.");
        return window.zli?.runtime.dispatch({
          protocolVersion: 1,
          commandId: crypto.randomUUID(),
          command: {
            type: "terminal.create",
            terminalId: crypto.randomUUID(),
            worktreeId,
            cwd,
            shell,
            title,
            cols: 80,
            rows: 24,
            args: ["serve.mjs"],
          },
        });
      },
      { branch: LONG_BRANCH, cwd: folder, shell: process.execPath, title: LONG_COMMAND },
    );
    expect(started?.accepted).toBe(true);

    const column = page.getByRole("region", { name: "Chat overview" });
    const toggle = page.getByRole("button", { name: "Environment", exact: true });
    if (!(await column.isVisible())) await toggle.click();
    await expect(column.getByText(LONG_COMMAND)).toBeVisible({ timeout: 30_000 });
    await expectNoSidewaysScroll(page, column);
    await capture(app, "computer-column.png");

    // A tile narrower than 680px shows the column as a drawer.
    await resize(app, page, 660, 700);
    await expect(page.locator(".env-card-host.is-overlay")).toBeAttached();
    if (!(await column.isVisible())) await toggle.click();
    await expect(column.getByText(LONG_COMMAND)).toBeVisible();
    await expectNoSidewaysScroll(page, column);
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});

/** An unbroken file name wider than the column, which once widened every row in it. */
const LONG_COMMAND =
  'Get-Content "C:\\Users\\USER\\AppData\\Local\\Temp\\droid_background_1798282884217_dfabdb0a31d94b58826991d0be2a4d6c.out" -Tail 30';
const LONG_BRANCH = "feat/a-branch-name-that-is-much-longer-than-the-computer-column-is-wide";

async function expectNoSidewaysScroll(page: Page, column: ReturnType<Page["locator"]>): Promise<void> {
  // The rows must fit, not only be cut off: scrollWidth counts what a hidden overflow hides.
  const fit = await column.evaluate((card) => ({ content: card.scrollWidth, room: card.clientWidth }));
  expect(fit.content, JSON.stringify(fit)).toBeLessThanOrEqual(fit.room);
  await column.hover();
  await page.mouse.wheel(400, 0);
  await settle(page);
  expect(await column.evaluate((card) => card.scrollLeft)).toBe(0);
}

type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type Layout = { window: { width: number; height: number }; grid: Box; panel: Box; drawer: Box };

function expectFits(current: Layout): void {
  const detail = JSON.stringify(current);
  expect.soft(current.grid.width, detail).toBeGreaterThanOrEqual(320);
  expect.soft(current.grid.height, detail).toBeGreaterThanOrEqual(160);
  expect.soft(current.drawer.width, detail).toBeGreaterThanOrEqual(320);
  expect.soft(current.panel.right, detail).toBeLessThanOrEqual(current.window.width);
  expect.soft(current.panel.bottom, detail).toBeLessThanOrEqual(current.window.height);
  expect.soft(current.drawer.bottom, detail).toBeLessThanOrEqual(current.window.height);
  // The drawer sits under the grid and beside the panel, never across either.
  expect.soft(current.drawer.top, detail).toBeGreaterThanOrEqual(current.grid.bottom);
  expect.soft(current.drawer.right, detail).toBeLessThanOrEqual(current.panel.left);
}

async function layout(page: Page): Promise<Layout> {
  return page.evaluate(() => {
    const box = (selector: string) => {
      const rect = document.querySelector(selector)?.getBoundingClientRect();
      if (!rect) throw new Error(`${selector} is not on the page.`);
      const { left, top, right, bottom, width, height } = rect;
      return { left, top, right, bottom, width, height };
    };
    return {
      window: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
      grid: box('section[aria-label="Agents"]'),
      panel: box('aside[aria-label="Files panel"]'),
      drawer: box('section[aria-label="Terminal panel"]'),
    };
  });
}

async function drag(page: Page, handle: ReturnType<Page["locator"]>, to: { x?: number; y?: number }): Promise<void> {
  const box = await handle.boundingBox();
  if (!box) throw new Error("The resize handle is not visible.");
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(to.x ?? start.x, to.y ?? start.y, { steps: 8 });
  await page.mouse.up();
}

async function resize(app: ElectronApplication, page: Page, width: number, height: number): Promise<void> {
  const fits = await app.evaluate(
    ({ BrowserWindow, screen }, [width, height]) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(width, height);
      const area = screen.getPrimaryDisplay().workAreaSize;
      return width <= area.width && height <= area.height;
    },
    [width, height],
  );
  if (!fits) {
    // A screen smaller than the size asked for, as on macOS CI, caps the window, so wait for it to settle instead.
    let previous = "";
    await expect
      .poll(
        async () => {
          const now = JSON.stringify(await page.evaluate(() => [window.innerWidth, window.innerHeight]));
          const settled = now === previous;
          previous = now;
          return settled;
        },
        { intervals: [250] },
      )
      .toBe(true);
    return;
  }
  // A window as large as the screen can come out a pixel short of it.
  await expect
    .poll(() =>
      page.evaluate(
        ([width, height]) => Math.max(Math.abs(window.innerWidth - width), Math.abs(window.innerHeight - height)),
        [width, height],
      ),
    )
    .toBeLessThanOrEqual(2);
}

/** Waits for the frame after the next one, by which point a resize has been measured and laid out. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

async function capture(app: ElectronApplication, name: string): Promise<void> {
  const png = await app.evaluate(async ({ BrowserWindow }) =>
    (await BrowserWindow.getAllWindows()[0]?.webContents.capturePage())?.toPNG().toString("base64"),
  );
  if (png) await writeFile(test.info().outputPath(name), Buffer.from(png, "base64"));
}
