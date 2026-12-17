import { expect, type Page, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
} from "./desktop-fixtures.js";

async function startChat(page: Page, name: string) {
  await openNewAgentOptions(page);
  const dialog = page.getByRole("dialog", { name: "New agent" });
  await dialog.getByText("Codex", { exact: true }).click();
  await dialog.getByText("Chat", { exact: true }).click();
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
  await dialog.getByRole("button", { name: "Start agent" }).click();
  await expect(page.getByRole("textbox", { name: `Message ${name}` })).toBeEnabled({ timeout: 30_000 });
}

const shot = async (page: Page, name: string) => {
  const dir = process.env.ZLI_E2E_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
};

test("unsent text stays with its chat and the sidebar shows where it waits", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root, { sidebarView: "projects" });
    const page = fixture.page;
    await startChat(page, "Alpha");
    const alphaRow = page.locator(".session-row", { hasText: "Alpha" });

    // A new chat, typed in but never sent, then left for another chat.
    await page.locator(".sidebar-new-agent").click();
    // Alpha's focused box stays up for a moment after the click, so wait for the box that is not Alpha's.
    const draftBox = page.locator('.chat-dock textarea:not([aria-label="Message Alpha"])');
    await expect(draftBox).toBeFocused();
    await draftBox.fill("Fix the login redirect");
    await alphaRow.click();
    const card = page.locator(".draft-card");
    await expect(card).toContainText("Draft");
    await expect(card).toContainText("Fix the login redirect");
    await shot(page, "1-draft-card");

    // A sent chat with unsent text is tagged, and the draft opens again with its text.
    await page.getByRole("textbox", { name: "Message Alpha" }).fill("Also check the logs");
    await card.click();
    await expect(page.locator(".chat-dock textarea").first()).toHaveValue("Fix the login redirect");
    await expect(alphaRow.locator(".session-draft-tag")).toHaveText("Draft");
    await expect(card).toHaveCount(0);
    await shot(page, "2-back-in-draft");

    // A side question left half typed comes back open with its text.
    await alphaRow.click();
    await expect(page.getByRole("textbox", { name: "Message Alpha" })).toHaveValue("Also check the logs");
    await page.getByRole("textbox", { name: "Message Alpha" }).fill("");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("menuitem", { name: /Ask a side question/u }).click();
    const side = page.getByRole("textbox", { name: "Side question" });
    await side.fill("What does this flag do?");
    await card.click();
    await expect(alphaRow.locator(".session-draft-tag")).toHaveText("Draft");
    await alphaRow.click();
    await expect(side).toHaveValue("What does this flag do?");
    await shot(page, "3-side-question");

    // The activity list leads with the draft too, naming its project.
    await page.getByRole("button", { name: "Show all activity" }).click();
    await expect(page.locator(".draft-card .draft-card-meta")).toContainText("repo");
    await shot(page, "4-activity");
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
