import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
  startNewAgent,
} from "./desktop-fixtures.js";

test("shows each step live between the reply's text, and stops a turn from the composer", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");

    await openNewAgentOptions(page);
    await startNewAgent(page);
    await sendChatMessage(page, "[steps] [slow] fix the routes");

    const status = page.locator(".chat-working");
    await expect(status).toBeVisible({ timeout: 10_000 });
    await expect(status.locator(".chat-working-time")).toHaveText(/^\d+s$/u);
    const running = page.locator(".step.is-running");
    await expect(running).toContainText("Exploring", { timeout: 20_000 });
    await expect(running).toContainText(/Editing \d+ lines/u, { timeout: 20_000 });
    await expect(running).toContainText("Run the tests", { timeout: 20_000 });
    await expect(status.locator(".chat-working-label")).toHaveText("Working");
    await expect(status).toHaveCount(0, { timeout: 20_000 });

    const log = page.getByRole("log", { name: "Agent conversation" });
    // A finished turn folds its steps and remarks under "Worked for …"; opening it shows them in order.
    const fold = log.locator(".turn-fold-row");
    await expect(fold).toContainText("Worked for");
    await fold.click();
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    await expect(log.locator(".turn-fold-body .work-steps")).toHaveCount(2);
    const order = await log
      .locator(".chat-message-assistant, .work-steps")
      .evaluateAll((nodes) =>
        nodes.map((node) => (node.classList.contains("work-steps") ? "steps" : (node.textContent ?? "").trim())),
      );
    expect(order).toEqual([
      "I'll look at the routes first.",
      "steps",
      "Found it. The route skips empty input, so I'll fix that.",
      "steps",
      "Done. The route now handles empty input and the tests pass.",
    ]);
    const explored = log.getByRole("button", { name: /^Explored 2 files, 1 search/u });
    await explored.click();
    await expect(log.getByText("Read src/routes.ts")).toBeVisible();
    await expect(log.getByRole("button", { name: "Open src/routes.ts" })).toContainText("+4-1");
    await expect(log.getByText("Edit 5 lines")).toBeVisible();
    await log.getByRole("button", { name: /^Run the tests/u }).click();
    await expect(log.locator(".step-detail")).toHaveText("$ npm test\n2 passed");

    await sendChatMessage(page, "[hold] keep working");
    const stop = page.getByRole("button", { name: "Stop Codex", exact: true });
    await expect(stop).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(".chat-working-label")).toHaveText("Working");
    await stop.click();
    await expect(stop).toHaveCount(0, { timeout: 20_000 });
    await expect(page.locator(".chat-working")).toHaveCount(0);
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
