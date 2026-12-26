import type { RuntimeProjection, ThreadProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { chatName } from "./chatName.js";
import { ids, sampleProjection } from "./fixtures.js";

const sample = sampleProjection();
const working = sample.threads.find((thread) => thread.threadId === ids.working) as ThreadProjection;
const said = (text: string, role = "user") =>
  ({ ...sample, messages: [{ messageId: "m", threadId: ids.working, role, text }] }) as unknown as RuntimeProjection;

describe("chatName", () => {
  it("uses the person's name, then ZLI's title, then the first message, and never the agent", () => {
    expect(chatName(sample, { ...working, name: "Bob", chatTitle: "Login fix" })).toBe("Bob");
    expect(chatName(sample, { ...working, chatTitle: "Login fix" })).toBe("Login fix");
    expect(chatName(sample, working)).toBe("Fix the login form");
    expect(chatName({ ...sample, messages: [] }, working)).toBe("New chat");
  });

  it("keeps the title when another agent takes the chat over", () => {
    const old = { ...working, chatTitle: "Login fix" };
    const next = { ...working, threadId: "next", provider: "droid", continues: ids.working } as ThreadProjection;
    expect(chatName({ ...sample, threads: [old, next] }, next)).toBe("Login fix");
    expect(chatName({ ...sample, threads: [working, next] }, next)).toBe("Fix the login form");
  });

  it("skips the line on who sent a task, and cuts long ones", () => {
    expect(chatName(said("Task from Claude Code:\n\nReview the tests", "agent"), working)).toBe("Review the tests");
    expect(chatName(said("word ".repeat(40)), working)).toHaveLength(72);
  });
});
