import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { SwitchRelay } from "./SwitchRelay.js";

const threadId = "60000000-0000-4000-8000-000000000001";

describe("SwitchRelay", () => {
  it("answers a phone with what the window said, and with an error when the window says nothing", async () => {
    const send = vi.fn((_request: { requestId: number }) => true);
    const relay = new SwitchRelay({ send, projection: () => undefined, onChange: vi.fn(), timeoutMs: 20 });
    const answered = relay.act({ action: "cancel", threadId });
    relay.answer({ requestId: send.mock.calls[0]?.[0].requestId, answer: { held: [{ text: "Go on" }] } });
    expect(await answered).toEqual({ held: [{ text: "Go on" }] });
    expect((await relay.act({ action: "now", threadId })).error).toContain("did not answer");
    send.mockReturnValue(false);
    expect((await relay.act({ action: "now", threadId })).error).toContain("did not answer");
  });

  it("reads only files a queued message carries", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zli-switch-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const queued = join(directory, "queued.png");
    const other = join(directory, "other.png");
    await writeFile(queued, "ABC");
    await writeFile(other, "DEF");
    const attachments = [queued, join(directory, "gone.png")].map((path) => ({
      name: "a.png",
      mimeType: "image/png",
      path,
    }));
    const projection = { queuedMessages: [{ queueId: "q", threadId, text: "Look", attachments }] };
    const relay = new SwitchRelay({
      send: () => true,
      projection: () => projection as unknown as RuntimeProjection,
      onChange: vi.fn(),
    });
    expect(await relay.readFile({ threadId, path: queued })).toBe("QUJD");
    expect(await relay.readFile({ threadId, path: other })).toBeUndefined();
    expect(await relay.readFile({ threadId, path: attachments[1]?.path })).toBeUndefined();
    expect(await relay.readFile({ threadId: "60000000-0000-4000-8000-000000000002", path: queued })).toBeUndefined();
  });
});
