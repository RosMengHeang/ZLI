import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";

import { expect, type Page, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
} from "./desktop-fixtures.js";
import { codexSignedInAs, linkMacKeychain, machinePage, pairWithFullAccess } from "./peer-fixtures.js";

const run = promisify(execFile);
const shots = process.env.ZLI_E2E_SHOTS;
const shoot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
};

async function startCodexChat(page: Page) {
  await openNewAgentOptions(page);
  const dialog = page.getByRole("dialog", { name: "New agent" });
  await dialog.getByText("Codex", { exact: true }).click();
  await dialog.getByText("Chat", { exact: true }).click();
  await dialog.getByRole("button", { name: "Start agent" }).click();
  await expect(dialog).toHaveCount(0);
}

test("one window lists another desktop's chats, works in them, and starts new ones there", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  test.setTimeout(240_000);
  const a = await createGitFixture();
  const b = await createGitFixture();
  // Two fixtures made in the same second have the same commit, which would make them one project.
  await run("git", ["-C", b.repo, "commit", "--amend", "--quiet", "-m", "only on this computer"]);
  // The project is made in the other computer's home, which must not be the home of whoever runs this.
  const hostHome = join(a.root, "home");
  await mkdir(join(hostHome, "AppData", "Roaming"), { recursive: true });
  await mkdir(join(hostHome, "AppData", "Local"), { recursive: true });
  await linkMacKeychain(hostHome);
  let host: DesktopFixture | undefined;
  let guest: DesktopFixture | undefined;
  try {
    host = await launchDesktop(a.repo, a.root, {
      env: { ...(await codexSignedInAs(a.root, "me@example.com")), HOME: hostHome, USERPROFILE: hostHome },
    });
    guest = await launchDesktop(b.repo, b.root, { env: await codexSignedInAs(b.root, "me@example.com") });
    const { page, app } = guest;
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox;
    });
    await startCodexChat(host.page);
    await sendChatMessage(host.page, "Fix the login page");
    await expect(host.page.locator(".chat-log").getByText(/Mock response: Fix the login page/u)).toBeVisible();
    await pairWithFullAccess(host.page, page);

    // Marks the page, so a reload of the window would show.
    await page.evaluate(() => Object.assign(window, { sameWindow: true }));
    const chats = page.getByRole("complementary", { name: "Projects and agents" });
    const theirs = chats.getByRole("button", { name: /Fix the login page.*, on /u });
    await expect(theirs).toBeVisible({ timeout: 30_000 });
    const inFolder = chats.getByRole("region", { name: basename(a.repo) });
    await expect(inFolder.getByRole("button", { name: /Fix the login page.*, on /u })).toBeVisible();
    await expect(theirs.locator(".machine-tag")).toBeVisible();
    await shoot(page, "one-0-by-project");
    // In the one list, the row itself says the folder and the computer.
    await chats.getByRole("group", { name: "List chats" }).getByRole("button").first().click();
    await expect(theirs.locator(".activity-project")).toHaveText(basename(a.repo));
    await expect(theirs.locator(".machine-tag")).toBeVisible();
    await chats.locator(".sidebar-scope").click();
    await shoot(page, "one-0-menu");
    await page.getByRole("menuitemcheckbox", { name: /Computer . Connected/u }).click();
    await expect(chats.getByRole("button", { name: /^Open /u })).toBeVisible();
    await expect(theirs).toBeVisible();
    await shoot(page, "one-1-sidebar");
    await theirs.click();
    const there = machinePage(page);
    await expect(there.locator(".chat-log").getByText(/Mock response: Fix the login page/u)).toBeVisible({
      timeout: 30_000,
    });
    const composer = there.getByRole("textbox", { name: "Message Codex" });
    await composer.fill("And the logout page");
    await composer.press("Enter");
    await expect(there.locator(".chat-log").getByText(/Mock response: .*And the logout page/su)).toBeVisible();
    await expect(host.page.locator(".chat-log").getByText(/Mock response: .*And the logout page/su)).toBeVisible();
    await expect(theirs).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".machine-frame-bar")).toHaveCount(0);
    await expect(there.locator(".columns-lead")).toHaveCount(0);
    await shoot(page, "one-2-their-chat");
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(page.locator("iframe.machine-frame")).toBeHidden();

    await writeFile(join(b.repo, "README.md"), "# Changed here\n");
    const start = page.getByRole("textbox", { name: /^Message /u });
    await start.fill("Add a dark theme");
    const place = page.getByRole("button", { name: /^Pick where this chat runs/u });
    const pickOther = async () => {
      await place.click();
      await page.getByRole("option", { name: /Connected/u }).click();
    };
    await place.click();
    await shoot(page, "one-3-pick");
    await page.keyboard.press("Escape");
    await pickOther();
    const runOn = page.getByRole("dialog", { name: /^Run on/u });
    await expect(runOn).toContainText("goes on with the same account, me@example.com.", { timeout: 30_000 });
    await shoot(page, "one-4-same-account");

    // The other computer's person signs in as someone else.
    await codexSignedInAs(a.root, "work@example.com");
    await runOn.getByRole("button", { name: "Cancel" }).click();
    await pickOther();
    await expect(runOn).toContainText("is signed in as work@example.com", { timeout: 30_000 });
    const go = runOn.getByRole("button", { name: /^Continue on/u });
    await expect(go).toBeDisabled();
    await shoot(page, "one-5-other-account");
    await runOn.getByRole("button", { name: /^Agent/u }).click();
    await page.getByRole("option", { name: /Codex/u }).click();
    await go.click();
    await expect(runOn).toHaveCount(0, { timeout: 60_000 });
    await expect(composer).toHaveValue("Add a dark theme", { timeout: 30_000 });
    await shoot(page, "one-6-draft-there");
    await composer.press("Enter");
    // The project is new there, so ZLI asks once whether agents may work in it.
    await there.getByRole("button", { name: "Let agents work" }).click();
    await expect(there.locator(".chat-log").getByText(/Mock response: .*Add a dark theme/su)).toBeVisible({
      timeout: 30_000,
    });
    const folder = await host.page.evaluate(async () => {
      const projection = await window.zli?.runtime.getProjection();
      const thread = projection?.threads.at(-1);
      return projection?.worktrees.find((entry) => entry.worktreeId === thread?.worktreeId)?.path;
    });
    // macOS reaches its temp folder through a link, so both sides are resolved first.
    const [inside, home] = await Promise.all([realpath(folder ?? ""), realpath(hostHome)]);
    expect(inside.toLowerCase().startsWith(home.toLowerCase())).toBe(true);
    expect((await readFile(join(folder ?? "", "README.md"), "utf8")).trim()).toBe("# Changed here");
    // The folder here is as it was, and what was typed left with the chat.
    expect((await readFile(join(b.repo, "README.md"), "utf8")).trim()).toBe("# Changed here");
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(page.locator("iframe.machine-frame")).toBeHidden();
    await expect(page.getByRole("textbox", { name: /^Message /u })).toHaveValue("");
    expect(await page.evaluate(() => (window as { sameWindow?: boolean }).sameWindow)).toBe(true);
  } finally {
    if (guest) await closeDesktop(guest);
    if (host) await closeDesktop(host);
  }
});
