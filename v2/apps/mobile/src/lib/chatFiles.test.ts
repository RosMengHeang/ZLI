import { describe, expect, it } from "vitest";

import { loadChatFile, loadWorktreeImage, normalizeImagePath, textFromBase64 } from "./chatFiles.js";
import { ids } from "./fixtures.js";

function desktop(answers: unknown[]) {
  let reads = 0;
  return {
    reads: () => reads,
    link: {
      command: async () =>
        ({ commandId: "c", accepted: true, result: answers[Math.min(reads++, answers.length - 1)] }) as never,
    },
  };
}

const file = { name: "a.png", mimeType: "image/png", size: 3, dataBase64: "AAAA" };

describe("chat files", () => {
  it("reads a picture once and keeps it", async () => {
    const { link, reads } = desktop([file]);
    expect(await loadChatFile(link, ids.working, "/kept.png")).toEqual({ ok: true, file });
    await loadChatFile(link, ids.working, "/kept.png");
    expect(reads()).toBe(1);
  });

  it("reads again after an answer without the file", async () => {
    const { link } = desktop([undefined, file]);
    expect(await loadChatFile(link, ids.working, "/retry.png")).toMatchObject({ ok: false });
    expect(await loadChatFile(link, ids.working, "/retry.png")).toMatchObject({ ok: true });
  });

  it("lets go of the oldest picture after many", async () => {
    const { link, reads } = desktop([file]);
    for (let index = 0; index < 25; index += 1) await loadChatFile(link, ids.working, `/many-${index}.png`);
    await loadChatFile(link, ids.working, "/many-0.png");
    expect(reads()).toBe(26);
  });

  it("reads base64 text with accents", () => {
    expect(textFromBase64("Y2Fmw6kg4pyT")).toBe("café ✓");
  });

  it("uses files.readData for relative paths and files.readImage for absolute paths", async () => {
    const sent: unknown[] = [];
    const link = {
      command: async (cmd: unknown) => {
        sent.push(cmd);
        return {
          commandId: "c",
          accepted: true,
          result: { path: "a.png", version: "v1", mimeType: "image/png", size: 3, dataBase64: "AAAA" },
        } as never;
      },
    };
    expect(normalizeImagePath(".\\assets\\my%20logo.png?v=1#top")).toBe("assets/my logo.png");
    const rel = await loadWorktreeImage(link, ids.feature, ".\\assets\\logo.png?v=2");
    const abs = await loadWorktreeImage(link, ids.feature, "D:/Side-Proj/out.png#hash");
    expect(rel.ok).toBe(true);
    expect(abs.ok).toBe(true);
    expect(sent).toEqual([
      { type: "files.readData", worktreeId: ids.feature, path: "assets/logo.png" },
      { type: "files.readImage", worktreeId: ids.feature, path: "D:/Side-Proj/out.png" },
    ]);
  });
});
