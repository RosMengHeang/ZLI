import { expect, it, vi } from "vitest";

import { NodeRelay } from "../apps/relay/server/NodeRelay.js";
import { certificateAlert, relaySmoke } from "../scripts/relay-smoke.js";

it("distinguishes missing certificate data from the three renewal thresholds", () => {
  expect([undefined, Number.NaN, 31, 30, 15, 14, 8, 7, 0].map(certificateAlert)).toEqual([
    "missing",
    "missing",
    undefined,
    "renewal-due",
    "renewal-due",
    "urgent",
    "urgent",
    "critical",
    "critical",
  ]);
});

it("pairs, sends a chat, disconnects, resumes and sends a second chat on loopback by default", async () => {
  const result = await relaySmoke();
  expect(result).toMatchObject({ target: "local", ok: true, totalMs: expect.any(Number) });
  expect(result.certificateDays).toBeUndefined();
  expect(result.timingsMs).toEqual({
    setup: expect.any(Number),
    connect: expect.any(Number),
    pair: expect.any(Number),
    chat: expect.any(Number),
    disconnect: expect.any(Number),
    resume: expect.any(Number),
    resumedChat: expect.any(Number),
    cleanup: expect.any(Number),
  });
}, 15_000);

it("reports a failed stage without logging raw errors or falling back to the public relay", async () => {
  const start = vi.spyOn(NodeRelay.prototype, "start").mockRejectedValueOnce(new Error("private detail"));
  try {
    const result = await relaySmoke();
    expect(result).toMatchObject({ target: "local", ok: false, failedAt: "setup" });
    expect(JSON.stringify(result)).not.toContain("private detail");
  } finally {
    start.mockRestore();
  }
});
