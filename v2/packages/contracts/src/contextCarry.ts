import type { ProviderCapabilities } from "./provider.js";

/**
 * How a chat's context carries on with one agent, from what its adapter reports. Every agent gets the project
 * notes, a handoff brief and a compaction's kept checkpoint the same way, as text ahead of a message, so those
 * need no capability. What differs is how it compacts, and whether a handoff can say what to keep.
 */
export type ContextCarry = {
  /** native: the agent compacts its own session. summary: ZLI asks for a summary and moves to a fresh session. */
  compaction: "native" | "summary";
  /** Focus text ("keep the API decisions") reaches the compaction. ZLI's summary request always takes it. */
  compactionFocus: boolean;
};

export function contextCarry(capabilities: ProviderCapabilities | undefined): ContextCarry {
  const native = capabilities?.compaction === "native";
  return {
    compaction: native ? "native" : "summary",
    compactionFocus: !native || capabilities?.compactionInstructions === true,
  };
}

/** One sentence on how this agent compacts, for the person deciding whether to compact or switch. */
export function contextCarryText(name: string, carry: ContextCarry): string {
  if (carry.compaction === "summary")
    return `${name} has no compact command, so it writes a summary and carries on in a fresh session.`;
  return carry.compactionFocus
    ? `${name} compacts its own session and takes focus text after /compact.`
    : `${name} compacts its own session. Focus text after /compact is not passed on.`;
}
