import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MAX_NAME = 120;
/** Names Windows keeps for devices, with or without an extension. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu;

/** The file's own name without anything that could lead out of its folder or that a file system refuses. */
export function safeFileName(name: string): string {
  const last = name.split(/[\\/]/u).at(-1) ?? "";
  const clean = last.replace(/[\p{Cc}<>:"|?*`]+/gu, "-").replace(/^[.\s]+|[.\s]+$/gu, "");
  const dot = clean.lastIndexOf(".");
  const extension = dot > 0 ? clean.slice(dot).slice(0, 20) : "";
  const base = (dot > 0 ? clean.slice(0, dot) : clean).slice(0, MAX_NAME - extension.length);
  const full = `${base}${extension}`;
  if (!full) return "file";
  return DEVICE_NAME.test(full) ? `_${full}` : full;
}

/** Keeps a document a phone sent in a folder of its own, so two with one name stay apart. */
export async function savePhoneFile(root: string, name: string, data: Buffer): Promise<string> {
  const folder = join(root, randomUUID());
  await mkdir(folder, { recursive: true });
  const path = join(folder, safeFileName(name));
  await writeFile(path, data, { flag: "wx" });
  return path;
}
