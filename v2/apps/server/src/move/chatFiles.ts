import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  AttachmentMimeType,
  type ThreadAttachment,
  type ThreadMessageProjection,
  type ThreadQueuedMessage,
} from "@zli-v2/contracts";
import * as z from "zod";

import { ATTACHMENT_EXTENSIONS, MAX_ATTACHMENT_BYTES, matchesMimeType } from "../rpc/attachments.js";
import { MoveError, plainFileSize } from "./GitPackage.js";

/** Pictures and files that messages carry. In a package each is named by its content, and sent once. */
export const PackedFile = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/u), mimeType: AttachmentMimeType });
export type PackedFile = z.infer<typeof PackedFile>;

type Carrier = Pick<ThreadMessageProjection | ThreadQueuedMessage, "attachments">;

/** Reads the files these messages carry. One that is gone or damaged is left out rather than stopping the move. */
export async function collectFiles(messages: readonly Carrier[]): Promise<{
  files: Array<PackedFile & { path: string; bytes: number }>;
  /** What stands for each file in the package, by its path here. */
  names: Map<string, string>;
}> {
  const files = new Map<string, PackedFile & { path: string; bytes: number }>();
  const names = new Map<string, string>();
  for (const { path, mimeType } of messages.flatMap((message) => message.attachments ?? [])) {
    if (names.has(path)) continue;
    const size = await plainFileSize(path);
    if (!size || size > MAX_ATTACHMENT_BYTES) continue;
    const bytes = await readFile(path).catch(() => undefined);
    if (!bytes || !matchesMimeType(bytes, mimeType)) continue;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    names.set(path, sha256);
    if (!files.has(sha256)) files.set(sha256, { sha256, mimeType, path, bytes: bytes.byteLength });
  }
  return { files: [...files.values()], names };
}

/** Points each attachment at its name in the package, or at its place on this machine, and drops the ones without. */
export function renameFiles<T extends Carrier>(
  message: T,
  rename: (attachment: ThreadAttachment) => string | undefined,
): T {
  const { attachments, ...rest } = message;
  const kept = (attachments ?? []).flatMap((attachment) => {
    const path = rename(attachment);
    return path ? [{ ...attachment, path }] : [];
  });
  return (kept.length > 0 ? { ...rest, attachments: kept } : rest) as T;
}

export const storedFilePath = (root: string, threadId: string, file: PackedFile) =>
  join(root, threadId, `${file.sha256}.${ATTACHMENT_EXTENSIONS[file.mimeType]}`);

/** Checks that a file is what the package says it is. */
export function checkFile(file: PackedFile, bytes: Buffer): void {
  if (
    bytes.byteLength > MAX_ATTACHMENT_BYTES ||
    createHash("sha256").update(bytes).digest("hex") !== file.sha256 ||
    !matchesMimeType(bytes, file.mimeType)
  )
    throw new MoveError("An attachment in the package is not what it says it is.");
}

export async function storeFile(path: string, bytes: Buffer, next: string): Promise<void> {
  // The name is the content's hash, so a file already here is this one.
  if (
    await access(path).then(
      () => true,
      () => false,
    )
  )
    return;
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(next, bytes, { mode: 0o600 });
  await rename(next, path);
}
