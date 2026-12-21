import { deflateRawSync, inflateRawSync } from "node:zlib";

/** Shorter JSON is stored as text: deflate saves little on it and text stays readable in a SQL shell. */
const COMPRESS_FROM_CHARS = 512;

/** JSON as stored in a row: plain text when short, deflated bytes when long. */
export type StoredJson = string | Uint8Array;

export function packJson(json: string): StoredJson {
  if (json.length < COMPRESS_FROM_CHARS) return json;
  return deflateRawSync(json);
}

export function unpackJson(stored: StoredJson): string {
  return typeof stored === "string" ? stored : inflateRawSync(stored).toString("utf8");
}
