import { describe, expect, it } from "vitest";

import { openSshTransport } from "./SshTransport.js";
import { fakeChild } from "./testing/fakeSsh.js";

const PREFACE = `${JSON.stringify({ zliRemote: 1, state: "running", environmentId: "env" })}\n`;

describe("ssh transport", () => {
  it("reads messages cut anywhere, even inside a character, and several in one chunk", async () => {
    const child = fakeChild();
    const opened = openSshTransport({ spawn: () => child, onEnd: () => undefined });
    child.output.write(PREFACE);
    const { transport } = await opened;
    const received: unknown[] = [];
    transport.onMessage((message) => received.push(message));
    const messages = [{ text: "ភាសាខ្មែរ é 🎉" }, { text: "two" }, { text: "three" }];
    const [first, ...rest] = messages.map((message) => Buffer.from(`${JSON.stringify(message)}\n`));
    for (const byte of first ?? []) child.output.write(Buffer.from([byte]));
    child.output.write(Buffer.concat(rest));
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual(messages);
    expect(child.killed).toBe(false);

    // Over 32 MiB in bytes though not in characters, and ended by the same chunk that takes it over.
    const long = `${JSON.stringify("ក".repeat(12 * 1024 * 1024))}\n`;
    child.output.write(Buffer.from(`${long}${JSON.stringify("after")}\n`));
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual(messages);
    expect(child.killed).toBe(true);
  });
});
