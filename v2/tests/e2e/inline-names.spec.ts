import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, type Page, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
} from "./desktop-fixtures.js";

const PULL = "https://github.com/RosMengHeang/ZLI/pull/373";

const shot = async (page: Page, name: string) => {
  const dir = process.env.ZLI_E2E_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
};

test("a skill and a link read as an icon and a name in the message, and undo and the caret still work", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  const skill = join(repo, ".agents", "skills", "code-review");
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "---\nname: code-review\ndescription: Review a diff.\n---\n\nRead it.\n");
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root, { sidebarView: "projects" });
    const page = fixture.page;
    await openNewAgentOptions(page);
    const dialog = page.getByRole("dialog", { name: "New agent" });
    await dialog.getByText("Codex", { exact: true }).click();
    await dialog.getByText("Chat", { exact: true }).click();
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Alpha");
    await dialog.getByRole("button", { name: "Start agent" }).click();
    const box = page.getByRole("textbox", { name: "Message Alpha" });
    await expect(box).toBeEnabled({ timeout: 30_000 });
    await box.click();

    const drawn = page.locator(".composer-mentions .model-mention");
    // What a copy of the box gives, which is the draft behind it.
    const draft = () =>
      box.evaluate((element) => {
        const textarea = element as HTMLTextAreaElement;
        const { selectionStart, selectionEnd } = textarea;
        textarea.select();
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", textarea.value);
        textarea.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData }));
        textarea.setSelectionRange(selectionStart, selectionEnd);
        return clipboardData.getData("text/plain");
      });
    // Goes in at once, like a paste, without touching the clipboard of whoever runs this.
    const paste = (text: string) => page.keyboard.insertText(text);

    await page.keyboard.type("Use $code");
    await expect(page.getByRole("option", { name: /code-review/u })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(drawn).toHaveText([/code-review$/u]);
    await page.keyboard.type("on ");
    await paste(PULL);
    await expect(drawn).toHaveCount(2);
    await expect(page.locator(".composer-chip")).toHaveCount(0);
    expect(await draft()).toBe(`Use $code-review on ${PULL}`);

    // Undo takes the pasted link away in one step, and redo brings it back.
    await page.keyboard.press("ControlOrMeta+Z");
    await expect(drawn).toHaveCount(1);
    expect(await draft()).toBe("Use $code-review on ");
    await page.keyboard.press("ControlOrMeta+Shift+Z");
    await expect(drawn).toHaveCount(2);

    // A name finished by hand is one more step for undo, not the end of its history.
    await page.keyboard.type(" and $code-review");
    await expect(drawn).toHaveCount(3);
    await page.keyboard.press("Escape");
    await page.keyboard.press("ControlOrMeta+Z");
    await expect(drawn).toHaveCount(2);
    expect(await draft()).toBe(`Use $code-review on ${PULL} and $code-revie`);
    await box.fill(`Use $code-review on ${PULL}`);

    // An address typed in the middle keeps the caret where the person is typing.
    await page.keyboard.press("Home");
    await page.keyboard.type("See http://localhost:3000/a then ");
    expect(await draft()).toBe(`See http://localhost:3000/a then Use $code-review on ${PULL}`);
    await expect(drawn).toHaveCount(3);
    await page.waitForTimeout(process.env.ZLI_E2E_SHOTS ? 600 : 0);
    await shot(page, "1-box");

    // The drawn text ends where the box's own text ends, so the caret sits on the letters.
    const drift = await box.evaluate((element) => {
      const textarea = element as HTMLTextAreaElement;
      const layer = textarea.parentElement?.querySelector(".composer-mentions") as HTMLElement;
      const style = getComputedStyle(textarea);
      const plain = document.createElement("div");
      plain.textContent = `${textarea.value}\u200b`;
      plain.style.cssText = `position:absolute;visibility:hidden;white-space:pre-wrap;overflow-wrap:break-word;width:${textarea.clientWidth - Number.parseFloat(style.paddingRight)}px;font:${style.font};letter-spacing:${style.letterSpacing};line-height:${style.lineHeight}`;
      document.body.append(plain);
      const end = (node: HTMLElement) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const last = [...range.getClientRects()].at(-1) as DOMRect;
        const box = node.getBoundingClientRect();
        return {
          x: last.right - box.left - Number.parseFloat(getComputedStyle(node).paddingLeft),
          y: last.bottom - box.top,
        };
      };
      const [a, b] = [end(layer), end(plain)];
      plain.remove();
      return { x: Math.abs(a.x - b.x), y: Math.abs(a.y - b.y) };
    });
    expect(drift.x).toBeLessThan(1);
    expect(drift.y).toBeLessThan(2);

    // Ctrl+click on a link opens it, Cmd+click on macOS, where Ctrl+click is a right click.
    // The app's own opener is swapped out so no real browser starts.
    await fixture.app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("zli:app:open-external");
      ipcMain.handle("zli:app:open-external", (_event, input) => {
        (globalThis as { opened?: string }).opened = (input as { url: string }).url;
      });
    });
    const link = await drawn.first().boundingBox();
    if (!link) throw new Error("The link is not drawn.");
    await page.keyboard.down("ControlOrMeta");
    await page.mouse.click(link.x + 40, link.y + link.height / 2);
    await page.keyboard.up("ControlOrMeta");
    await expect
      .poll(() => fixture?.app.evaluate(() => (globalThis as { opened?: string }).opened))
      .toBe("http://localhost:3000/a");

    // Backspace right after the hidden "https://" takes all of it, and right after a skill the whole name.
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("$code-review");
    await expect(drawn).toHaveCount(1);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");
    expect(await draft()).toBe("");

    await page.keyboard.type("Use $code");
    await expect(page.getByRole("option", { name: /code-review/u })).toBeVisible();
    await page.keyboard.press("Enter");
    await page.keyboard.type("on ");
    await paste(PULL);
    await page.keyboard.press("Enter");
    const sent = page.locator(".chat-message-user").last();
    await expect(sent.locator("p")).toHaveText("Use code-review on PR #373");
    await expect(sent.locator("p svg")).toHaveCount(2);
    await expect(sent.locator(".chat-context-tag")).toHaveCount(0);
    await shot(page, "2-sent");
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
