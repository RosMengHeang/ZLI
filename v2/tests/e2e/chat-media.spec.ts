import { execFile } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { expect, test } from "@playwright/test";

import {
  changeFullscreen,
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  launchDesktop,
  openNewAgentOptions,
  sendChatMessage,
} from "./desktop-fixtures.js";

const CLIP = fileURLToPath(new URL("./fixtures/clip.mp4", import.meta.url));
const SHOT = fileURLToPath(new URL("../../apps/desktop/build/icon.png", import.meta.url));

test("shows the recording and screenshot Droid saves in its own folder", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  const capture = join(root, "accounts", "work", ".factory", "temp", "capture", "machines");
  await mkdir(capture, { recursive: true });
  await copyFile(CLIP, join(capture, "demo.mp4"));
  await copyFile(SHOT, join(capture, "one.png"));
  const folder = capture.replaceAll("\\", "/");
  let fixture: DesktopFixture | undefined;
  try {
    // The fixture is in the system temp folder, which ZLI always reads, so the app gets another one.
    const temp = join(root, "temp");
    await mkdir(temp);
    fixture = await launchDesktop(repo, root, { env: { TEMP: temp, TMP: temp, TMPDIR: temp } });
    const page = fixture.page;
    await openNewAgentOptions(page);
    const dialog = page.getByRole("dialog", { name: "New agent" });
    await dialog.getByText("Codex", { exact: true }).click();
    await dialog.getByText("Chat", { exact: true }).click();
    await dialog.getByRole("button", { name: "Start agent" }).click();
    await sendChatMessage(
      page,
      `<video src="${folder}/demo.mp4" label="Open another chat"></video> ![their chat](${folder}/one.png)`,
    );
    const video = page.locator(".chat-video video");
    await expect(video).toHaveCount(1);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => Math.round(element.duration))).toBe(20);
    await expect(page.locator(".chat-video-name")).toHaveText("Open another chat");
    const image = page.locator(".chat-image > img");
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
    await page.screenshot({ path: test.info().outputPath("capture.png") });
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});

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
    // The box draws a link in its own line, with the site's icon in place of "https://".
    const link = page.locator(".composer-mentions .model-mention.is-link");
    await composer.fill("https://github.com/electron/electron");
    await expect(link).toContainText("github.com/electron/electron");
    await composer.fill("Look at https://github.com/electron/electron/pull/255");
    await expect(link).toContainText("github.com/electron/electron/pull/255");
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

    const fullscreen = () => page.evaluate(() => document.fullscreenElement?.tagName);
    await changeFullscreen(fixture, "enter", () =>
      video.evaluate((element: HTMLVideoElement) => element.requestFullscreen()),
    );
    await expect.poll(fullscreen).toBe("VIDEO");
    await page.screenshot({ path: test.info().outputPath("fullscreen.png") });
    await changeFullscreen(fixture, "leave", () => page.evaluate(() => document.exitFullscreen()));
    await expect.poll(fullscreen).toBeUndefined();

    await page.getByRole("button", { name: "the video", exact: true }).click();
    const panel = page.locator(".file-image-stage video");
    await expect.poll(() => panel.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBe(160);
    await page.screenshot({ path: test.info().outputPath("files.png") });
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
