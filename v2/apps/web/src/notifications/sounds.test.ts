import { describe, expect, it } from "vitest";

import { isNotificationTone, NOTIFICATION_TONES } from "./sounds.js";

describe("notification sounds", () => {
  it("knows the same sounds the desktop app saves", () => {
    expect(NOTIFICATION_TONES.map((tone) => tone.value)).toEqual(["chime", "ping", "pop", "bell", "soft", "custom"]);
    expect(isNotificationTone("bell")).toBe(true);
    expect(isNotificationTone("siren")).toBe(false);
    expect(isNotificationTone("system")).toBe(false);
  });
});
