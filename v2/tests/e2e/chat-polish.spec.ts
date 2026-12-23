import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
  startNewAgent,
  togglePanel,
} from "./desktop-fixtures.js";

test("folds file reads, previews HTML replies, attaches long pastes, and finds text in a diff", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");

    await openNewAgentOptions(page);
    await startNewAgent(page);
    await sendChatMessage(page, "[reads] [html] look around");

    // A finished turn folds its steps into one "Worked for" row; opening it shows them.
    const fold = page.locator(".turn-fold-row").last();
    await expect(fold).toBeVisible({ timeout: 30_000 });
    await fold.click();
    const steps = page.getByRole("region", { name: "Steps", exact: true });
    const reads = steps.getByRole("button", { name: /Explored 3 files/u });
    await expect(reads).toBeVisible();
    await expect(reads).toHaveAttribute("aria-expanded", "false");
    await expect(steps).toContainText("npm test");
    await reads.click();
    await expect(steps.getByText("Read src/routes.ts")).toBeVisible();

    const preview = page.frameLocator('iframe[title="HTML preview"]');
    await expect(preview.getByRole("heading", { name: "Mock card" })).toBeVisible();
    await page.getByRole("button", { name: "Code", exact: true }).click();
    await expect(page.locator(".md-code").last()).toContainText("<h1");

    const composer = page.getByRole("textbox", { name: "Message Codex" });
    const log = Array.from({ length: 60 }, (_, index) => `12:00:${String(index).padStart(2, "0")} request ok`).join(
      "\n",
    );
    await composer.evaluate((element, text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, log);
    const attachments = page.getByRole("list", { name: "Attachments" });
    await expect(attachments).toContainText("Pasted text");
    await expect(attachments).toContainText("60 lines");
    await expect(composer).toHaveValue("");
    await composer.fill("Summarize this log");
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    await composer.press("Enter");
    await expect(page.locator(".chat-log").getByText(/Mock response: Summarize this log/u)).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText(/Attached text the person pasted/u)).toBeVisible();
    await expect(page.locator(".chat-attachments")).toContainText("pasted-text-1.txt");

    const worktreePath = await page.evaluate(async () => {
      const projection = await window.zli?.runtime.getProjection();
      const thread = projection?.threads[0];
      return projection?.worktrees.find((worktree) => worktree.worktreeId === thread?.worktreeId)?.path ?? "";
    });
    expect(worktreePath).not.toBe("");
    await writeFile(
      join(worktreePath, "README.md"),
      "# ZLI integration fixture\n\nRun the tests.\nRun the linter.\n",
      "utf8",
    );
    await togglePanel(page, "Changes");
    await page.getByRole("button", { name: "Refresh changes" }).click();
    await page.locator(".review-file", { hasText: "README.md" }).click();
    const lines = page.getByRole("listbox", { name: "Lines of README.md" });
    await lines.getByRole("option", { name: /Run the tests/u }).click();
    await page.keyboard.press(`${mod}+F`);
    const find = page.getByRole("searchbox", { name: "Find in diff" });
    await expect(find).toBeFocused();
    await find.fill("run the");
    const count = page.locator(".diff-find-count");
    await expect(count).toHaveText("1 of 2");
    await expect(lines.locator(".diff-find-hit")).toHaveCount(2);
    await find.press("Enter");
    await expect(count).toHaveText("2 of 2");
    await expect(lines.locator(".is-find-current")).toContainText("Run the linter.");
    await find.fill("nothing like this");
    await expect(count).toHaveText("No matches");
    await find.press("Escape");
    await expect(find).toHaveCount(0);
    await expect(lines.locator(".diff-find-hit")).toHaveCount(0);
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});

test("shows a page and an image an agent put in the chat, with the page's scripts running", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");
    await openNewAgentOptions(page);
    await startNewAgent(page);
    await sendChatMessage(page, "Mock up a pricing card [show-html]");

    const frame = page.frameLocator('iframe[title="Pricing card"]');
    const period = frame.getByRole("button", { name: "Monthly" });
    await expect(period).toBeVisible({ timeout: 30_000 });
    await period.click();
    await expect(frame.getByText("$240")).toBeVisible();
    // The frame grows to its page instead of keeping a fixed size.
    await expect
      .poll(() => page.locator('iframe[title="Pricing card"]').evaluate((element) => element.clientHeight))
      .toBeGreaterThan(250);
    await expect(
      page.locator(".chat-log").getByText("The toggle switches between monthly and yearly prices."),
    ).toBeVisible();

    await sendChatMessage(page, "Draw a logo [show-image]");
    await expect(page.locator(".chat-shown-image img")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".chat-shown-image figcaption")).toHaveText(
      "Logo draft: an orange ring on a clear background.",
    );
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
