import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { slimProjection } from "./slimFeed.js";

describe("the phone's light feed", () => {
  it("keeps a shown page's title and leaves its HTML on the desktop", () => {
    const visual = { kind: "html", title: "Results", html: "<p>".repeat(1_000), shownAt: "2026-12-01T08:00:00.000Z" };
    const projection = {
      messages: [
        { messageId: "1", text: "", visual },
        { messageId: "2", text: "Hi" },
      ],
    } as unknown as RuntimeProjection;
    const { messages } = slimProjection(projection, new Set());
    expect(messages?.[0]?.visual).toEqual({ ...visual, html: "-" });
    expect(messages?.[1]).toBe(projection.messages?.[1]);
  });
});
