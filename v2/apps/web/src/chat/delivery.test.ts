// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type DeliveryOutcome,
  deliver,
  deliveryProblem,
  forgetChangedDelivery,
  forgetDelivery,
  type RecipientDelivery,
  rebuildPendingCommands,
  resetDeliveriesForTests,
} from "./delivery.js";

afterEach(() => {
  localStorage.clear();
  resetDeliveriesForTests();
});

const to = (key: string): RecipientDelivery => ({
  key,
  label: `@${key}`,
  command: (id) => ({ type: "thread.queue", queueId: id, threadId: key, text: "hi" }),
});

/** A service that answers each recipient from a script, one answer per call, and records every call. */
function service(script: Record<string, DeliveryOutcome[]>) {
  const calls: { key: string; commandId: string; command: Record<string, unknown> }[] = [];
  const dispatch = vi.fn(async (commandId: string, command: Record<string, unknown>): Promise<DeliveryOutcome> => {
    const key = command.threadId as string;
    calls.push({ key, commandId, command });
    return script[key]?.shift() ?? { kind: "accepted" };
  });
  return { calls, dispatch };
}

describe("deliver", () => {
  it("retries only the recipients that did not get the message", async () => {
    const { calls, dispatch } = service({ bo: [{ kind: "rejected", message: "Bo's queue is full." }] });
    const first = await deliver("m1", [to("ada"), to("bo"), to("cy")], dispatch);
    expect(first.sent).toEqual(["@ada", "@cy"]);
    expect(deliveryProblem(first)).toBe(
      "Sent to @ada and @cy. Not sent to @bo: Bo's queue is full. Retry sends it only to @bo.",
    );

    const second = await deliver("m1", [to("ada"), to("bo"), to("cy")], dispatch);
    expect(deliveryProblem(second)).toBeUndefined();
    expect(calls.map((call) => call.key)).toEqual(["ada", "bo", "cy", "bo"]);
    // A refused send is a new attempt, under a new id.
    expect(calls[3]?.commandId).not.toBe(calls[1]?.commandId);
  });

  it("reconciles a send that got no answer by repeating the same command under the same id", async () => {
    const { calls, dispatch } = service({ bo: [{ kind: "unknown", message: "No answer." }] });
    const first = await deliver("m2", [to("ada"), to("bo")], dispatch);
    expect(first.failed).toEqual([{ label: "@bo", message: "No answer.", unknown: true }]);

    await deliver("m2", [to("ada"), to("bo")], dispatch);
    expect(calls.map((call) => call.key)).toEqual(["ada", "bo", "bo"]);
    expect(calls[2]?.commandId).toBe(calls[1]?.commandId);
    expect(calls[2]?.command).toEqual(calls[1]?.command);
    expect(calls[2]?.command.queueId).toBe(calls[2]?.commandId);
  });

  it("treats a thrown send as unknown rather than refused", async () => {
    let first = true;
    const ids: string[] = [];
    const dispatch = async (commandId: string) => {
      ids.push(commandId);
      if (first) {
        first = false;
        throw new Error("Socket closed.");
      }
      return { kind: "accepted" } as const;
    };
    const result = await deliver("m3", [to("ada")], dispatch);
    expect(deliveryProblem(result)).toBe("Socket closed.");
    await deliver("m3", [to("ada")], dispatch);
    expect(ids[1]).toBe(ids[0]);
  });

  it("remembers who has the message across a restart", async () => {
    const { dispatch } = service({ bo: [{ kind: "unknown", message: "No answer." }] });
    await deliver("m4", [to("ada"), to("bo")], dispatch);
    const before = dispatch.mock.calls.length;
    resetDeliveriesForTests();

    const again = service({});
    await deliver("m4", [to("ada"), to("bo")], again.dispatch);
    expect(again.calls.map((call) => call.key)).toEqual(["bo"]);
    expect(again.calls[0]?.commandId).toBe(dispatch.mock.calls[before - 1]?.[0]);
  });

  it("rebuilds a missing upload without replaying old bytes or resending to accepted recipients", async () => {
    const { calls, dispatch } = service({ bo: [{ kind: "unknown", message: "No answer." }] });
    const upload = (data: string) => ({
      ...to("bo"),
      command: (id: string) => ({ ...to("bo").command(id), data }),
    });
    await deliver("image", [to("ada"), upload("old")], dispatch);
    resetDeliveriesForTests();
    rebuildPendingCommands("image");
    await deliver("image", [to("ada"), upload("new")], dispatch);
    expect(calls.map((entry) => entry.key)).toEqual(["ada", "bo", "bo"]);
    expect(calls[2]?.commandId).toBe(calls[1]?.commandId);
    expect(calls[2]?.command.data).toBe("new");
  });

  it("repeats an unanswered message under its first id, and gives changed words a new one", async () => {
    const { dispatch, calls } = service({ bo: Array(4).fill({ kind: "unknown", message: "Offline." }) });
    await deliver("m", [to("bo")], dispatch);
    forgetChangedDelivery("m", () => true);
    await deliver("m", [to("bo")], dispatch);
    forgetChangedDelivery("m", () => false);
    await deliver("m", [to("bo")], dispatch);
    expect(calls[1]?.commandId).toBe(calls[0]?.commandId);
    expect(calls[2]?.commandId).not.toBe(calls[0]?.commandId);
  });

  it("starts over after the person discards the message", async () => {
    const { dispatch } = service({ bo: [{ kind: "rejected", message: "No." }] });
    await deliver("m5", [to("ada"), to("bo")], dispatch);
    forgetDelivery("m5");
    const again = service({});
    await deliver("m5", [to("ada"), to("bo")], again.dispatch);
    expect(again.calls.map((call) => call.key)).toEqual(["ada", "bo"]);
  });
});
