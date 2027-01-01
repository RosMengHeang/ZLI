import { createServer, type Server } from "node:http";

import { expect, type Page, test } from "@playwright/test";

import {
  changeFullscreen,
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  togglePanel,
} from "./desktop-fixtures.js";

const PAGE = [
  "<!doctype html><title>Native view fixture</title>",
  '<body style="margin: 0; background: #fff">',
  '<h1 style="margin: 24px">Native view fixture</h1>',
  "</body>",
].join("");

type Bounds = { x: number; y: number; width: number; height: number };
type NativeView = { url: string; visible: boolean; bounds: Bounds };

/** The browser pages the main process has placed in the window, read from Electron itself. */
async function nativeViews(fixture: DesktopFixture, pageUrl: string): Promise<NativeView[]> {
  return fixture.app.evaluate(({ BrowserWindow }, url) => {
    const views: NativeView[] = [];
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue;
      for (const child of window.contentView.children) {
        const contents = (child as { webContents?: Electron.WebContents }).webContents;
        if (!contents || contents.isDestroyed() || !contents.getURL().startsWith(url)) continue;
        views.push({ url: contents.getURL(), visible: child.getVisible(), bounds: child.getBounds() });
      }
    }
    return views;
  }, pageUrl);
}

async function surfaceBounds(page: Page): Promise<Bounds | undefined> {
  return page.evaluate(() => {
    const surface = document.querySelector(".browser-surface");
    if (!surface) return undefined;
    const rect = surface.getBoundingClientRect();
    return {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  });
}

/** The page shows, and sits exactly on the panel's page area, not somewhere it used to be. */
async function expectPageShown(fixture: DesktopFixture, pageUrl: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const visible = (await nativeViews(fixture, pageUrl)).filter((view) => view.visible);
        const surface = await surfaceBounds(fixture.page);
        if (visible.length !== 1 || !surface) return `visible pages: ${visible.length}, surface: ${Boolean(surface)}`;
        const { bounds } = visible[0] as NativeView;
        const off = Math.max(
          Math.abs(bounds.x - surface.x),
          Math.abs(bounds.y - surface.y),
          Math.abs(bounds.width - surface.width),
          Math.abs(bounds.height - surface.height),
        );
        return off <= 2 ? "shown" : `page at ${JSON.stringify(bounds)}, surface at ${JSON.stringify(surface)}`;
      },
      { timeout: 15_000 },
    )
    .toBe("shown");
}

async function expectPageHidden(fixture: DesktopFixture, pageUrl: string): Promise<void> {
  await expect
    .poll(async () => (await nativeViews(fixture, pageUrl)).filter((view) => view.visible).length, { timeout: 15_000 })
    .toBe(0);
}

/** Records whether the browser panel ever shows its empty "open a page" view from now on. */
async function watchForEmptyBrowser(page: Page): Promise<() => Promise<boolean>> {
  await page.evaluate(() => {
    const flag = window as unknown as { __sawEmptyBrowser?: boolean; __emptyWatch?: MutationObserver };
    flag.__emptyWatch?.disconnect();
    flag.__sawEmptyBrowser = false;
    const check = () => {
      if (document.querySelector(".browser-empty, .tool-panel .loading-state")) flag.__sawEmptyBrowser = true;
    };
    flag.__emptyWatch = new MutationObserver(check);
    flag.__emptyWatch.observe(document.body, { childList: true, subtree: true });
    check();
  });
  return () =>
    page.evaluate(() => {
      const flag = window as unknown as { __sawEmptyBrowser?: boolean; __emptyWatch?: MutationObserver };
      flag.__emptyWatch?.disconnect();
      return flag.__sawEmptyBrowser === true;
    });
}

/**
 * Starts the app, opens the browser panel on a page of its own and shows it, then runs the scenario. Each
 * scenario gets a fresh app so one failure does not hide the next.
 */
async function withBrowserPage(scenario: (desktop: DesktopFixture, pageUrl: string) => Promise<void>): Promise<void> {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(PAGE);
  });
  try {
    const port = await listen(server);
    const pageUrl = `http://127.0.0.1:${port}/`;
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    const browserPanel = page.getByRole("complementary", { name: "Browser panel", exact: true });
    await togglePanel(page, "Browser");
    await expect(browserPanel).toBeVisible();
    // With no chat open yet, the browser asks which project folder its tabs belong to.
    await browserPanel.getByRole("button", { name: "Open repo", exact: true }).click();
    await expect(browserPanel.getByText("Open a page in this worktree")).toBeVisible({ timeout: 20_000 });
    await page.getByRole("textbox", { name: "Browser URL" }).fill(pageUrl);
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Native view fixture" })).toBeAttached({ timeout: 20_000 });
    await expectPageShown(fixture, pageUrl);
    await scenario(fixture, pageUrl);
  } finally {
    if (fixture) await closeDesktop(fixture);
    server.close();
  }
}

test("toolbar tooltips open above their button, clear of the page", async () => {
  await withBrowserPage(async (desktop, pageUrl) => {
    const page = desktop.page;
    const toolbar = page.locator(".browser-toolbar");
    // Every button places its tooltip the same way, so the ones at the two ends of the toolbar stand for all.
    for (const name of ["Back", "Open browser developer tools"]) {
      const button = toolbar.getByRole("button", { name, exact: true });
      const tip = page.getByRole("tooltip");
      // The tooltip waits for the pointer to rest; a stray scroll or focus change can drop one hover, also between
      // seeing the tooltip and measuring it, so a try counts only once everything is measured.
      let measured: { tip: number; button: number; page: number } | undefined;
      await expect(async () => {
        await page.mouse.move(0, 0);
        await expect(tip).toHaveCount(0, { timeout: 2_000 });
        await button.hover();
        await expect(tip).toBeVisible({ timeout: 2_000 });
        const tipBox = await tip.boundingBox({ timeout: 1_000 });
        const buttonBox = await button.boundingBox();
        const shown = (await nativeViews(desktop, pageUrl)).find((view) => view.visible);
        if (!tipBox || !buttonBox || !shown) throw new Error(`Could not measure the ${name} tooltip.`);
        measured = { tip: tipBox.y + tipBox.height, button: buttonBox.y, page: shown.bounds.y };
      }).toPass({ timeout: 20_000 });
      if (!measured) throw new Error(`Never measured the ${name} tooltip.`);
      // The page is drawn over the whole window, so any part of the tooltip on it would be hidden.
      expect(measured.tip, `${name} tooltip`).toBeLessThanOrEqual(measured.button + 1);
      expect(measured.tip, `${name} tooltip`).toBeLessThanOrEqual(measured.page);
    }
    await page.mouse.move(0, 0);
  });
});

test("closing and reopening the right panel shows the page again at once", async () => {
  await withBrowserPage(async (desktop, pageUrl) => {
    const page = desktop.page;
    const browserPanel = page.getByRole("complementary", { name: "Browser panel", exact: true });
    for (let round = 0; round < 2; round += 1) {
      await togglePanel(page, "Browser");
      await expect(browserPanel).toHaveCount(0);
      await expectPageHidden(desktop, pageUrl);
      const sawEmpty = await watchForEmptyBrowser(page);
      await togglePanel(page, "Browser");
      await expect(browserPanel).toBeVisible();
      await expectPageShown(desktop, pageUrl);
      expect(await sawEmpty(), `round ${round + 1} showed an empty browser before the page`).toBe(false);
      await expect(page.getByRole("textbox", { name: "Browser URL" })).toHaveValue(pageUrl);
    }

    await test.step("switching to another panel and back shows the page again at once", async () => {
      await togglePanel(page, "Files");
      await expect(page.getByRole("complementary", { name: "Files panel", exact: true })).toBeVisible();
      await expectPageHidden(desktop, pageUrl);
      const sawEmpty = await watchForEmptyBrowser(page);
      await togglePanel(page, "Browser");
      await expectPageShown(desktop, pageUrl);
      expect(await sawEmpty()).toBe(false);
    });
  });
});

test("menus and the palette cover the page, and the page comes back and stays when they close", async () => {
  await withBrowserPage(async (desktop, pageUrl) => {
    const page = desktop.page;
    const browserPanel = page.getByRole("complementary", { name: "Browser panel", exact: true });
    const panelMenu = page.getByRole("menu", { name: "Add a panel" });
    await browserPanel.getByRole("button", { name: "Add a panel" }).click();
    await expect(panelMenu).toBeVisible();
    await expectPageHidden(desktop, pageUrl);
    await expect(browserPanel.locator(".browser-frozen")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panelMenu).toHaveCount(0);
    await expectPageShown(desktop, pageUrl);

    const search = page.getByRole("textbox", { name: "Search commands" });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("Control+K");
    await expect(search).toBeVisible();
    await expectPageHidden(desktop, pageUrl);
    await page.keyboard.press("Escape");
    await expect(search).toHaveCount(0);
    await expectPageShown(desktop, pageUrl);

    // A late hide from a pane or menu that already closed would blank the page after it came back.
    await page.waitForTimeout(1_000);
    await expectPageShown(desktop, pageUrl);

    await test.step("the page steps aside while something fills the screen, and comes back after", async () => {
      await changeFullscreen(desktop, "enter", () => page.evaluate(() => document.documentElement.requestFullscreen()));
      await expectPageHidden(desktop, pageUrl);
      await changeFullscreen(desktop, "leave", () => page.evaluate(() => document.exitFullscreen()));
      await expectPageShown(desktop, pageUrl);
    });
  });
});

test("a page still loading when the panel closes never shows over the chat", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  let finishPage: (() => void) | undefined;
  // The page appears at once but keeps loading until the test lets it finish, like a site with slow images.
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    if (request.url !== "/") {
      response.end();
      return;
    }
    response.write(PAGE);
    finishPage = () => response.end();
  });
  try {
    const pageUrl = `http://127.0.0.1:${await listen(server)}/`;
    fixture = await launchDesktop(repo, root);
    const desktop = fixture;
    const page = desktop.page;
    const browserPanel = page.getByRole("complementary", { name: "Browser panel", exact: true });
    await togglePanel(page, "Browser");
    await browserPanel.getByRole("button", { name: "Open repo", exact: true }).click();
    await expect(browserPanel.getByText("Open a page in this worktree")).toBeVisible({ timeout: 20_000 });
    await page.getByRole("textbox", { name: "Browser URL" }).fill(pageUrl);
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await expect.poll(async () => (await nativeViews(desktop, pageUrl)).length, { timeout: 20_000 }).toBe(1);

    await togglePanel(page, "Browser");
    await expect(browserPanel).toHaveCount(0);
    finishPage?.();
    // Nothing tells the test that a page was not shown, so it watches for long enough that it would have been.
    const until = Date.now() + 1_000;
    while (Date.now() < until) {
      expect((await nativeViews(desktop, pageUrl)).filter((view) => view.visible)).toEqual([]);
      await page.waitForTimeout(100);
    }

    await togglePanel(page, "Browser");
    await expectPageShown(desktop, pageUrl);
    await togglePanel(page, "Browser");
    await expectPageHidden(desktop, pageUrl);
  } finally {
    finishPage?.();
    if (fixture) await closeDesktop(fixture);
    server.close();
  }
});

test("closing the panel right after opening a tab leaves no page over the chat", async () => {
  await withBrowserPage(async (desktop) => {
    const page = desktop.page;
    const browserPanel = page.getByRole("complementary", { name: "Browser panel", exact: true });
    for (const delay of [0, 0, 2, 5]) {
      if (!(await browserPanel.isVisible())) await togglePanel(page, "Browser");
      await expect(browserPanel.getByRole("button", { name: "New browser tab", exact: true })).toBeEnabled();
      // Both clicks run inside the page: a click from the test takes longer than the desktop needs to answer.
      await page.evaluate(async (ms) => {
        document.querySelector<HTMLButtonElement>('.tool-panel button[aria-label="New browser tab"]')?.click();
        if (ms > 0) await new Promise((done) => setTimeout(done, ms));
        document.querySelector<HTMLButtonElement>('.topbar-tools button[aria-label="Right panel"]')?.click();
      }, delay);
      await expect(browserPanel).toHaveCount(0);
      await page.waitForTimeout(500);
      const visible = (await nativeViews(desktop, "")).filter((view) => view.visible);
      expect(visible, `closed ${delay} ms after opening a tab`).toEqual([]);
    }
  });
});

async function listen(server: Server): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("The page server did not bind."));
        return;
      }
      resolvePort(address.port);
    });
  });
}
