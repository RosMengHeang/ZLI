import type { BuddyMessage, BuddyProjection, RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { buddyInbox, inboxPreview, listTime } from "./buddies.js";

function buddy(buddyId: string, name: string, role: "primary" | "teammate", order: number): BuddyProjection {
  return { buddyId, name, role, order, color: "sky" } as unknown as BuddyProjection;
}

function message(buddyId: string, role: "you" | "buddy", text: string, at: string): BuddyMessage {
  return { messageId: `${buddyId}${at}`, buddyId, role, text, at } as BuddyMessage;
}

const projection = {
  buddies: [
    buddy("a", "Ada", "teammate", 1),
    buddy("b", "Bo", "teammate", 2),
    buddy("p", "Pip", "primary", 0),
    buddy("c", "Cy", "teammate", 3),
  ],
  buddyMessages: [
    message("a", "you", "Morning", "2026-12-01T08:00:00Z"),
    message("b", "you", "Can you check   the\nbuild?", "2026-12-01T09:00:00Z"),
    message("p", "buddy", "All done", "2026-11-30T09:00:00Z"),
  ],
  tasks: [],
} as unknown as RuntimeProjection;

describe("buddyInbox", () => {
  it("pins the Primary, then lists the newest chat first and silent buddies last", () => {
    expect(buddyInbox(projection).map((row) => row.buddy.name)).toEqual(["Pip", "Bo", "Ada", "Cy"]);
  });

  it("previews the last message, marking the person's own", () => {
    const rows = buddyInbox(projection);
    expect(inboxPreview(rows[1] as (typeof rows)[number])).toBe("You: Can you check the build?");
    expect(inboxPreview(rows[0] as (typeof rows)[number])).toBe("All done");
    expect(inboxPreview(rows[3] as (typeof rows)[number])).toBeUndefined();
  });
});

describe("listTime", () => {
  const now = new Date(2026, 11, 3, 15, 0);
  it("shows the clock today and Yesterday the day before", () => {
    expect(listTime(new Date(2026, 11, 3, 9, 5).toISOString(), now)).toBe("09:05");
    expect(listTime(new Date(2026, 11, 2, 23, 0).toISOString(), now)).toBe("Yesterday");
    expect(listTime(undefined, now)).toBeUndefined();
  });
});
