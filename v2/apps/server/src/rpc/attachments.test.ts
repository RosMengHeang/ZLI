import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  AttachmentError,
  MAX_ATTACHMENT_BYTES,
  matchesMimeType,
  readThreadAttachment,
  storeThreadAttachments,
  withAttachedPaths,
} from "./attachments.js";

const threadId = "00000000-0000-4000-8000-000000000701";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const roots: string[] = [];

async function tempRoot(): Promise<string> {
  // macOS and Windows temp dirs sit behind a symlink or an 8.3 short name, and the server returns resolved paths.
  const root = await realpath(await mkdtemp(join(tmpdir(), "zli-attachments-")));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("readThreadAttachment", () => {
  it("returns the bytes of a stored attachment", async () => {
    const root = await tempRoot();
    const [stored] = await storeThreadAttachments(root, threadId, [
      { name: "shot.png", mimeType: "image/png", dataBase64: PNG.toString("base64") },
    ]);
    await expect(readThreadAttachment(stored)).resolves.toEqual({
      name: "shot.png",
      mimeType: "image/png",
      size: PNG.length,
      dataBase64: PNG.toString("base64"),
    });
  });

  it("refuses a path no message recorded, and says when the file is gone", async () => {
    await expect(readThreadAttachment(undefined)).rejects.toThrow("not part of the conversation");
    const root = await tempRoot();
    await expect(
      readThreadAttachment({ name: "gone.png", mimeType: "image/png", path: join(root, "gone.png") }),
    ).rejects.toThrow("gone.png is no longer on this computer.");
  });
});

describe("storeThreadAttachments", () => {
  it("writes uploaded bytes under the thread directory and returns path-only attachments", async () => {
    const root = await tempRoot();
    const [stored] = await storeThreadAttachments(root, threadId, [
      { name: "shot.png", mimeType: "image/png", dataBase64: PNG.toString("base64") },
    ]);

    expect(stored).toMatchObject({ name: "shot.png", mimeType: "image/png" });
    expect(stored).not.toHaveProperty("dataBase64");
    expect(stored?.path.startsWith(join(root, threadId))).toBe(true);
    expect(stored?.path.endsWith(".png")).toBe(true);
    expect(await readFile(stored?.path ?? "")).toEqual(PNG);
  });

  it("stores the same bytes at the same path so retried commands stay identical", async () => {
    const root = await tempRoot();
    const upload = { name: "shot.png", mimeType: "image/png" as const, dataBase64: PNG.toString("base64") };
    const [first] = await storeThreadAttachments(root, threadId, [upload]);
    const [second] = await storeThreadAttachments(root, threadId, [upload]);
    expect(second?.path).toBe(first?.path);
  });

  it("rejects bytes that do not match the declared image type", async () => {
    const root = await tempRoot();
    await expect(
      storeThreadAttachments(root, threadId, [
        { name: "fake.jpg", mimeType: "image/jpeg", dataBase64: PNG.toString("base64") },
      ]),
    ).rejects.toThrow("Attachment fake.jpg is not a image/jpeg image.");
    await expect(
      storeThreadAttachments(root, threadId, [
        { name: "script.png", mimeType: "image/png", dataBase64: Buffer.from("#!/bin/sh\n").toString("base64") },
      ]),
    ).rejects.toBeInstanceOf(AttachmentError);
  });

  it("rejects images larger than 10 MiB and malformed base64", async () => {
    const root = await tempRoot();
    const large = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
    PNG.copy(large);
    await expect(
      storeThreadAttachments(root, threadId, [
        { name: "large.png", mimeType: "image/png", dataBase64: large.toString("base64") },
      ]),
    ).rejects.toThrow("larger than 10 MiB");
    await expect(
      storeThreadAttachments(root, threadId, [{ name: "bad.png", mimeType: "image/png", dataBase64: "iVBO R w==" }]),
    ).rejects.toThrow("not valid base64");
  });

  it("accepts a client path only when it points at an image already stored for the thread", async () => {
    const root = await tempRoot();
    const [stored] = await storeThreadAttachments(root, threadId, [
      { name: "shot.png", mimeType: "image/png", dataBase64: PNG.toString("base64") },
    ]);
    await expect(
      storeThreadAttachments(root, threadId, [{ name: "again.png", mimeType: "image/png", path: stored?.path ?? "" }]),
    ).resolves.toMatchObject([{ name: "again.png", path: stored?.path }]);

    const outside = join(root, "outside.png");
    await writeFile(outside, PNG);
    await expect(
      storeThreadAttachments(root, threadId, [{ name: "outside.png", mimeType: "image/png", path: outside }]),
    ).rejects.toThrow("must be a file stored for this thread");
    await expect(
      storeThreadAttachments(root, threadId, [
        { name: "escape.png", mimeType: "image/png", path: join(root, threadId, "..", "outside.png") },
      ]),
    ).rejects.toThrow("must be a file stored for this thread");

    const otherThread = join(root, "00000000-0000-4000-8000-000000000702");
    await mkdir(otherThread, { recursive: true });
    await writeFile(join(otherThread, "other.png"), PNG);
    await expect(
      storeThreadAttachments(root, threadId, [
        { name: "other.png", mimeType: "image/png", path: join(otherThread, "other.png") },
      ]),
    ).rejects.toThrow("must be a file stored for this thread");
  });

  it("stores pasted UTF-8 text as a .txt file and rejects binary data sent as text", async () => {
    const root = await tempRoot();
    const pasted = "const caf\u00e9 = 1;\nconsole.log(caf\u00e9);\n";
    const [stored] = await storeThreadAttachments(root, threadId, [
      { name: "pasted-text-1.txt", mimeType: "text/plain", dataBase64: Buffer.from(pasted).toString("base64") },
    ]);
    expect(stored).toMatchObject({ name: "pasted-text-1.txt", mimeType: "text/plain" });
    expect(stored?.path.endsWith(".txt")).toBe(true);
    expect(await readFile(stored?.path ?? "", "utf8")).toBe(pasted);
    await expect(
      storeThreadAttachments(root, threadId, [{ name: "again.txt", mimeType: "text/plain", path: stored?.path ?? "" }]),
    ).resolves.toMatchObject([{ name: "again.txt", path: stored?.path }]);

    await expect(
      storeThreadAttachments(root, threadId, [
        { name: "image.txt", mimeType: "text/plain", dataBase64: PNG.toString("base64") },
      ]),
    ).rejects.toThrow("Attachment image.txt is not plain UTF-8 text.");
  });

  it("rejects uploads when the runtime has no attachment directory", async () => {
    await expect(
      storeThreadAttachments(undefined, threadId, [
        { name: "shot.png", mimeType: "image/png", dataBase64: PNG.toString("base64") },
      ]),
    ).rejects.toThrow("unavailable");
  });
});

describe("matchesMimeType", () => {
  it("recognizes each supported signature", () => {
    expect(matchesMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg")).toBe(true);
    expect(matchesMimeType(Buffer.from("GIF89a"), "image/gif")).toBe(true);
    expect(matchesMimeType(Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 "), "image/webp")).toBe(true);
    expect(matchesMimeType(Buffer.from("RIFF\x10\x00\x00\x00WAVEfmt "), "image/webp")).toBe(false);
    expect(matchesMimeType(Buffer.from([0x89, 0x50]), "image/png")).toBe(false);
    expect(matchesMimeType(Buffer.from("plain words"), "text/plain")).toBe(true);
    expect(matchesMimeType(Buffer.from([0x66, 0x00, 0x6f]), "text/plain")).toBe(false);
    expect(matchesMimeType(Buffer.from([0xc3, 0x28]), "text/plain")).toBe(false);
    expect(matchesMimeType(Buffer.from('<?xml version="1.0"?>\n<svg viewBox="0 0 1 1"></svg>'), "image/svg+xml")).toBe(
      true,
    );
    expect(matchesMimeType(Buffer.from("<html><body></body></html>"), "image/svg+xml")).toBe(false);
  });
});

describe("withAttachedPaths", () => {
  it("lists stored files after the message the way the desktop's buddy chat does", () => {
    expect(withAttachedPaths(["/a/b.jpg", "/a/c.png"], "Look")).toBe(
      "Look\n\nAttached files:\n- `/a/b.jpg`\n- `/a/c.png`",
    );
    expect(withAttachedPaths([], "Look")).toBe("Look");
  });
});
