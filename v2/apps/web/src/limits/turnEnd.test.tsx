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
  it("asks once the runtime may read that login again, long before the next poll", async () => {
    const checkedAt = new Date().toISOString();
    const dispatch = vi.fn(async (request: { commandId: string }) => ({
      commandId: request.commandId,
      accepted: true,
      result: { readings: [{ provider: "codex", accountId: "usual", state: "ok", windows: [], checkedAt }] },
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
    expect(dispatch).toHaveBeenCalledTimes(1);
    await act(async () => {
      show(projection("idle"));
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    // The last read is a minute old now, so the runtime will ask the provider again.
    await act(async () => vi.advanceTimersByTimeAsync(7_000));
    expect(dispatch).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
  });
});
