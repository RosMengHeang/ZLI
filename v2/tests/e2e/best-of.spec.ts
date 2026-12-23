import { access, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";

import { expect, type Page, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  freePort,
  git,
  launchDesktop,
  openNewAgentOptions,
} from "./desktop-fixtures.js";

type WorktreeInfo = { worktreeId: string; branch: string; path: string; kind?: string };

async function worktrees(page: Page): Promise<WorktreeInfo[]> {
  return page.evaluate(async () => {
    const projection = await window.zli?.runtime.getProjection();
    return (projection?.worktrees ?? []).map(({ worktreeId, branch, path, kind }) => ({
      worktreeId,
      branch,
      path,
      kind,
    }));
  });
}

async function runWorktrees(page: Page): Promise<WorktreeInfo[]> {
  return (await worktrees(page)).filter((worktree) => /-run\d$/u.test(worktree.branch));
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

async function startChat(page: Page): Promise<void> {
  await expect(page.locator(".project-label")).toContainText("repo");
  await openNewAgentOptions(page);
  const newAgent = page.getByRole("dialog", { name: "New agent" });
  await newAgent.getByText("Codex", { exact: true }).click();
  await newAgent.getByText("Chat", { exact: true }).click();
  await newAgent.getByRole("button", { name: "Start agent" }).click();
}

test("sends a message as Best of N, compares the runs, and keeps one", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  // Something outside ZLI already has the project's usual port, as when its dev server runs in another terminal.
  const usualPort = await freePort();
  const holder = createServer();
  await new Promise<void>((resolve) => holder.listen(usualPort, "127.0.0.1", resolve));
  await writeFile(
    join(repo, "server.cjs"),
    `const port = Number(process.env.PORT ?? ${usualPort});
require("node:http")
  .createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end("<title>app on " + port + "</title><h1>" + process.cwd() + "</h1>");
  })
  .listen(port, "127.0.0.1", () => console.log("Local: http://localhost:" + port + "/"));
`,
  );
  // A new chat works in a worktree of its own, made from the last commit.
  await git(repo, ["add", "server.cjs"]);
  await git(repo, ["commit", "-m", "app"]);
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await startChat(page);

    const composer = page.getByRole("textbox", { name: "Message Codex" });
    await expect(composer).toBeEnabled({ timeout: 30_000 });
    await composer.fill("[write plan.md] sketch a plan");
    // Best of N is in the message box's + menu.
    await page.getByRole("button", { name: "Add", exact: true }).last().click();
    await page.getByRole("menuitem", { name: /Send as Best of N/u }).click();
    const popover = page.getByRole("dialog", { name: "Send as Best of N" });
    await expect(popover).toContainText("Creates 3 worktrees from the current state");
    await popover.getByRole("button", { name: "2 runs" }).click();
    await expect(popover).toContainText("Creates 2 worktrees from the current state");
    await popover.getByRole("button", { name: "Different approaches" }).click();
    await expect(popover.getByRole("button", { name: "Approach for run 1" })).toContainText("Smallest change");
    await popover.getByRole("button", { name: "Start runs" }).click();
    await expect(popover).toBeHidden();

    await expect.poll(async () => (await runWorktrees(page)).length, { timeout: 30_000 }).toBe(2);
    const group = page.getByRole("group", { name: /^Best of 2 from / });
    await expect(group.getByRole("button", { name: /^Run 1, Codex, / })).toBeVisible();
    await expect(group.getByRole("button", { name: "Compare" })).toBeVisible({ timeout: 60_000 });
    await expect(group.getByRole("button", { name: "Run 1, Codex, Done" })).toBeVisible();
    await expect(group.getByRole("button", { name: "Run 2, Codex, Done" })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "All 2 runs for" })).toBeVisible();

    await group.getByRole("button", { name: "Compare" }).click();
    const compare = page.getByRole("dialog", { name: "Compare runs" });
    const first = compare.getByRole("listitem", { name: "Run 1", exact: true });
    const second = compare.getByRole("listitem", { name: "Run 2", exact: true });
    for (const row of [first, second]) {
      await expect(row).toContainText("Codex");
      await expect(row).toContainText("Done");
      // The files are recorded in the background after the reply, which takes longer on a busy machine.
      await expect(row).toContainText("1 file", { timeout: 60_000 });
    }
    await expect(first).toContainText("Smallest change");
    await expect(second).toContainText("Best design");
    // The file both runs wrote is open, with what each one wrote.
    await expect(compare.getByRole("button", { name: "plan.md", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(compare.getByRole("region", { name: /^Run .* diff$/u }).first()).toContainText("plan.md");

    // The repository names no check, so ZLI asks once, then runs it in both worktrees.
    await compare.getByRole("button", { name: "Run the same check" }).click();
    const command = page.getByRole("dialog", { name: "Check command" });
    await command.getByRole("textbox", { name: "Command" }).fill("git --version");
    await command.getByRole("button", { name: "Run check" }).click();
    for (const index of [1, 2]) {
      await expect(compare.getByRole("button", { name: `Passed, output of run ${index}'s check` })).toBeVisible({
        timeout: 30_000,
      });
    }
    await compare.getByRole("button", { name: "Passed, output of run 1's check" }).click();
    await expect(first).toContainText("git version");

    // Both runs' apps run at once and show next to each other, each in a page of its own.
    await compare.getByRole("button", { name: "Previews", exact: true }).click();
    await compare.getByRole("button", { name: "Start all previews" }).click();
    const previewCommand = page.getByRole("dialog", { name: "Preview command" });
    await previewCommand.getByRole("textbox", { name: "Command" }).fill("node missing.cjs");
    await previewCommand.getByRole("button", { name: "Start preview" }).click();
    // A command that stops says why.
    const firstPreview = compare.getByRole("listitem", { name: "Run 1's preview" });
    await expect(firstPreview).toContainText("Cannot find module", { timeout: 30_000 });
    await compare.getByRole("button", { name: "Change the preview command" }).click();
    await previewCommand.getByRole("textbox", { name: "Command" }).fill("node server.cjs");
    await previewCommand.getByRole("button", { name: "Save" }).click();
    await compare.getByRole("button", { name: "Start all previews" }).click();
    const { app } = fixture;
    const pages = () =>
      app.evaluate(({ BrowserWindow }) =>
        (BrowserWindow.getAllWindows()[0]?.contentView.children ?? []).flatMap((view) => {
          const contents = (view as Electron.WebContentsView).webContents;
          return contents?.getTitle().startsWith("app on ")
            ? [{ title: contents.getTitle(), bounds: view.getBounds(), visible: view.getVisible() }]
            : [];
        }),
      );
    await expect.poll(async () => (await pages()).length, { timeout: 30_000 }).toBe(2);
    const [left, right] = (await pages()).sort((one, two) => one.bounds.x - two.bounds.x);
    if (!left || !right) throw new Error("Both previews should be open.");
    expect(left.title).not.toBe(right.title);
    expect(left.visible && right.visible).toBe(true);
    expect(left.bounds.x + left.bounds.width).toBeLessThanOrEqual(right.bounds.x);
    if (process.env.ZLI_PREVIEW_SHOT) {
      const png = await app.evaluate(async ({ desktopCapturer, BrowserWindow }) => {
        const [width = 1440, height = 900] = BrowserWindow.getAllWindows()[0]?.getSize() ?? [];
        const sources = await desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width, height } });
        return sources
          .find((source) => source.name.startsWith("ZLI"))
          ?.thumbnail.toPNG()
          .toString("base64");
      });
      if (png) await writeFile(process.env.ZLI_PREVIEW_SHOT, Buffer.from(png, "base64"));
    }
    await compare.getByRole("button", { name: "Phone", exact: true }).click();
    await expect.poll(async () => (await pages()).map((entry) => entry.bounds.width)).toEqual([390, 390]);
    // The question about keeping a run must not sit under the pages.
    await compare
      .getByRole("listitem", { name: "Run 2's preview" })
      .getByRole("button", { name: "Keep this one" })
      .click();
    await expect.poll(async () => (await pages()).some((entry) => entry.visible)).toBe(false);
    await page.getByRole("dialog", { name: "Keep this run" }).getByRole("button", { name: "Cancel" }).click();
    await expect.poll(async () => (await pages()).every((entry) => entry.visible)).toBe(true);
    await compare.getByRole("button", { name: "Code", exact: true }).click();
    await expect.poll(async () => (await pages()).length).toBe(0);

    await compare.getByRole("button", { name: "Ask a blind reviewer" }).click();
    await expect(compare.getByRole("region", { name: "What the reviewer said" })).toBeVisible({ timeout: 30_000 });

    const runs = await runWorktrees(page);
    const kept = runs.find((worktree) => worktree.branch.endsWith("-run2"));
    const dropped = runs.find((worktree) => worktree.branch.endsWith("-run1"));
    if (!kept || !dropped) throw new Error("Both run worktrees should exist.");
    expect(await exists(join(kept.path, "plan.md"))).toBe(true);

    await second.getByRole("button", { name: "Keep this one" }).click();
    const confirm = page.getByRole("dialog", { name: "Keep this run" });
    await expect(confirm).toContainText(dropped.branch);
    await confirm.getByRole("button", { name: "Keep this one" }).click();
    await expect(confirm).toBeHidden();

    await expect
      .poll(async () => (await runWorktrees(page)).map((worktree) => worktree.branch), { timeout: 30_000 })
      .toEqual([kept.branch]);
    await expect.poll(() => exists(dropped.path), { timeout: 20_000 }).toBe(false);
    await expect.poll(() => git(repo, ["branch", "--list", dropped.branch]), { timeout: 20_000 }).toBe("");
    expect(await git(repo, ["branch", "--list", kept.branch])).toContain(kept.branch);
    await expect(page.getByRole("group", { name: /^Best of 2 from / })).toHaveCount(0);
    await expect(page.locator(".agent-tile .tile-run")).toHaveCount(0);
  } finally {
    holder.close();
    if (fixture) await closeDesktop(fixture);
  }
});
