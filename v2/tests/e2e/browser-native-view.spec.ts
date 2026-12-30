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
    // Every toolbar button that fits in the panel at the test window's size.
    for (const name of ["Back", "Forward", "Reload", "Annotate", "Device size", "Open browser developer tools"]) {
      const button = toolbar.getByRole("button", { name, exact: true });
      const tip = page.getByRole("tooltip");
      // The tooltip waits for the pointer to rest; a stray scroll or focus change can drop one hover.
      await expect(async () => {
        await page.mouse.move(0, 0);
        await expect(tip).toHaveCount(0, { timeout: 2_000 });
        await button.hover();
        await expect(tip).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 20_000 });
      const tipBox = await tip.boundingBox();
      const buttonBox = await button.boundingBox();
      const shown = (await nativeViews(desktop, pageUrl)).find((view) => view.visible);
      if (!tipBox || !buttonBox || !shown) throw new Error(`Could not measure the ${name} tooltip.`);
      // The page is drawn over the whole window, so any part of the tooltip on it would be hidden.
      expect(tipBox.y + tipBox.height, `${name} tooltip`).toBeLessThanOrEqual(buttonBox.y + 1);
      expect(tipBox.y + tipBox.height, `${name} tooltip`).toBeLessThanOrEqual(shown.bounds.y);
    }
    await page.mouse.move(0, 0);
  });
});

test("closing and reopening the right panel shows the page again at once", async () => {
  await withBrowserPage(async (desktop, pageUrl) => {
    const page = desktop.page;
    const browserPanel = page.getByRole("complementary", { name: "Browser panel", exact: true });
    for (let round = 0; round < 3; round += 1) {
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
  });
});

test("switching to another panel and back shows the page again at once", async () => {
  await withBrowserPage(async (desktop, pageUrl) => {
    const page = desktop.page;
    await togglePanel(page, "Files");
    await expect(page.getByRole("complementary", { name: "Files panel", exact: true })).toBeVisible();
    await expectPageHidden(desktop, pageUrl);
    const sawEmpty = await watchForEmptyBrowser(page);
    await togglePanel(page, "Browser");
    await expectPageShown(desktop, pageUrl);
    expect(await sawEmpty()).toBe(false);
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
  });
});

test("the page steps aside while something fills the screen, and comes back after", async () => {
  await withBrowserPage(async (desktop, pageUrl) => {
    const page = desktop.page;
    await changeFullscreen(desktop, "enter", () => page.evaluate(() => document.documentElement.requestFullscreen()));
    await expectPageHidden(desktop, pageUrl);
    await changeFullscreen(desktop, "leave", () => page.evaluate(() => document.exitFullscreen()));
    await expectPageShown(desktop, pageUrl);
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
