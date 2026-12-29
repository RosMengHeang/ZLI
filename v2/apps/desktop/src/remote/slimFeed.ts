import { deflateRawSync } from "node:zlib";

import type { RuntimeProjection, ThreadMessageProjection, ThreadUsageRecord } from "@zli-v2/contracts";
import { PACKED_MARK } from "@zli-v2/remote-protocol";

/** Smaller messages stay plain: compressing them saves little and costs the phone time. */
const PACK_FROM_BYTES = 1_024;

/**
 * A projection without what the phone does not show: checkpoints, all but each chat's latest usage record with a context
 * size, and the tool steps of chats it has not opened. Those steps are most of a busy desktop's projection. Running ones stay, since lists say what an agent is doing.
 * A page an agent showed keeps its title only: the phone names it and leaves drawing it to the desktop.
 */
export function slimProjection(projection: RuntimeProjection, threads: ReadonlySet<string>): RuntimeProjection {
  const { checkpoints: _checkpoints, usage, parkedThreads: _parked, activities, ...kept } = projection;
  const rest = {
    ...kept,
    ...(kept.messages ? { messages: kept.messages.map(withoutPage) } : {}),
    ...(usage?.length ? { usage: latestContexts(usage) } : {}),
  };
  if (!activities) return rest;
  return {
    ...rest,
    activities: activities.filter((activity) => activity.status === "running" || threads.has(activity.threadId)),
  };
}

/** The record that says how full each chat's context is. A phone's context meter needs no other. */
function latestContexts(usage: readonly ThreadUsageRecord[]): ThreadUsageRecord[] {
  const latest = new Map<string, ThreadUsageRecord>();
  for (const record of usage) if (record.usage.contextTokens !== undefined) latest.set(record.threadId, record);
  return [...latest.values()];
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
