import { inflateSync } from "fflate";

import { utf8Decode } from "./bytes.js";

/** First byte of a compressed message. JSON never starts with it, so plain and compressed frames can mix. */
export const PACKED_MARK = 1;

/** Reads a message from the desktop, compressed (raw DEFLATE after the mark) or plain JSON. */
export function unpackJson(plaintext: Uint8Array): unknown {
  const bytes = plaintext[0] === PACKED_MARK ? inflateSync(plaintext.subarray(1)) : plaintext;
  return JSON.parse(utf8Decode(bytes)) as unknown;
}
