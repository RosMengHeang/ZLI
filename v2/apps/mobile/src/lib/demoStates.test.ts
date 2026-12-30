import { describe, expect, it } from "vitest";

import { statesDesktop } from "./demoStates.js";
import { byNeed } from "./homeList.js";

describe("the demo with every state", () => {
  const items = byNeed(statesDesktop.projection(), true, [], statesDesktop.machines());

  it("fills every group of Chats, with Done last", () => {
    const heads = items.flatMap((item) => (item.kind === "group" || item.kind === "machine" ? [item.title] : []));
    expect(heads).toEqual([
      "Needs you",
      "Working",
      "Resumes later",
      "Laptop upstairs",
      "Load test box",
      "Build server",
      "Done",
    ]);
  });

  it("opens the chat that a machine's row names", () => {
    for (const machine of statesDesktop.machines()) {
      const { threads } = statesDesktop.machine(machine.id);
      expect(threads.map((thread) => [thread.threadId, thread.chatTitle, thread.status])).toEqual(
        machine.chats.map((chat) => [chat.threadId, chat.title, chat.status]),
      );
    }
  });
});
