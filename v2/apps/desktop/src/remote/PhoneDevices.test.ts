import type { MobileStreamEvent } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";
import type { DeviceManager } from "../mobile/DeviceManager.js";
import { PhoneDevices } from "./PhoneDevices.js";

describe("PhoneDevices", () => {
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
        approve: async () => true,
        subscribe: (receive) => {
          publish = receive;
          return () => undefined;
        },
        jpeg: () => "",
      },
      "Phone",
      "p",
      (event) => void sent.push(event.kind === "frame" ? `frame ${event.timestamp}` : event.kind),
      () => congested,
    );
    await phone.receive({ op: "list" });
    await phone.receive({ op: "watch", deviceId: "a" });
    sent.length = 0;
    const frame = (timestamp: number, key = false) =>
      publish({ type: "frame", deviceId: "a", key, timestamp, data: new Uint8Array([1]) });

    frame(1, true);
    congested = true;
    frame(2);
    frame(3);
    expect(asked).toBe(0);
    congested = false;
    frame(4);
    frame(5);
    expect(asked).toBe(1);
    frame(6, true);
    frame(7);
    expect(sent).toEqual(["frame 1", "frame 6", "frame 7"]);
    phone.close();
  });
});
