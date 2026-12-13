// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import { deliver, resetDeliveriesForTests } from "./delivery.js";
import { moveDraftAttachments, readDraftAttachments, resetDraftsForTests, writeDraftAttachments } from "./drafts.js";
import {
  discardUnsent,
  isInFlight,
  localUnsentKey,
  moveUnsent,
  putUnsent,
  readUnsent,
  resetUnsentForTests,
  type UnsentMessage,
  updateUnsent,
} from "./unsent.js";

afterEach(() => {
  resetUnsentForTests();
  resetDraftsForTests();
  resetDeliveriesForTests();
  localStorage.clear();
});

const message = (id: string, change: Partial<UnsentMessage> = {}): UnsentMessage => ({
  id,
  text: "hello",
  outgoing: "hello",
  kept: [],
  inMemory: 0,
  signature: "",
  status: "failed",
  ...change,
});

describe("unsent messages", () => {
  it("survive a restart, by message box", () => {
    putUnsent("chat-1", message("m1", { error: "No answer." }));
    resetUnsentForTests();
    expect(readUnsent("chat-1")).toEqual([message("m1", { error: "No answer." })]);
    expect(readUnsent("chat-2")).toEqual([]);
    discardUnsent("m1");
    resetUnsentForTests();
    expect(readUnsent("chat-1")).toEqual([]);
  });

  it("tell a message still on its way from one a restart cut off", () => {
    putUnsent("chat-1", message("m1", { status: "sending" }));
    expect(isInFlight("m1")).toBe(true);
    resetUnsentForTests();
    expect(readUnsent("chat-1")[0]?.status).toBe("sending");
    expect(isInFlight("m1")).toBe(false);
  });

  it("follow a message wherever its box moved while it was on its way", () => {
    putUnsent("thread-1", message("m1", { status: "sending" }));
    moveUnsent("thread-1", "session-1");
    updateUnsent("m1", { status: "failed", error: "Refused." });
    expect(readUnsent("thread-1")).toEqual([]);
    expect(readUnsent("session-1")).toEqual([message("m1", { error: "Refused." })]);
    updateUnsent("m1", { error: undefined });
    expect(readUnsent("session-1")[0]).not.toHaveProperty("error");
  });

  it("keep a box with no draft key out of storage", () => {
    putUnsent(localUnsentKey("x"), message("m1"));
    resetUnsentForTests();
    expect(readUnsent(localUnsentKey("x"))).toEqual([]);
  });

  it("forget who a message reached once the message itself is no longer kept", async () => {
    const dispatch = vi.fn(async () => ({ kind: "rejected", message: "No." }) as const);
    await deliver("m0", [{ key: "a", label: "@a", command: (id: string) => ({ id }) }], dispatch);
    expect(localStorage.getItem("zli.outbox")).toContain('"m0"');
    putUnsent("chat-1", message("m0"));
    for (let index = 1; index <= 10; index += 1) putUnsent("chat-1", message(`m${index}`));
    expect(readUnsent("chat-1").map((entry) => entry.id)).not.toContain("m0");
    expect(localStorage.getItem("zli.outbox")).not.toContain('"m0"');
  });
});

describe("draft attachments", () => {
  it("keep files by path and pasted text across a restart, up to what storage holds", () => {
    const file = { kind: "file" as const, id: "f1", name: "a.ts", path: "C:\\repo\\a.ts", size: 10 };
    const pasted = { kind: "text" as const, id: "t1", name: "pasted-text-1.txt", text: "log", lines: 1 };
    const huge = { kind: "text" as const, id: "t2", name: "big.txt", text: "x".repeat(300_000), lines: 1 };
    writeDraftAttachments("chat-1", [file, pasted, huge]);
    resetDraftsForTests();
    expect(readDraftAttachments("chat-1")).toEqual([file, pasted]);
  });
});

describe("moving draft attachments", () => {
  it("takes them to the new key and leaves none behind under the old one", () => {
    const file = { kind: "file" as const, id: "f1", name: "a.ts", path: "C:\\repo\\a.ts", size: 10 };
    writeDraftAttachments("thread-1", [file]);
    moveDraftAttachments("thread-1", "session-1");
    expect(readDraftAttachments("thread-1")).toEqual([]);
    expect(readDraftAttachments("session-1")).toEqual([file]);
  });
});
