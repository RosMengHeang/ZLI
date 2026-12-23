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

const mode = "terminal" as "terminal" | "chat";
for (const variant of [1, 2, 3, 4].flatMap((n) => [`header-${n}`, `body-${n}`, `nodrag-${n}`])) {
  const DY = variant.startsWith("body") ? 300 : 20;
  test(`DIAG ${variant}`, async () => {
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
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: Number(process.env.RATE ?? 1) });
      await page.evaluate((nodrag) => {
        const w = window as any;
        w.__log = [];
        if (nodrag)
          window.addEventListener(
            "pointerdown",
            () => {
              const st = document.createElement("style");
              st.textContent = "*, *::before, *::after { -webkit-app-region: no-drag !important; }";
              document.head.append(st);
            },
            true,
          );
        for (const t of ["pointerdown", "pointermove", "pointerup", "pointercancel", "lostpointercapture"])
          window.addEventListener(
            t,
            (e: any) => {
              const g = document.querySelector<HTMLElement>(".board-divider")?.parentElement;
              w.__log.push(
                [
                  t,
                  Math.round(e.timeStamp),
                  e.clientX,
                  e.isTrusted,
                  (e.target as Element).className?.toString().slice(0, 30),
                  g?.style.gridTemplateColumns,
                  innerWidth,
                  g?.clientWidth,
                ].join(" "),
              );
            },
            true,
          );
      }, variant.startsWith("nodrag"));
      await page.mouse.move(line.x + 3, line.y + DY);
      await page.mouse.down();
      await page.mouse.move(line.x + 43, line.y + DY, { steps: 5 });
      await page.mouse.up();
      await expect.poll(async () => Math.abs(((await widths())[0] ?? 0) - even - 40)).toBeLessThan(3);
      // As far as it goes, the chat in the corner still keeps its buttons clear of the window's.
      await page.mouse.move(line.x + 43, line.y + DY);
      await page.mouse.down();
      // Let go inside the window: a made-up release outside it may never reach the page.
      const edge = await page.evaluate(() => window.innerWidth - 10);
      await page.mouse.move(edge, line.y + DY, { steps: 5 });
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

      console.log(
        "OKLOG " + variant + "\n" + (await page.evaluate(() => (window as any).__log.join("\n"))),
        "wide",
        wide,
      );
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
    } catch (error) {
      console.log("CAUGHT " + variant, String(error).slice(0, 200));
      if (fixture)
        console.log(
          "DRAGLOG\n" +
            (await fixture.page.evaluate(
              () =>
                ((window as any).__log ?? []).join("\n") +
                "\nSAVED " +
                JSON.stringify(JSON.parse(localStorage.getItem("zli.workbench.v1") ?? "{}").boardSizes) +
                " NOW " +
                document.querySelector<HTMLElement>(".board-divider")?.parentElement?.style.gridTemplateColumns,
            )),
        );
      throw error;
    } finally {
      if (fixture) await closeDesktop(fixture);
    }
  });
}
