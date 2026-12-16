import { describe, expect, it } from "vitest";

import { ClientControl, isControlType, notificationPreview, registeredPush, ServerControl } from "./messages.js";

const token = "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]";

describe("ClientControl", () => {
  it("validates private tokens and resolves old, private, detailed and disabled registrations", () => {
    const base = { type: "gateway.push", token, platform: "ios" };
    const registration = (fields: object) => {
      const control = ClientControl.parse({ ...base, ...fields });
      if (control.type !== "gateway.push") throw new Error("unexpected control");
      return registeredPush(control);
    };
    expect(registration({})).toEqual({ token, platform: "ios" });
    expect(registration({ token: null, privateToken: token, content: "private" })).toEqual({
      token,
      platform: "ios",
      content: "private",
    });
    expect(registration({ content: "detailed" })).toEqual({ token, platform: "ios", content: "detailed" });
    expect(registration({ content: "off" })).toBeUndefined();
    expect(registration({ token: null })).toBeUndefined();
    expect(() => registration({ privateToken: "bad" })).toThrow();
    expect(() => registration({ content: true })).toThrow();
  });

  it("omits sensitive fields from alerts and one-off notices unless detailed", () => {
    const notice = { title: "Laptop", body: "Run a command" };
    const alert = { ...notice, state: "Approval", threadId: "id" };
    for (const input of [notice, alert]) {
      expect(notificationPreview(input)).toEqual({ title: "ZLI", body: "Open ZLI to see the update." });
      expect(notificationPreview(input, "off")).toBeUndefined();
    }
    expect(notificationPreview(notice, "detailed")).toEqual(notice);
    expect(notificationPreview(alert, "detailed")).toEqual({
      ...notice,
      subtitle: "Approval",
      data: { threadId: "id" },
    });
  });

  it("accepts a push token or a null one, with the platform", () => {
    expect(ClientControl.parse({ type: "gateway.push", token, platform: "ios" })).toEqual({
      type: "gateway.push",
      token,
      platform: "ios",
    });
    expect(
      ClientControl.parse({ type: "gateway.push", token: "ExpoPushToken[abc-123_x]", platform: "android" }),
    ).toBeTruthy();
    expect(ClientControl.parse({ type: "gateway.push", token: null, platform: "android" })).toMatchObject({
      token: null,
    });
  });

  it("refuses anything that is not an Expo push token", () => {
    for (const bad of [
      "",
      "https://example.com/hook",
      "ExponentPushToken[]",
      `ExponentPushToken[${"a".repeat(200)}]`,
    ]) {
      expect(ClientControl.safeParse({ type: "gateway.push", token: bad, platform: "ios" }).success).toBe(false);
    }
    expect(ClientControl.safeParse({ type: "gateway.push", token, platform: "web" }).success).toBe(false);
    expect(ClientControl.safeParse({ type: "gateway.push", platform: "ios" }).success).toBe(false);
  });

  it("accepts away with a boolean only", () => {
    expect(ClientControl.parse({ type: "gateway.away", away: true })).toEqual({ type: "gateway.away", away: true });
    expect(ClientControl.safeParse({ type: "gateway.away", away: "yes" }).success).toBe(false);
    expect(isControlType("gateway.away")).toBe(true);
  });

  it("accepts a keepalive with nothing in it", () => {
    expect(ClientControl.parse({ type: "gateway.keepalive" })).toEqual({ type: "gateway.keepalive" });
    expect(isControlType("gateway.keepalive")).toBe(true);
  });
});

describe("ServerControl", () => {
  it("parses the gateway's wait for approval, and nothing else as its reason", () => {
    expect(ServerControl.parse({ type: "gateway.waiting", reason: "approval" })).toEqual({
      type: "gateway.waiting",
      reason: "approval",
    });
    expect(ServerControl.safeParse({ type: "gateway.waiting", reason: "other" }).success).toBe(false);
    expect(ServerControl.safeParse({ type: "gateway.waiting" }).success).toBe(false);
  });

  it("parses the gateway's refusal, refused or expired", () => {
    for (const reason of ["refused", "expired"] as const) {
      expect(ServerControl.parse({ type: "gateway.denied", reason })).toEqual({ type: "gateway.denied", reason });
    }
    expect(ServerControl.safeParse({ type: "gateway.denied", reason: "other" }).success).toBe(false);
  });

  it("parses gateway.ready with a relay route, with null for a relay turned off, and without one", () => {
    const ready = {
      type: "gateway.ready",
      desktopName: "Studio",
      environmentId: "6f9619ff-8b86-4d01-b42d-00cf4fc964ff",
      hosts: ["192.168.1.20"],
      port: 47321,
    };
    const relay = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    expect(ServerControl.parse({ ...ready, relay })).toMatchObject({ relay });
    expect(ServerControl.parse({ ...ready, relay: null })).toMatchObject({ relay: null });
    expect(ServerControl.parse(ready)).not.toHaveProperty("relay");
    expect(ServerControl.parse({ ...ready, keepalive: true })).toMatchObject({ keepalive: true });
    expect(ServerControl.parse(ready)).not.toHaveProperty("keepalive");
    expect(
      ServerControl.safeParse({ ...ready, relay: { url: "ws://relay.example.com", room: relay.room } }).success,
    ).toBe(false);
  });
});
