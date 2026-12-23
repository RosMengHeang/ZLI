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

test("starts the agent again when a message follows a crash of its process", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    // The person picks the chat up here; the test below covers ZLI doing it by itself.
    fixture = await launchDesktop(repo, root, { env: { ZLI_AGENT_AUTO_RESUME: "0" } });
    const page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");

    await openNewAgentOptions(page);
    await startNewAgent(page);

    await sendChatMessage(page, "[crash] start the build");
    await expect(page.locator(".chat-continue").getByRole("button", { name: "Continue" })).toBeVisible({
      timeout: 30_000,
    });

    await sendChatMessage(page, "Pick the build back up");
    await expect(page.locator(".chat-log").getByText("Mock response: Pick the build back up")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(/Session already exists/u)).toHaveCount(0);

    await sendChatMessage(page, "[crash] once more");
    await expect(page.locator(".chat-continue").getByRole("button", { name: "Continue" })).toBeVisible({
      timeout: 30_000,
    });
    await sendChatMessage(page, "Still with me?");
    await expect(page.locator(".chat-log").getByText("Mock response: Still with me?")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/Session already exists/u)).toHaveCount(0);
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});

test("picks a turn cut off by a crash up again by itself", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await expect(page.locator(".project-label")).toContainText("repo");

    await openNewAgentOptions(page);
    await startNewAgent(page);

    await sendChatMessage(page, "[crash] start the build");
    // ZLI says why it started the agent again, and the agent answers the request to carry on.
    await expect(page.locator(".chat-log").getByText(/ZLI started it again on the same conversation/u)).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.locator(".chat-log").getByText(/Mock response: Your last turn was cut off/u)).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.locator(".chat-continue").getByRole("button", { name: "Continue" })).toHaveCount(0);
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
