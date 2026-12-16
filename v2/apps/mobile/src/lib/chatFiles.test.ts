import { describe, expect, it } from "vitest";

import { loadChatFile, textFromBase64 } from "./chatFiles.js";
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
});
