import { deflateRawSync } from "node:zlib";

import type { RuntimeProjection, ThreadMessageProjection } from "@zli-v2/contracts";
import { PACKED_MARK } from "@zli-v2/remote-protocol";

/** Smaller messages stay plain: compressing them saves little and costs the phone time. */
const PACK_FROM_BYTES = 1_024;

/**
 * A projection without what the phone does not show: checkpoints, usage records, and the tool steps of chats it has not
 * opened. Those steps are most of a busy desktop's projection. Running ones stay, since lists say what an agent is doing.
 * A page an agent showed keeps its title only: the phone names it and leaves drawing it to the desktop.
 */
export function slimProjection(projection: RuntimeProjection, threads: ReadonlySet<string>): RuntimeProjection {
  const { checkpoints: _checkpoints, usage: _usage, parkedThreads: _parked, activities, ...kept } = projection;
  const rest = { ...kept, ...(kept.messages ? { messages: kept.messages.map(withoutPage) } : {}) };
  if (!activities) return rest;
  return {
    ...rest,
    activities: activities.filter((activity) => activity.status === "running" || threads.has(activity.threadId)),
  };
}

function withoutPage(message: ThreadMessageProjection): ThreadMessageProjection {
  // The contract wants some HTML, so one character stands in for the page.
  return message.visual?.kind === "html" ? { ...message, visual: { ...message.visual, html: "-" } } : message;
}

/** The message as bytes to seal, compressed when it is large. The phone reads both (see unpackJson). */
export function packJson(value: unknown): Uint8Array {
  const json = Buffer.from(JSON.stringify(value));
  if (json.length < PACK_FROM_BYTES) return json;
  return Buffer.concat([Buffer.of(PACKED_MARK), deflateRawSync(json)]);
}
