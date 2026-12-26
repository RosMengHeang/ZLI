import type { PhoneRun, PhoneRunAction, PhoneRunGroup } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import { RunRelay } from "./RunRelay.js";
import { WINDOW_SILENT } from "./WindowRequests.js";

const run = (number: number): PhoneRun => ({
  number,
  sessionId: `run-${number}`,
  state: "done",
  agent: "Codex",
  modelLabel: "Auto",
  deletesBranch: true,
  files: 1,
  additions: 2,
  deletions: 0,
});

const group: PhoneRunGroup = {
  groupId: "g1",
  sourceSessionId: "source",
  label: "main",
  prompt: "Fix the login form",
  createdAt: "2026-12-02T10:00:00.000Z",
  runs: [run(1), run(2)],
};

const keep: Extract<PhoneRunAction, { action: "keep" }> = { action: "keep", groupId: "g1", threadId: "t1" };

describe("RunRelay", () => {
  it("takes a phone's request to the window and hands its answer back", async () => {
    const asked: { requestId: number; action: PhoneRunAction }[] = [];
    const relay = new RunRelay({
      send: (request) => {
        asked.push(request);
        relay.answer({ requestId: request.requestId, answer: {} });
        return true;
      },
      sendFollowing: () => undefined,
      onChange: () => undefined,
    });
    await expect(relay.act(keep)).resolves.toEqual({});
    expect(asked).toEqual([{ requestId: 1, action: keep }]);
    // An answer nobody waits for any more is dropped.
    expect(() => relay.answer({ requestId: 99, answer: {} })).not.toThrow();
  });

  it("answers on its own when the window has nothing to say", async () => {
    const silent = new RunRelay({
      send: () => true,
      sendFollowing: () => undefined,
      onChange: () => undefined,
      timeoutMs: 5,
    });
    await expect(silent.act(keep)).resolves.toEqual({ error: WINDOW_SILENT });
    const gone = new RunRelay({
      send: () => false,
      sendFollowing: () => undefined,
      onChange: () => undefined,
    });
    await expect(gone.act(keep)).resolves.toEqual({ error: WINDOW_SILENT });
  });

  it("publishes what the window says and tells it whether a phone follows", () => {
    const onChange = vi.fn();
    const following: boolean[] = [];
    const relay = new RunRelay({
      send: () => true,
      sendFollowing: (next) => following.push(next),
      onChange,
    });
    expect(relay.summary()).toBeUndefined();
    expect(relay.following()).toBe(false);

    relay.follow(true);
    relay.follow(true);
    relay.follow(false);
    expect(following).toEqual([true, false]);
    expect(relay.following()).toBe(false);

    relay.publish({ groups: [group] });
    expect(onChange).toHaveBeenCalledWith([group]);
    expect(relay.summary()).toEqual([group]);
    // What does not parse changes nothing.
    expect(() => relay.publish({ groups: [{ groupId: "broken" }] })).toThrow();
    expect(relay.summary()).toEqual([group]);
  });
});
