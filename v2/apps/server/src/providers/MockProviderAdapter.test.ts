import { ThreadId } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import { ONE_MARKER } from "../buddies/manageBrief.js";
import { MockProviderAdapter } from "./MockProviderAdapter.js";
import type { ProviderEvent } from "./ProviderService.js";

describe("MockProviderAdapter", () => {
  it("calls the work done when ZLI asks how a stopped job goes on", async () => {
    vi.useFakeTimers();
    try {
      const adapter = new MockProviderAdapter();
      const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000002");
      const events: ProviderEvent[] = [];
      adapter.subscribe((event) => events.push(event));
      await adapter.startSession({ threadId, cwd: "C:/repo" });
      const text = `The job: [steps]\n\n${ONE_MARKER}\n  [[ask]]<your question>[[/ask]]`;
      await adapter.sendTurn({ threadId, text });
      await vi.advanceTimersByTimeAsync(10);

      expect(events.map(({ type }) => type)).toEqual(["turn.started", "assistant.delta", "turn.completed"]);
      expect(events[1]).toMatchObject({ text: "[[done]]The mock agent did it.[[/done]]" });
    } finally {
      vi.useRealTimers();
    }
  });
});
