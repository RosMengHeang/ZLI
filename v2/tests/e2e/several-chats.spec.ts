import { join } from "node:path";

import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  waitForWorktreeReady,
} from "./desktop-fixtures.js";

const EACH = 6;

for (const mode of ["terminal", "chat"] as const) {
  test(`showing several chats keeps the ${mode} on screen and opens the others only when asked`, async () => {
    test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
    const { root, repo } = await createGitFixture();
    let fixture: DesktopFixture | undefined;
    try {
      fixture = await launchDesktop(repo, root);
      const { page } = fixture;
      const worktree = { path: join(root, "worktrees", "board"), workspaceRoot: join(root, "worktrees") };
      await page.evaluate(async (place) => {
        const runtime = window.zli?.runtime;
        const project = (await runtime?.getProjection())?.projects.find((entry) => entry.name === "repo");
        if (!runtime || !project) throw new Error("The project is not there.");
        const command = {
          ...place,
          type: "worktree.create" as const,
          worktreeId: crypto.randomUUID(),
          projectId: project.projectId,
          branch: "board",
        };
        const response = await runtime.dispatch({
          protocolVersion: 1,
          commandId: crypto.randomUUID(),
          command,
        } as never);
        if (response.accepted === false) throw new Error(response.error.message);
      }, worktree);
      await waitForWorktreeReady(page, "board");
      await page.evaluate(
        async ({ count, kind }) => {
          const runtime = window.zli?.runtime;
          const projection = await runtime?.getProjection();
          const worktree = projection?.worktrees.find((entry) => entry.branch === "board");
          if (!runtime || !worktree) throw new Error("The project has no worktree.");
          for (let index = 0; index < count; index += 1) {
            const shared = { worktreeId: worktree.worktreeId, name: `Agent${index}`, sessionId: crypto.randomUUID() };
            const command =
              kind === "terminal"
                ? {
                    ...shared,
                    type: "terminal.create" as const,
                    terminalId: crypto.randomUUID(),
                    cwd: worktree.path,
                    shell: navigator.platform.startsWith("Win") ? "powershell.exe" : "/bin/sh",
                    title: "Codex",
                    cols: 120,
                    rows: 32,
                    agent: { provider: "codex" as const },
                  }
                : {
                    ...shared,
                    type: "thread.start" as const,
                    threadId: crypto.randomUUID(),
                    provider: "codex" as const,
                    cwd: worktree.path,
                    shareWorktree: true,
                  };
            const response = await runtime.dispatch({
              protocolVersion: 1,
              commandId: crypto.randomUUID(),
              command,
            } as never);
            if (response.accepted === false) throw new Error(response.error.message);
          }
        },
        { count: EACH, kind: mode },
      );
      // A small laptop's window, where a header has the least room.
      await fixture.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1024, 768));
      const rows = page.locator(".session-row");
      const tiles = page.locator(".agent-tile");
      await expect(rows).toHaveCount(EACH, { timeout: 30_000 });
      await expect(tiles).toHaveCount(1);
      const first = await tiles.getAttribute("data-session-id");

      const setSeveral = async () => {
        await page.getByRole("button", { name: "Settings" }).click();
        const settings = page.getByRole("dialog", { name: "Settings" });
        await settings.getByRole("tab", { name: "General" }).click();
        await settings.getByRole("switch", { name: "Show several chats at once" }).click();
        await page.keyboard.press("Escape");
        await expect(settings).toHaveCount(0);
      };
      await setSeveral();
      await expect(tiles).toHaveCount(1);
      await expect(tiles).toHaveAttribute("data-session-id", first ?? "");

      await page.locator(".session-row:not(.is-active)").first().click();
      await expect(tiles).toHaveCount(2);
      // Each chat's buttons end at its own right edge; only the one in the corner makes room for the window's.
      const headers = () =>
        page.evaluate(() => {
          const over = [...document.querySelectorAll(".topbar, .columns-lead")].map((node) =>
            node.getBoundingClientRect(),
          );
          return [...document.querySelectorAll(".agent-tile")].map((tile) => {
            const buttons = [...tile.querySelectorAll(".tile-header button")].map((node) =>
              node.getBoundingClientRect(),
            );
            const room = tile.getBoundingClientRect().right - Math.max(...buttons.map((button) => button.right));
            const covered = buttons.some((button) =>
              over.some((bar) => button.right > bar.left && button.left < bar.right && button.top < bar.bottom),
            );
            return { atEdge: room < 20, covered };
          });
        });
      const expected = [
        { atEdge: true, covered: false },
        { atEdge: false, covered: false },
      ];
      await expect.poll(headers).toEqual(expected);
      await page.getByRole("button", { name: "Hide sidebar" }).click();
      await expect.poll(headers).toEqual(expected);
      await page.getByRole("button", { name: "Show sidebar" }).click();
      // Dragging the line between two chats resizes both, and the sizes last.
      const widths = async () => {
        const boxes = await Promise.all((await tiles.all()).map((tile) => tile.boundingBox()));
        return boxes.map((box) => Math.round(box?.width ?? 0));
      };
      const [even = 0] = await widths();
      const line = await page.getByRole("separator", { name: "Resize column 1" }).boundingBox();
      if (!line) throw new Error("There is no line between the chats.");
      // On the header row, where the window would otherwise take the drag to move itself.
      await page.mouse.move(line.x + 3, line.y + 20);
      await page.mouse.down();
      await page.mouse.move(line.x + 43, line.y + 20, { steps: 5 });
      await page.mouse.up();
      await expect.poll(async () => Math.abs(((await widths())[0] ?? 0) - even - 40)).toBeLessThan(3);
      // As far as it goes, the chat in the corner still keeps its buttons clear of the window's.
      await page.mouse.move(line.x + 43, line.y + 20);
      await page.mouse.down();
      // Let go inside the window: a made-up release outside it may never reach the page.
      const edge = await page.evaluate(() => window.innerWidth - 10);
      // Windows and Linux can take the pointer from the line in the middle of a drag, which must not end it.
      const dropPointer = () =>
        page.evaluate(() => {
          const dragged = document.querySelector(".board-divider.is-dragging");
          window.addEventListener("pointermove", (move) => dragged?.releasePointerCapture(move.pointerId), {
            capture: true,
            once: true,
          });
        });
      await dropPointer();
      await page.mouse.move(edge, line.y + 20, { steps: 5 });
      await page.mouse.up();
      await expect.poll(async () => (await widths())[0] ?? 0).toBeGreaterThan(even + 45);
      await expect.poll(headers).toEqual(expected);
      const [wide = 0] = await widths();
      // The chats already have this width during the drag. It is saved only once the line is let go.
      const saved = () =>
        page.evaluate(() => {
          const board = JSON.parse(window.localStorage.getItem("zli.workbench.v1") ?? "{}");
          return Number(board.boardSizes?.["2x1"]?.columns?.[0] ?? 0);
        });
      await expect.poll(async () => Math.abs((await saved()) - wide)).toBeLessThan(3);

      // The board is the same after a restart of the window.
      await page.reload();
      await expect(rows).toHaveCount(EACH, { timeout: 30_000 });
      await expect(tiles).toHaveCount(2);
      await expect(page.locator(".agent-tile.is-waiting")).toHaveCount(0);

      await expect.poll(async () => Math.abs(((await widths())[0] ?? 0) - wide)).toBeLessThan(3);
      await page.getByRole("separator", { name: "Resize column 1" }).dblclick();
      await expect.poll(async () => Math.abs(((await widths())[0] ?? 0) - even)).toBeLessThan(3);

      await setSeveral();
      await expect(tiles).toHaveCount(1);
    } finally {
      if (fixture) await closeDesktop(fixture);
    }
  });
}

test("Chat + terminal asks for the agent on New chat and opens no terminal", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const { page } = fixture;
    await page.evaluate(() => {
      const key = "zli.settings.v1";
      const settings = JSON.parse(window.localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
      const defaults = { mode: "chat", withTerminal: true };
      window.localStorage.setItem(key, JSON.stringify({ ...settings, defaults }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
    await page.getByRole("button", { name: "New chat", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "New agent" });
    await expect(dialog).toBeVisible();
    await dialog.getByText("Codex", { exact: true }).click();
    await dialog.getByText("Chat", { exact: true }).click();
    await dialog.getByRole("button", { name: "Start agent" }).click();
    await expect(page.locator(".agent-tile")).toHaveCount(1);
    await expect(page.getByRole("textbox", { name: /^Message / })).toBeEnabled({ timeout: 30_000 });
    await expect(page.locator(".terminal-drawer")).toHaveCount(0);
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
