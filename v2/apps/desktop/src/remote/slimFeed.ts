import { deflateRawSync } from "node:zlib";

import type { RuntimeProjection } from "@zli-v2/contracts";
import { PACKED_MARK } from "@zli-v2/remote-protocol";

/** Smaller messages stay plain: compressing them saves little and costs the phone time. */
const PACK_FROM_BYTES = 1_024;

/**
 * A projection without what the phone does not show: checkpoints, usage records, and the tool steps of chats it has not
 * opened. Those steps are most of a busy desktop's projection. Running ones stay, since lists say what an agent is doing.
 */
export function slimProjection(projection: RuntimeProjection, threads: ReadonlySet<string>): RuntimeProjection {
  const { checkpoints: _checkpoints, usage: _usage, activities, ...rest } = projection;
  if (!activities) return rest;
  return {
    ...rest,
    activities: activities.filter((activity) => activity.status === "running" || threads.has(activity.threadId)),
  };
}

/** The message as bytes to seal, compressed when it is large. The phone reads both (see unpackJson). */
export function packJson(value: unknown): Uint8Array {
  const json = Buffer.from(JSON.stringify(value));
  if (json.length < PACK_FROM_BYTES) return json;
  return Buffer.concat([Buffer.of(PACKED_MARK), deflateRawSync(json)]);
}
