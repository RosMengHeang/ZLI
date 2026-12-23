import { type ChildProcess, execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";

import { closeChildProcess } from "../closeChildProcess.js";
import { electronChildProcess } from "../electronChildProcess.js";
import { getProcessTreeTerminationOrder } from "../processTree.js";
import { testAppExecutable } from "./packagedApp.js";

const execFileAsync = promisify(execFile);

/** How long launch waits for the first window. A busy Windows runner sometimes never opens one. */
const WINDOW_TIMEOUT_MS = 30_000;
/** That wait, plus closing the process, is given back to the test so teardown still fits. */
const RELAUNCH_BUDGET_MS = WINDOW_TIMEOUT_MS + 15_000;

/**
 * The terminal draws with WebGL where the GPU allows it, which leaves no text in the page for the tests
 * to read. Without WebGL it falls back to the DOM renderer, as it already does on Linux runners.
 * Chromium's --disable-webgl switch reaches Electron but does not stop the page from getting a context.
 */
const DISABLE_WEBGL = `(() => {
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    return type === "webgl" || type === "webgl2" ? null : getContext.call(this, type, ...rest);
  };
})();`;

export const V2_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

export type DesktopFixture = {
  app: ElectronApplication;
  page: Page;
  root: string;
  repo: string;
};

export type DesktopLaunchOptions = {
  legacySnapshotPath?: string;
  /** Extra environment for the app and the runtime it starts, such as a PATH with stand-in CLIs. */
  env?: Record<string, string>;
  /** Answers yes when the app asks to let agents work in the project. On unless a test checks that question. */
  trustAgents?: boolean;
  /** Puts every open agent on screen side by side, for tests about the board rather than one chat. */
  severalChats?: boolean;
  /** The sidebar's list: the project tree most tests drive, unless a test is about the activity list. */
  sidebarView?: "activity" | "projects";
};

/** Sends a message from the chat composer of a newly started Codex agent once it is ready. */
export async function sendChatMessage(page: Page, message: string): Promise<void> {
  const composer = page.getByRole("textbox", { name: "Message Codex" });
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  await composer.fill(message);
  // The text box takes input while the agent starts, but Send stays off until it is ready.
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled({ timeout: 30_000 });
  await composer.press("Enter");
}

/**
 * A port nothing is listening on, for a dev server the test starts in an agent's terminal. A random pick
 * from a fixed range can land on a port another process already holds, since that range sits inside the
 * one the OS hands out for outgoing connections.
 */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  if (!address || typeof address === "string") throw new Error("No free port was found.");
  return address.port;
}

/**
 * Clicks one of a sidebar project row's actions. They are display:none until the row is hovered, and a
 * role query skips display:none, so a hover that does not stick makes the lookup wait until it times out.
 * Put every action on the row back in the layout, then click.
 */
export async function clickProjectAction(row: Locator, button: Locator): Promise<void> {
  await expect(async () => {
    await revealProjectActions(row);
    await button.click({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

/** Opens the Create worktree dialog from the command palette, where New worktree lives since the project menu was trimmed. */
/**
 * Waits for a worktree made from the Create worktree dialog to finish setting up. The app opens a new worktree
 * as soon as it is made, and the sidebar lists chats rather than branches, so this asks the runtime.
 */
export async function waitForWorktreeReady(page: Page, branch: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(async (name) => {
          const projection = await window.zli?.runtime.getProjection();
          return projection?.worktrees.find((worktree) => worktree.branch === name)?.status;
        }, branch),
      { timeout: 30_000 },
    )
    .toBe("ready");
}

/**
 * The folder of the worktree on `branch`, as the runtime recorded it. Folder names carry part of the worktree's
 * id, so a test cannot work the path out from the branch name.
 */
export async function worktreeFolderOf(page: Page, branch: string): Promise<string> {
  let path = "";
  await expect
    .poll(
      async () => {
        path = await page.evaluate(async (name) => {
          const projection = await window.zli?.runtime.getProjection();
          return projection?.worktrees.find((worktree) => worktree.branch === name)?.path ?? "";
        }, branch);
        return path;
      },
      { timeout: 30_000 },
    )
    .not.toBe("");
  return path;
}

export async function openCreateWorktree(page: Page): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "Create worktree" });
  await expect(async () => {
    if (await dialog.isVisible()) return;
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("Control+K");
    await page.getByRole("textbox", { name: "Search commands" }).fill("New worktree");
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(dialog).toBeVisible();
}

function revealProjectActions(row: Locator): Promise<void> {
  return row.evaluate((label) => {
    for (const element of label.querySelectorAll<HTMLElement>(".project-action")) {
      element.style.setProperty("display", "inline-flex");
      element.style.setProperty("opacity", "1");
    }
  });
}

export async function createGitFixture(): Promise<{ root: string; repo: string }> {
  const root = await mkdtemp(join(tmpdir(), "zli-v2-e2e-"));
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, "README.md"), "# ZLI integration fixture\n", "utf8");
  await git(repo, ["init"]);
  await git(repo, ["config", "user.email", "zli-e2e@example.invalid"]);
  await git(repo, ["config", "user.name", "ZLI E2E"]);
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "fixture"]);
  await git(repo, ["branch", "-M", "main"]);
  return { root, repo };
}

export type DesktopCommand = {
  /** Unset when Playwright starts the Electron binary from node_modules. */
  executablePath?: string;
  args: string[];
  env: NodeJS.ProcessEnv;
};

/** The command launchDesktop starts the app with, for a test that starts another copy on the same data. */
export async function desktopCommand(
  repo: string,
  root: string,
  options: DesktopLaunchOptions = {},
): Promise<DesktopCommand> {
  const databasePath = join(root, "runtime.sqlite");
  const externalExecutable = process.env.ZLI_ELECTRON_EXECUTABLE;
  const packagedExecutable = externalExecutable
    ? undefined
    : process.env.ZLI_E2E_PACKAGED === "1"
      ? await testAppExecutable()
      : undefined;
  const executablePath = externalExecutable ?? packagedExecutable;
  return {
    ...(executablePath ? { executablePath } : {}),
    args: packagedExecutable ? [] : [join(V2_ROOT, "apps/desktop/dist/main.js")],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: undefined,
      ...(externalExecutable ? { ZLI_RUNTIME_NODE: process.execPath } : { ZLI_RUNTIME_NODE: undefined }),
      ZLI_DATABASE_PATH: databasePath,
      ZLI_SESSION_DATA_PATH: join(root, "session"),
      ...(packagedExecutable
        ? {}
        : {
            ZLI_RENDERER_ROOT: join(V2_ROOT, "apps/desktop/renderer"),
            ZLI_SERVER_ENTRY: join(V2_ROOT, "apps/desktop/dist/server-entry.js"),
          }),
      ZLI_TEST_PROJECT_PATH: repo,
      ZLI_TEST_PROVIDER: "mock",
      ZLI_REDUCED_MOTION: "1",
      // The packaged app under test must never ask GitHub for a newer release or replace itself.
      ZLI_DISABLE_UPDATES: "1",
      ZLI_TEST_LEGACY_SNAPSHOT_PATH: options.legacySnapshotPath,
      ...options.env,
    },
  };
}

export async function launchDesktop(
  repo: string,
  root: string,
  options: DesktopLaunchOptions = {},
): Promise<DesktopFixture> {
  const command = await desktopCommand(repo, root, options);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await launchOnce();
    } catch (error) {
      // A busy Windows runner sometimes never opens the first window, or the process exits before
      // it does. That launch is already closed, so one more start is safe. Any other failure is
      // real. The wait counts against the test, so put it back or teardown crosses the limit.
      // Electron itself can also fail to start on a loaded runner, with nothing left running; that is retried too.
      const failedStart = error instanceof Error && /Process failed to launch/u.test(error.message);
      if (!(error instanceof WindowTimeout) && !failedStart) throw error;
      if (attempt >= 2) throw error instanceof WindowTimeout ? error.cause : error;
      const timeout = test.info().timeout;
      if (timeout > 0) test.setTimeout(timeout + RELAUNCH_BUDGET_MS);
    }
  }

  async function launchOnce(): Promise<DesktopFixture> {
    const app = await electron.launch({
      args: command.args,
      ...(command.executablePath ? { executablePath: command.executablePath } : {}),
      env: command.env,
      timeout: WINDOW_TIMEOUT_MS,
    });
    // Taken while the connection still has the process. Once the app exits, process() throws
    // reading '_object' and that throw would replace the window error, so the retry above never runs.
    let child: ChildProcess | undefined;
    try {
      child = electronChildProcess(app);
      await app.context().addInitScript({ content: DISABLE_WEBGL });
      const page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS }).catch((error: unknown) => {
        throw new WindowTimeout(error);
      });
      // The first window can start loading before the init script is registered. When that page
      // navigates mid-call, the new page already ran the registered init script.
      await page.evaluate(DISABLE_WEBGL).catch((error: unknown) => {
        if (!(error instanceof Error && error.message.includes("Execution context was destroyed"))) throw error;
      });
      await page.waitForLoadState("domcontentloaded");
      // The app also forces reduced motion through ZLI_REDUCED_MOTION; this covers a page loaded before it applied.
      await page.emulateMedia({ reducedMotion: "reduce" });
      if (options.trustAgents !== false) {
        await page.addLocatorHandler(page.getByRole("dialog", { name: "Let agents work in this project" }), (dialog) =>
          dialog.getByRole("button", { name: "Let agents work" }).click(),
        );
      }
      const runtime = page.getByRole("status").filter({ hasText: "Runtime connected" });
      const showSidebar = page.getByRole("button", { name: "Show sidebar" });
      await runtime.or(showSidebar).first().waitFor({ state: "visible" });
      // A relaunch in the same test keeps the profile of the launch before it, which can leave the sidebar hidden.
      if (await showSidebar.isVisible()) await showSidebar.click();
      await runtime.waitFor({ state: "visible" });
      // The settings store follows storage events, so the sidebar switches without a reload.
      await page.evaluate((view) => {
        const key = "zli.settings.v1";
        const settings = JSON.parse(window.localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
        window.localStorage.setItem(key, JSON.stringify({ ...settings, sidebarView: view }));
        window.dispatchEvent(new StorageEvent("storage", { key }));
      }, options.sidebarView ?? "projects");
      if (options.severalChats) {
        await page.evaluate(() => {
          const key = "zli.settings.v1";
          const settings = JSON.parse(window.localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
          window.localStorage.setItem(key, JSON.stringify({ ...settings, severalChats: true }));
        });
        await page.reload();
        await runtime.waitFor({ state: "visible" });
      }
      return { app, page, root, repo };
    } catch (error) {
      // A launched app that never showed its window would otherwise outlive the test and stall worker shutdown.
      await abandonLaunch(app, child);
      await stopDesktopDaemon(root).catch(() => undefined);
      throw error;
    }
  }
}

async function abandonLaunch(app: ElectronApplication, child: ChildProcess | undefined): Promise<void> {
  if (!child) {
    await app.close().catch(() => undefined);
    return;
  }
  await closeChildProcess(app.close.bind(app), child, () => terminateProcessTree(child.pid)).catch(() => undefined);
  releaseStdio(child);
}

class WindowTimeout extends Error {
  constructor(cause: unknown) {
    super("The app window did not open.", { cause });
  }
}

export async function closeDesktop(fixture: DesktopFixture): Promise<void> {
  await closeApp(fixture);
  await stopDesktopDaemon(fixture.root);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(fixture.root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!(error instanceof Error) || !["EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }
  }
  await rm(fixture.root, { recursive: true, force: true });
}

export async function stopDesktopDaemon(root: string): Promise<void> {
  let endpoint: { pid?: unknown; host?: unknown; port?: unknown; token?: unknown };
  try {
    endpoint = JSON.parse(await readFile(join(root, "runtime.sqlite.daemon.json"), "utf8")) as typeof endpoint;
  } catch {
    return;
  }
  if (
    !Number.isSafeInteger(endpoint.pid) ||
    typeof endpoint.pid !== "number" ||
    endpoint.pid <= 0 ||
    endpoint.pid === process.pid ||
    endpoint.host !== "127.0.0.1" ||
    typeof endpoint.port !== "number" ||
    typeof endpoint.token !== "string"
  ) {
    return;
  }
  await terminateProcessTree(endpoint.pid);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      process.kill(endpoint.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await delay(100);
  }
}

export async function closeApp(
  fixture: DesktopFixture,
  options: { stopTerminals?: boolean; processTree?: number[]; child?: ChildProcess } = {},
): Promise<void> {
  if (options.stopTerminals !== false) await stopTerminals(fixture.page);
  // Playwright drops its handle to the main process once it exits, so a crashed app must pass the child it captured.
  const child = options.child ?? fixture.app.process();
  const processTree = options.processTree ?? (await captureProcessTree(child.pid));
  await closeChildProcess(fixture.app.close.bind(fixture.app), child, async () => {
    if (process.platform === "win32") {
      await terminateProcessTree(child.pid);
      return;
    }
    for (const pid of processTree) signalProcess(pid, "SIGTERM");
    await delay(150);
    for (const pid of processTree) {
      if (isProcessAlive(pid)) signalProcess(pid, "SIGKILL");
    }
  });
  releaseStdio(child);
}

/**
 * Playwright tracks a launched app until its stdio pipes close, and waits for that when the worker shuts
 * down. A helper process that outlives a killed app can hold the pipes open, so close them from this side.
 */
function releaseStdio(child: ChildProcess): void {
  for (const stream of child.stdio) stream?.destroy();
}

async function terminateProcessTree(pid: number | undefined): Promise<void> {
  if (!pid) return;
  if (process.platform === "win32") {
    await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }).catch(() => undefined);
    return;
  }
  const processTree = await captureProcessTree(pid);
  for (const processPid of processTree) signalProcess(processPid, "SIGTERM");
  await delay(150);
  for (const processPid of processTree) {
    if (isProcessAlive(processPid)) signalProcess(processPid, "SIGKILL");
  }
}

export async function captureProcessTree(rootPid: number | undefined): Promise<number[]> {
  if (!rootPid) return [];
  if (process.platform === "win32") return [rootPid];
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid="], { timeout: 5_000 });
    return getProcessTreeTerminationOrder(rootPid, stdout);
  } catch {
    return [rootPid];
  }
}

function signalProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

async function stopTerminals(page: Page): Promise<void> {
  // A window that already went away (an app that quit on its own) has no shells left to stop; closing it still runs.
  if (page.isClosed()) return;
  const terminalIds = await page
    .evaluate(async () => {
      const projection = await window.zli?.runtime.getProjection();
      return (
        projection?.terminals
          .filter((terminal) => terminal.status === "running" || terminal.status === "starting")
          .map((terminal) => terminal.terminalId) ?? []
      );
    })
    .catch((error: unknown) => {
      if (page.isClosed() || /has been closed/u.test(String(error))) return [] as string[];
      throw error;
    });
  if (terminalIds.length === 0) return;
  await page.evaluate(async (ids) => {
    const bridge = window.zli;
    if (!bridge) throw new Error("The ZLI bridge is unavailable in the renderer.");
    for (const terminalId of ids) {
      await bridge.runtime.dispatch({
        protocolVersion: 1,
        commandId: crypto.randomUUID(),
        command: { type: "terminal.stop", terminalId },
      });
    }
  }, terminalIds);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const stillRunning = await page.evaluate(async (ids) => {
      const projection = await window.zli?.runtime.getProjection();
      return (
        projection?.terminals.some(
          (terminal) =>
            ids.includes(terminal.terminalId) && (terminal.status === "running" || terminal.status === "starting"),
        ) ?? false
      );
    }, terminalIds);
    if (!stillRunning) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
}

export async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, { cwd, windowsHide: true });
  return result.stdout.trim();
}

/**
 * Shows or hides a side panel the way a person does: the right-panel switch in the top bar closes what is
 * open. Once open, a panel opened before has a tab in the strip; any other is added from the strip's plus.
 */
export async function togglePanel(page: Page, name: string): Promise<void> {
  const toggle = page.locator(".topbar-tools").getByRole("button", { name: "Right panel", exact: true });
  const panel = page.locator(".tool-panel");
  if (await page.getByRole("complementary", { name: `${name} panel`, exact: true }).isVisible()) {
    await toggle.click();
    return;
  }
  if (!(await panel.isVisible())) await toggle.click();
  await expect(panel).toBeVisible();
  const tab = panel.getByRole("tablist", { name: "Panels" }).getByRole("tab", { name, exact: true });
  if (await tab.isVisible()) {
    // In a small window the header can sit over part of the strip; the tab is still the one to switch to.
    await tab.click({ timeout: 5_000 }).catch(() => tab.dispatchEvent("click"));
    return;
  }
  await panel.getByRole("button", { name: "Add a panel" }).click();
  await page
    .getByRole("menu", { name: "Add a panel" })
    .getByRole("menuitem")
    .filter({ has: page.locator(".menu-item-label", { hasText: new RegExp(`^${name}$`, "u") }) })
    .click();
}

/**
 * Opens a URL in the Browser panel and waits for the pane's heading to show the page title. On a loaded Windows runner
 * the first load of a new tab can be aborted and never retried, so a stalled first load gets the URL submitted once
 * more: that navigates the same tab. The page is a native view outside the renderer's DOM, so when it still does not
 * load the failure says what the main process knows about it.
 */
export async function openBrowserPage(app: ElectronApplication, page: Page, url: string, title: string): Promise<void> {
  const heading = page.getByRole("heading", { name: title });
  const submit = async () => {
    await page.getByRole("textbox", { name: "Browser URL" }).fill(url);
    await page.getByRole("button", { name: "Open", exact: true }).click();
  };
  await submit();
  try {
    const loaded = await heading
      .waitFor({ state: "visible", timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    if (loaded) return;
    await submit();
    await expect(heading).toBeVisible({ timeout: 15_000 });
  } catch (error) {
    const pages = await app
      .evaluate(({ webContents }) =>
        webContents.getAllWebContents().map((contents) => ({
          type: contents.getType(),
          url: contents.getURL(),
          title: contents.getTitle(),
          loading: contents.isLoading(),
          waitingForResponse: contents.isWaitingForResponse(),
          crashed: contents.isCrashed(),
        })),
      )
      .catch((cause: unknown) => String(cause));
    const tabs = await page
      .evaluate(async () => (await window.zli?.runtime.getProjection())?.browserTabs)
      .catch((cause: unknown) => String(cause));
    const state = JSON.stringify({ pages, tabs }, null, 2);
    await writeFile(test.info().outputPath("browser-state.json"), state).catch(() => undefined);
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n\nBrowser state:\n${state}`);
  }
}

/**
 * Makes sure the terminal drawer has a running shell. Opening the drawer starts one by itself; Start terminal
 * shows only when it did not.
 */
export async function startTerminal(page: Page): Promise<void> {
  const start = page.getByRole("button", { name: "Start terminal" });
  const shell = page.locator(".terminal-drawer:not(.is-side) .drawer-pane");
  await expect.poll(async () => (await start.isVisible()) || (await shell.count()) > 0, { timeout: 30_000 }).toBe(true);
  // The drawer's own shell can land between the check and the click, taking the button away: then there is
  // nothing to click, and the shell is what this waits for.
  await expect(async () => {
    if ((await shell.count()) === 0 && (await start.isVisible())) await start.click({ timeout: 2_000 });
    await expect(shell.first()).toBeAttached({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

/**
 * Opens the New agent dialog with every option. New chat opens a chat at once, so tests that pick an agent,
 * a view, or a worktree reach the dialog the way a person does: New agent with options in the palette.
 */
export async function openNewAgentOptions(page: Page): Promise<void> {
  // A focused terminal keeps Ctrl+K for itself, and the palette hands focus back to what had it when it closes,
  // which would pull the cursor away from the agent this opens. Start from nothing focused, as after a click.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("New agent with options");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "New agent" })).toBeVisible();
}

const newAgentDialog = (page: Page): Locator => page.getByRole("dialog", { name: "New agent" });

/** Opens the New agent dialog's Options section, which holds the view, branch, name, account, and machine. */
export async function expandNewAgentOptions(page: Page): Promise<void> {
  const toggle = newAgentDialog(page).getByRole("button", { name: /^Options/u });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
}

/** Picks `value` in one of the New agent dialog's pickers, such as Agent or Workspace, unless it is already chosen. */
export async function pickInNewAgent(page: Page, label: string, value: string): Promise<void> {
  const trigger = newAgentDialog(page).getByRole("button", { name: new RegExp(`^${label}: `, "u") });
  const picked = newAgentDialog(page).getByRole("button", { name: `${label}: ${value}`, exact: true });
  // The list is drawn outside the dialog, and an option's accessible name carries its version or description too.
  const option = page
    .getByRole("listbox", { name: label, exact: true })
    .locator(`[role="option"][data-label="${value}"]`);
  await expect(trigger).toBeVisible();
  // A scroll, or another window taking focus, closes an open picker: open and pick in one retry.
  await expect(async () => {
    if (await picked.isVisible()) return;
    if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click({ timeout: 2_000 });
    await option.click({ timeout: 2_000 });
    await expect(picked).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

export type NewAgentChoices = {
  /** The agent's name in the picker. Codex, the mock agent most tests chat with, unless given. */
  agent?: string;
  name?: string;
  /** "New worktree", "Current checkout", or the branch of a worktree. Left as the dialog has it unless given. */
  workspace?: string;
};

/** Makes the choices in the open New agent dialog without starting the agent. */
export async function fillNewAgent(
  page: Page,
  { agent = "Codex", name, workspace }: NewAgentChoices = {},
): Promise<void> {
  await pickInNewAgent(page, "Agent", agent);
  if (workspace !== undefined) await pickInNewAgent(page, "Workspace", workspace);
  if (name !== undefined) {
    await expandNewAgentOptions(page);
    await newAgentDialog(page).getByRole("textbox", { name: "Name", exact: true }).fill(name);
  }
}

/** Starts the chat the open New agent dialog describes. The button says Start chat only while the view is Chat. */
export async function submitNewAgent(page: Page): Promise<void> {
  await newAgentDialog(page).getByRole("button", { name: "Start chat" }).click();
}

/** Fills in the open New agent dialog and starts the chat. */
export async function startNewAgent(page: Page, choices?: NewAgentChoices): Promise<void> {
  await fillNewAgent(page, choices);
  await submitNewAgent(page);
}
