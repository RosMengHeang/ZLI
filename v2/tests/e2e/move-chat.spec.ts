import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
import { codexSignedInAs, machinePage, pairWithFullAccess } from "./peer-fixtures.js";

const run = promisify(execFile);
const shots = process.env.ZLI_E2E_SHOTS;
const shoot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
};

/** The folder the newest agent works in, on the machine the window shows. */
const chatFolder = (page: Page) =>
  page.evaluate(async () => {
    const projection = await window.zli?.runtime.getProjection();
    const thread = projection?.threads.at(-1);
    return projection?.worktrees.find((entry) => entry.worktreeId === thread?.worktreeId)?.path;
  });

test("a chat moves to another desktop with its files, works there, and comes home", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  test.setTimeout(240_000);
  const a = await createGitFixture();
  const b = await createGitFixture();
  // The host has the same project already, as two computers of one person usually do.
  const shared = join(a.root, "shared-repo");
  await run("git", ["clone", "--quiet", b.repo, shared]);
  await run("git", ["-C", shared, "remote", "remove", "origin"]);
  let host: DesktopFixture | undefined;
  let guest: DesktopFixture | undefined;
  try {
    // Both computers are signed in as the same person, so the move asks nothing about the agent.
    host = await launchDesktop(shared, a.root, { env: await codexSignedInAs(a.root, "me@example.com") });
    guest = await launchDesktop(b.repo, b.root, { env: await codexSignedInAs(b.root, "me@example.com") });
    const { page, app } = guest;
    await pairWithFullAccess(host.page, page);

    await openNewAgentOptions(page);
    const newAgent = page.getByRole("dialog", { name: "New agent" });
    await newAgent.getByText("Codex", { exact: true }).click();
    await newAgent.getByText("Chat", { exact: true }).click();
    await newAgent.getByRole("button", { name: "Start agent" }).click();
    const log = Array.from({ length: 60 }, (_, index) => `12:00:${String(index).padStart(2, "0")} request ok`).join(
      "\n",
    );
    await page.getByRole("textbox", { name: "Message Codex" }).evaluate((element, text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, log);
    await expect(page.getByRole("list", { name: "Attachments" })).toContainText("60 lines");
    await sendChatMessage(page, "Check the cache");
    await expect(page.locator(".chat-log").getByText(/Mock response: Check the cache/u)).toBeVisible();
    const home = await chatFolder(page);
    if (!home) throw new Error("The chat has no folder.");
    await writeFile(join(home, "README.md"), "# Changed before the move\n");
    await writeFile(join(home, "new.txt"), "new\n");

    const asked = await app.evaluateHandle(({ dialog }) => {
      const titles: string[] = [];
      dialog.showMessageBox = (async (...args: unknown[]) => {
        titles.push((args.at(-1) as { title?: string }).title ?? "");
        return { response: 0, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
      return titles;
    });
    await page.keyboard.press("Control+K");
    await page.getByRole("textbox", { name: "Search commands" }).fill("Move to another machine");
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Move chat" });
    await expect(dialog).toContainText("2 changed files");
    await expect(dialog).toContainText("Codex goes on with the same account, me@example.com.");
    await expect(dialog).toContainText("Whoever uses it can read what you send.");
    await shoot(page, "move-1-dialog");
    await dialog.getByRole("button", { name: "Move chat", exact: true }).click();
    const notice = page.locator(".move-notice");
    await expect(notice).toContainText("This chat is on", { timeout: 60_000 });
    expect(await asked.jsonValue()).toEqual([]);
    await expect(page.getByRole("textbox", { name: "Message Codex" })).toHaveCount(0);
    await shoot(page, "move-2-departed");

    await notice.getByRole("button", { name: "Open", exact: true }).click();
    // It opens beside this computer's chats, in the same window.
    const there = machinePage(page);
    await expect(there.locator(".chat-log").getByText(/Mock response: Check the cache/u)).toBeVisible({
      timeout: 30_000,
    });
    const composer = there.getByRole("textbox", { name: "Message Codex" });
    const say = async (text: string) => {
      await composer.fill(text);
      await expect(there.getByRole("button", { name: "Send", exact: true })).toBeEnabled({ timeout: 30_000 });
      await composer.press("Enter");
    };
    await say("Go on over there");
    await expect(there.locator(".chat-log").getByText(/Mock response: .*Go on over there/su)).toBeVisible();
    await shoot(page, "move-3-there");
    const away = await chatFolder(host.page);
    if (!away?.includes("shared-repo-worktrees")) throw new Error("The chat has no folder on the other desktop.");
    const read = async (folder: string, file: string) =>
      (await readFile(join(folder, file), "utf8")).replaceAll("\r\n", "\n");
    expect(await read(away, "README.md")).toBe("# Changed before the move\n");
    expect(await read(away, "new.txt")).toBe("new\n");
    await writeFile(join(away, "new.txt"), "changed there\n");
    // The file added to the first message came along, and sits in the other desktop's own data folder.
    await expect(there.locator(".chat-attachments")).toContainText("pasted-text-1.txt");
    const arrived = await host.page.evaluate(async () => {
      const projection = await window.zli?.runtime.getProjection();
      return projection?.messages.flatMap((message) => message.attachments ?? []).at(0)?.path;
    });
    expect(arrived?.toLowerCase().startsWith(a.root.toLowerCase())).toBe(true);
    expect(await readFile(arrived ?? "", "utf8")).toBe(log);

    // It comes home while its agent works and a message waits.
    await say("[steps] [slow] Fix the route");
    await composer.fill("Then tidy up");
    await composer.press("Control+Enter");
    await expect(there.getByRole("region", { name: "Queued messages" })).toContainText("Then tidy up");
    // Both copies are in the project's folder; the one over there names its computer.
    const copies = page.locator(".sidebar-project").getByRole("button", { name: /Check the cache/u });
    await expect(copies.and(page.getByRole("button", { name: /, on .*Working/u }))).toBeVisible({ timeout: 15_000 });
    await shoot(page, "move-3b-working");

    // Home again, from the old copy under its local project in the sidebar.
    await copies.and(page.getByRole("button", { name: /^(?!.*, on )/u })).click();
    await expect(notice).toContainText("This chat is on", { timeout: 30_000 });
    await notice.getByRole("button", { name: "Bring back" }).click();
    const back = page.getByRole("dialog", { name: "Move chat" });
    await expect(back.getByRole("button", { name: "Bring back" })).toBeEnabled({ timeout: 30_000 });
    await shoot(page, "move-4-back");
    await back.getByRole("button", { name: "Bring back" }).click();
    await expect(notice).toHaveCount(0, { timeout: 60_000 });
    await expect(page.locator(".chat-log")).toContainText("Go on over there");
    await expect(page.locator(".chat-log").getByText(/Mock response: .*Then tidy up/su)).toBeVisible({
      timeout: 30_000,
    });
    await sendChatMessage(page, "Home again");
    await expect(page.locator(".chat-log").getByText(/Mock response: .*Home again/su)).toBeVisible();
    expect(await read(home, "new.txt")).toBe("changed there\n");
    await shoot(page, "move-5-home");
  } finally {
    if (guest) await closeDesktop(guest);
    if (host) await closeDesktop(host);
  }
});
