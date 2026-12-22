import { execFile } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
} from "./desktop-fixtures.js";

const CLIP = fileURLToPath(new URL("./fixtures/clip.mp4", import.meta.url));

test("plays a linked video in the chat and the Files panel, and shows links as links", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  await mkdir(join(repo, "final"));
  await copyFile(CLIP, join(repo, "final", "1 Cloud - all 27.mp4"));
  // The agent works in its own worktree, which only has committed files.
  await promisify(execFile)("git", ["add", "."], { cwd: repo });
  await promisify(execFile)("git", ["commit", "-m", "Add video"], { cwd: repo });
  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root);
    const page = fixture.page;
    await openNewAgentOptions(page);
    const dialog = page.getByRole("dialog", { name: "New agent" });
    await dialog.getByText("Codex", { exact: true }).click();
    await dialog.getByText("Chat", { exact: true }).click();
    await dialog.getByRole("button", { name: "Start agent" }).click();

    const composer = page.getByRole("textbox", { name: "Message Codex" });
    await composer.fill("https://github.com/electron/electron");
    await expect(page.getByRole("list", { name: "Links in this message" })).toContainText("github.com/electron");
    await composer.fill("Look at https://github.com/electron/electron/pull/255");
    await expect(page.getByRole("list", { name: "Links in this message" })).toContainText("PR #255");
    await page.screenshot({ path: test.info().outputPath("composer.png") });

    await sendChatMessage(
      page,
      "Watch [the video](<final/1 Cloud - all 27.mp4>) or see https://github.com/electron/electron/pull/255",
    );
    await expect(page.locator(".chat-message-user button.md-link")).toHaveText("PR #255");

    const video = page.locator(".chat-video video");
    await expect(video).toHaveCount(1);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => Math.round(element.duration))).toBe(20);
    // Seeking works only when the app answers byte ranges.
    const reached = await video.evaluate(async (element: HTMLVideoElement) => {
      const seeked = new Promise((resolve) => element.addEventListener("seeked", resolve, { once: true }));
      element.currentTime = 15;
      await seeked;
      return element.currentTime;
    });
    expect(reached).toBe(15);
    await page.screenshot({ path: test.info().outputPath("chat.png") });

    await page.getByRole("button", { name: "the video", exact: true }).click();
    const panel = page.locator(".file-image-stage video");
    await expect.poll(() => panel.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBe(160);
    await page.screenshot({ path: test.info().outputPath("files.png") });
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
