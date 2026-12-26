import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CloudProviderError } from "../cloud/CloudProvider.js";
import { SandboxKeeper } from "./SandboxKeeper.js";

const MINUTE = 60_000;
const working = { connected: true, working: true };
const idle = { connected: true, working: false };

function setup(keepAwake = vi.fn(async (_id: string) => true)) {
  const letSleep = vi.fn(async (_id: string) => undefined);
  const warn = vi.fn();
  const keeper = new SandboxKeeper({ keepAwake, letSleep, changed: () => undefined, warn });
  return { keeper, keepAwake, letSleep, warn };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("SandboxKeeper", () => {
  it("keeps asking for time while an agent works, and lets the machine sleep a minute after it stops", async () => {
    const { keeper, keepAwake, letSleep } = setup();
    keeper.update("m1", idle);
    expect(keepAwake).not.toHaveBeenCalled();
    keeper.update("m1", working);
    await settle();
    expect(keeper.state("m1")).toEqual({ held: true });
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(keepAwake).toHaveBeenCalledTimes(3);

    keeper.update("m1", idle);
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(letSleep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(letSleep).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(keepAwake).toHaveBeenCalledTimes(3);
  });

  it("lets the machine sleep when the service answers only after the work ended", async () => {
    let answer: (asked: boolean) => void = () => undefined;
    const { keeper, letSleep } = setup(
      vi.fn(
        () =>
          new Promise<boolean>((done) => {
            answer = done;
          }),
      ),
    );
    keeper.update("m1", working);
    keeper.update("m1", idle);
    answer(true);
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(letSleep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(letSleep).toHaveBeenCalledOnce();
  });

  it("does not let the machine sleep when the next step starts within the minute", async () => {
    const { keeper, letSleep } = setup();
    keeper.update("m1", working);
    await settle();
    keeper.update("m1", idle);
    await vi.advanceTimersByTimeAsync(30_000);
    keeper.update("m1", working);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(letSleep).not.toHaveBeenCalled();
  });

  it("warns once when the service refuses, and clears the problem when it accepts again", async () => {
    let refuse = true;
    const keepAwake = vi.fn(async () => {
      if (refuse) throw new CloudProviderError("e2b", "refused", "Your plan ends runs after 1 hour.", 400);
      return true;
    });
    const { keeper, warn } = setup(keepAwake);
    keeper.update("m1", working);
    await settle();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(warn).toHaveBeenCalledOnce();
    expect(keeper.state("m1")).toEqual({ held: false, problem: "Your plan ends runs after 1 hour." });
    refuse = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(keeper.state("m1")).toEqual({ held: true });
  });

  it("does not warn about a network failure that passes", async () => {
    let failures = 2;
    const { keeper, warn } = setup(
      vi.fn(async () => {
        failures -= 1;
        if (failures >= 0) throw new Error("fetch failed");
        return true;
      }),
    );
    keeper.update("m1", working);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(warn).not.toHaveBeenCalled();
    expect(keeper.state("m1")).toEqual({ held: true });
  });

  it("asks a service that cannot be asked only once", async () => {
    const { keeper, keepAwake, warn } = setup(vi.fn(async () => false));
    keeper.update("m1", working);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(keepAwake).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
    expect(keeper.state("m1")).toBeUndefined();
  });

  it("stops asking once the machine is disconnected or forgotten", async () => {
    const { keeper, keepAwake } = setup();
    keeper.update("m1", working);
    await settle();
    keeper.update("m1", { connected: false, working: true });
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(keepAwake).toHaveBeenCalledOnce();
    keeper.update("m1", working);
    await settle();
    keeper.forget("m1");
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(keepAwake).toHaveBeenCalledTimes(2);
  });
});
