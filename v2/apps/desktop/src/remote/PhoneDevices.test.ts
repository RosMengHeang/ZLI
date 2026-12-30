import type { MobileStreamEvent } from "@zli-v2/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceManager } from "../mobile/DeviceManager.js";
import { PhoneDevices } from "./PhoneDevices.js";

describe("PhoneDevices", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("asks for a key frame once a slow connection has caught up", async () => {
    let publish: (event: MobileStreamEvent) => void = () => undefined;
    let congested = false;
    let asked = 0;
    const device = { deviceId: "a", name: "Pixel", state: "online", platform: "android", kind: "emulator" };
    const manager = {
      list: async () => [device],
      cached: () => [device],
      startStream: async () => undefined,
      stopStream: async () => undefined,
      requestKeyFrame: () => void asked++,
      leases: { release: () => undefined },
    };
    const sent: string[] = [];
    const phone = new PhoneDevices(
      {
        manager: manager as unknown as DeviceManager,
        subscribe: (receive) => {
          publish = receive;
          return () => undefined;
        },
        jpeg: () => "",
      },
      "Phone",
      (event) => void sent.push(event.kind === "frame" ? `frame ${event.timestamp}` : event.kind),
      () => congested,
    );
    await phone.receive({ op: "list" });
    await phone.receive({ op: "watch", deviceId: "a" });
    sent.length = 0;
    const frame = (timestamp: number, key = false) =>
      publish({ type: "frame", deviceId: "a", key, timestamp, data: new Uint8Array([1]) });

    // A viewer that joins running video gets no use out of a picture before the codec it belongs to.
    frame(0, true);
    publish({ type: "config", deviceId: "a", codec: "avc1.42c020", width: 1, height: 1 });
    frame(1, true);
    congested = true;
    frame(2);
    frame(3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked).toBe(0);
    congested = false;
    // The screen may have stopped changing, so no later frame has to come for the phone to catch up.
    await vi.advanceTimersByTimeAsync(200);
    expect(asked).toBe(1);
    frame(4);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked).toBe(1);
    frame(6, true);
    frame(7);
    expect(sent).toEqual(["video", "frame 1", "frame 6", "frame 7"]);

    congested = true;
    frame(8);
    phone.close();
    congested = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked).toBe(1);
  });
});
