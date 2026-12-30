import { describe, expect, it } from "vitest";

import { compactedChats } from "./compaction.js";
import type { ThreadMessageProjection } from "./provider.js";

const said = (threadId: string, role: string, text: string, minute: number) =>
  ({
    messageId: `${threadId}-${minute}`,
    threadId,
    role,
    text,
    createdAt: `2026-01-01T00:0${minute}:00.000Z`,
  }) as unknown as ThreadMessageProjection;

describe("compactedChats", () => {
  it("lists chats that compacted last, with when something else was last said", () => {
    const compacted = compactedChats([
      said("a", "user", "add tests", 1),
      said("a", "assistant", "Done", 2),
      said("a", "user", "/compact keep the task", 3),
      said("a", "assistant", "Compacted", 4),
      said("b", "user", "/compact", 1),
      said("b", "user", "go on", 2),
      said("c", "user", "hello", 1),
    ]);
    expect([...compacted]).toEqual([["a", "2026-01-01T00:02:00.000Z"]]);
  });
});
