import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import {
  captureProcessTree,
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openCreateWorktree,
  openNewAgentOptions,
  sendChatMessage,
  startTerminal,
  waitForWorktreeReady,
} from "./desktop-fixtures.js";

test("leaves no ZLI process running after it quits with a terminal open", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  test.setTimeout(120_000);
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const { page } = fixture;
    const daemonFile = join(root, "runtime.sqlite.daemon.json");
    await expect(readFile(daemonFile)).rejects.toMatchObject({ code: "ENOENT" });
    await openCreateWorktree(page);
    const dialog = page.getByRole("dialog", { name: "Create worktree" });
    await dialog.getByLabel("Branch").fill("quit");
    await dialog.getByRole("button", { name: "Create worktree" }).click();
    await waitForWorktreeReady(page, "quit");
    const terminalToggle = page.getByRole("button", { name: "Terminal", exact: true });
    if ((await terminalToggle.getAttribute("aria-pressed")) !== "true") await terminalToggle.click();
    await startTerminal(page);
    await expect
      .poll(async () =>
        page.evaluate(async () => (await window.zli?.runtime.getProjection())?.terminals.at(-1)?.status),
      )
      .toBe("running");

    const endpoint = JSON.parse(await readFile(daemonFile, "utf8")) as { pid: number };
    const main = fixture.app.process();
    const pids = [
      ...new Set([...(await captureProcessTree(main.pid)), ...(await captureProcessTree(endpoint.pid)), endpoint.pid]),
    ];
    expect(pids.length).toBeGreaterThan(1);
    const exited = new Promise<void>((resolveExit) => main.once("exit", () => resolveExit()));

    await fixture.app.close();
    await exited;
    fixture = undefined;

    await expect.poll(() => pids.filter(isRunning), { timeout: 15_000 }).toEqual([]);
  } finally {
    if (fixture) await closeDesktop(fixture);
    else await rm(root, { recursive: true, force: true });
  }
});

test("hides to the tray when the window closes instead of quitting", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  test.setTimeout(120_000);
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const { app } = fixture;
    const main = app.process();

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible()))
      .toBe(false);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isDestroyed())).toBe(false);
    expect(main.exitCode).toBeNull();

    const exited = new Promise<void>((resolveExit) => main.once("exit", () => resolveExit()));
    await app.close();
    await exited;
    fixture = undefined;
  } finally {
    if (fixture) await closeDesktop(fixture);
    else await rm(root, { recursive: true, force: true });
  }
});

test("asks in the window before quitting while an agent works", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  test.setTimeout(120_000);
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root, { env: { ZLI_TEST_ASK_QUIT: "1" } });
    const { app, page } = fixture;
    const main = app.process();
    await openNewAgentOptions(page);
    const dialog = page.getByRole("dialog", { name: "New agent" });
    await dialog.getByText("Codex", { exact: true }).click();
    await dialog.getByText("Chat", { exact: true }).click();
    await dialog.getByRole("button", { name: "Start agent" }).click();
    await sendChatMessage(page, "[hold] keep working");
    await expect
      .poll(() => page.evaluate(async () => (await window.zli?.runtime.getProjection())?.threads.at(-1)?.status))
      .toBe("working");

    // Returns at once: the app holds the quit until the question is answered.
    const quit = () => app.evaluate(({ app: electronApp }) => void setTimeout(() => electronApp.quit(), 0));
    const warning = page.getByRole("dialog", { name: "Quit anyway" });
    await quit();
    await expect(warning).toContainText("An agent is still working.");
    await expect(warning.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expect
      .poll(() =>
        warning.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return Math.max(
            Math.abs(box.left + box.width / 2 - window.innerWidth / 2),
            Math.abs(box.top + box.height / 2 - window.innerHeight / 2),
          );
        }),
      )
      .toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(warning).toHaveCount(0);
    expect(main.exitCode).toBeNull();

    // A hidden window cannot ask, so the system dialog does. Here it answers no.
    await app.evaluate(({ BrowserWindow, dialog: systemDialog }) => {
      const asked: string[] = [];
      (globalThis as { zliAsked?: string[] }).zliAsked = asked;
      systemDialog.showMessageBox = (async (...args: unknown[]) => {
        const options = args.at(-1) as Electron.MessageBoxOptions;
        asked.push(options.message);
        return { response: options.cancelId ?? 1, checkboxChecked: false };
      }) as typeof systemDialog.showMessageBox;
      BrowserWindow.getAllWindows()[0]?.hide();
    });
    await quit();
    await expect
      .poll(() => app.evaluate(() => (globalThis as { zliAsked?: string[] }).zliAsked))
      .toEqual(["Quit ZLI?"]);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.show());

    const exited = new Promise<void>((resolveExit) => main.once("exit", () => resolveExit()));
    await quit();
    await warning.getByRole("button", { name: "Quit anyway" }).click();
    await exited;
    fixture = undefined;
  } finally {
    if (fixture) await closeDesktop(fixture);
    else await rm(root, { recursive: true, force: true });
  }
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
