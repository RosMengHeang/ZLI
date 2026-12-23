import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { MAX_MOVE_PACKAGE_BYTES, type MovePackageInfo } from "@zli-v2/contracts";

import { MoveError } from "./GitPackage.js";

/**
 * One file for a whole move: a first line, the length of a JSON header, the header, then each section's bytes in
 * order. The header lists every section's size, so nothing is read past what it says.
 */
const MAGIC = Buffer.from("ZLI-MOVE-1\n");
const MAX_HEADER_BYTES = 4 * 1024 * 1024;

export type Section = { bytes: number; source: Buffer | string };
export type SectionRange = { start: number; bytes: number };

export async function writePackage(
  path: string,
  header: Record<string, unknown>,
  sections: readonly Section[],
): Promise<MovePackageInfo> {
  const head = Buffer.from(JSON.stringify({ ...header, sections: sections.map((section) => section.bytes) }));
  if (head.byteLength > MAX_HEADER_BYTES) throw new MoveError("This chat's file list is too long to move.");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.byteLength);
  const total = MAGIC.length + 4 + head.byteLength + sections.reduce((sum, section) => sum + section.bytes, 0);
  if (total > MAX_MOVE_PACKAGE_BYTES)
    throw new MoveError("This is over 2 GB. Clone the project on the other machine first, then move the chat.");
  const hash = createHash("sha256");
  let written = 0;
  const file = createWriteStream(path, { mode: 0o600 });
  await pipeline(
    async function* () {
      yield MAGIC;
      yield length;
      yield head;
      for (const { source } of sections) {
        if (typeof source === "string") yield* createReadStream(source);
        else yield source;
      }
    },
    counted(hash, (bytes) => (written += bytes)),
    file,
  );
  if (written !== total) throw new MoveError("A file changed while it was being packed. Try again.");
  return { bytes: total, sha256: hash.digest("hex") };
}

function counted(hash: ReturnType<typeof createHash>, count: (bytes: number) => void): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      count(chunk.byteLength);
      done(null, chunk);
    },
  });
}

export async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Reads the header and where each section lies. The header's content is still unchecked JSON. */
export async function openPackage(path: string): Promise<{ header: unknown; sections: SectionRange[] }> {
  const size = (await stat(path)).size;
  const start = MAGIC.length + 4;
  const opening = await readRange(path, { start: 0, bytes: Math.min(size, start) });
  if (opening.byteLength < start || !opening.subarray(0, MAGIC.length).equals(MAGIC))
    throw new MoveError("This is not a ZLI move package.");
  const headerBytes = opening.readUInt32BE(MAGIC.length);
  if (headerBytes > MAX_HEADER_BYTES || start + headerBytes > size) throw new MoveError("The package is cut short.");
  let header: unknown;
  try {
    header = JSON.parse((await readRange(path, { start, bytes: headerBytes })).toString("utf8"));
  } catch {
    throw new MoveError("The package cannot be read.");
  }
  const sizes = (header as { sections?: unknown } | null)?.sections;
  if (!Array.isArray(sizes) || !sizes.every((bytes) => Number.isSafeInteger(bytes) && bytes >= 0))
    throw new MoveError("The package cannot be read.");
  let at = start + headerBytes;
  const sections = sizes.map((bytes: number) => {
    const range = { start: at, bytes };
    at += bytes;
    return range;
  });
  if (at !== size) throw new MoveError("The package is not the size it says.");
  return { header, sections };
}

export async function readRange(path: string, range: SectionRange): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(range.bytes);
    let read = 0;
    while (read < range.bytes) {
      const { bytesRead } = await file.read(buffer, read, range.bytes - read, range.start + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return buffer.subarray(0, read);
  } finally {
    await file.close();
  }
}

export async function copySection(path: string, range: SectionRange, to: string): Promise<void> {
  if (range.bytes === 0) throw new MoveError("The package has no files in it.");
  await pipeline(
    createReadStream(path, { start: range.start, end: range.start + range.bytes - 1 }),
    createWriteStream(to, { mode: 0o600 }),
  );
}
