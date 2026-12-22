// @vitest-environment jsdom

import type { RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { resetPlanLimitsStore, usePlanLimits } from "./limits.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-03-02T10:00:00.000Z") });
});
afterEach(() => {
  resetPlanLimitsStore();
  vi.useRealTimers();
});

describe("usePlanLimits after a turn", () => {
  /** A window with limits on show and one chat ten seconds into a turn; `checkedAt` is what the runtime answers. */
  async function mount(checkedAt: () => string) {
    const dispatch = vi.fn(async (request: { commandId: string }) => ({
      commandId: request.commandId,
      accepted: true,
      result: {
        readings: [{ provider: "codex", accountId: "usual", state: "ok", windows: [], checkedAt: checkedAt() }],
      },
    }));
    let show: (projection: RuntimeProjection) => void = () => undefined;
    const projection = (status: string) =>
      ({ threads: [{ threadId: "t", provider: "codex", status }], messages: [] }) as unknown as RuntimeProjection;
    const bridge = {
      runtime: {
        getProjection: async () => projection("working"),
        onProjection: (listener: typeof show) => {
          show = listener;
          return () => undefined;
        },
        dispatch,
      },
    } as unknown as ZliBridge;
    const Probe = () => {
      usePlanLimits();
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(
        <RuntimeProvider bridge={bridge}>
          <Probe />
        </RuntimeProvider>,
      );
      await vi.advanceTimersByTimeAsync(10_000);
    });
    const endTurn = () => show(projection("idle"));
    return { dispatch, endTurn, unmount: () => act(() => root.unmount()) };
  }

  it("asks once the runtime may read that login again, long before the next poll", async () => {
    const checkedAt = new Date().toISOString();
    const { dispatch, endTurn, unmount } = await mount(() => checkedAt);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await act(async () => {
      endTurn();
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    // The last read is a minute old now, so the runtime will ask the provider again.
    await act(async () => vi.advanceTimersByTimeAsync(7_000));
    expect(dispatch).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("asks once more a minute after the read that follows a turn, however fresh that read looks", async () => {
    const start = Date.now();
    let finished = start;
    const { dispatch, endTurn, unmount } = await mount(() => new Date(finished).toISOString());
    // The runtime was already asking the provider when the turn ended, and that answer lands well after.
    await act(async () => {
      endTurn();
      finished = start + 60_000;
      await vi.advanceTimersByTimeAsync(55_000);
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(62_000));
    expect(dispatch).toHaveBeenCalledTimes(3);
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(dispatch).toHaveBeenCalledTimes(3);
    unmount();
  });
});
