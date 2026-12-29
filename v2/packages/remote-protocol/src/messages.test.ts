import { describe, expect, it } from "vitest";

import {
  alertWanted,
  ClientControl,
  isControlType,
  notificationPreview,
  registeredPush,
  ServerControl,
  ServerUpdate,
} from "./messages.js";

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

  it("carries which alerts the phone wants, and treats a phone that does not say as wanting all", () => {
    const alerts = { needsYou: true, finished: false, failed: true };
    const control = ClientControl.parse({ type: "gateway.push", token, platform: "ios", content: "detailed", alerts });
    if (control.type !== "gateway.push") throw new Error("unexpected control");
    expect(registeredPush(control)).toEqual({ token, platform: "ios", content: "detailed", alerts });
    expect(registeredPush({ ...control, token: null, privateToken: token })).toMatchObject({ alerts });
    expect(alertWanted("finished", alerts)).toBe(false);
    expect(alertWanted("stopped", alerts)).toBe(true);
    expect(alertWanted("finished", undefined)).toBe(true);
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
    const elsewhere = { ...alert, machine: { id: "m1", name: "Load test box" } };
    expect(notificationPreview(elsewhere)).toEqual({ title: "ZLI", body: "Open ZLI to see the update." });
    expect(notificationPreview(elsewhere, "detailed")).toMatchObject({
      data: { threadId: "id", machineId: "m1", machineName: "Load test box" },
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

describe("chats on another machine", () => {
  const chat = {
    threadId: "60000000-0000-4000-8000-000000000001",
    title: "Fix login",
    provider: "codex",
    status: "working",
    needsYou: false,
  };

  it("parses the phone's request for the list and for one machine", () => {
    expect(ClientControl.safeParse({ type: "gateway.machines.follow" }).success).toBe(true);
    expect(ClientControl.safeParse({ type: "gateway.machine.open", machineId: "m1" }).success).toBe(true);
    expect(ClientControl.safeParse({ type: "gateway.machine.open", machineId: "" }).success).toBe(false);
    expect(ClientControl.safeParse({ type: "gateway.machine.open" }).success).toBe(false);
  });

  it("drops anything a list should not carry, such as an address", () => {
    const machines = [{ id: "m1", name: "devbox", state: "connected", chats: [chat], address: "sam@10.0.0.5" }];
    const parsed = ServerUpdate.parse({ type: "gateway.machines", machines });
    expect(JSON.stringify(parsed)).not.toContain("10.0.0.5");
    expect(parsed).toMatchObject({ machines: [{ name: "devbox", chats: [chat] }] });
  });

  it("refuses a list past its limits", () => {
    const machine = { id: "m1", name: "devbox", state: "connected", chats: [] };
    const list = (machines: unknown[]) => ServerUpdate.safeParse({ type: "gateway.machines", machines }).success;
    expect(list(Array(12).fill(machine))).toBe(true);
    expect(list(Array(13).fill(machine))).toBe(false);
    expect(list([{ ...machine, chats: Array(51).fill(chat) }])).toBe(false);
    expect(list([{ ...machine, chats: [{ ...chat, text: "x".repeat(201) }] }])).toBe(false);
  });
});

describe("best-of runs on the phone", () => {
  const run = {
    number: 1,
    sessionId: "run-1",
    state: "running",
    agent: "Codex",
    modelLabel: "Auto",
    deletesBranch: true,
    files: 0,
    additions: 0,
    deletions: 0,
  };
  const group = {
    groupId: "g",
    sourceSessionId: "source",
    label: "main",
    prompt: "Fix it",
    createdAt: "2026-12-02T10:00:00.000Z",
    runs: [run, run],
  };

  it("parses what a phone sends about runs and the no-project folder, loosely on purpose", () => {
    expect(ClientControl.safeParse({ type: "gateway.runs.follow" }).success).toBe(true);
    const start = {
      type: "gateway.runs.start",
      requestId: "r1",
      threadId: "t",
      prompt: "Fix it",
      runs: [{ provider: "codex" }, { provider: "codex" }],
    };
    expect(ClientControl.parse(start)).toEqual(start);
    // The message is loose: any provider string passes, and the gateway answers what is wrong instead of closing.
    expect(ClientControl.parse({ ...start, runs: [{ provider: "made-up" }] })).toMatchObject({
      runs: [{ provider: "made-up" }],
    });
    expect(ClientControl.safeParse({ type: "gateway.runs.start", requestId: "r1" }).success).toBe(false);
    expect(
      ClientControl.parse({ type: "gateway.runs.keep", requestId: "r2", groupId: "g", threadId: "t" }),
    ).toMatchObject({ type: "gateway.runs.keep", groupId: "g" });
    expect(ClientControl.parse({ type: "gateway.scratch.ensure", requestId: "r3" })).toMatchObject({
      type: "gateway.scratch.ensure",
    });
  });

  it("parses what the desktop sends back about runs and the no-project folder", () => {
    expect(ServerUpdate.parse({ type: "gateway.runs", groups: [group] })).toEqual({
      type: "gateway.runs",
      groups: [group],
    });
    expect(ServerUpdate.safeParse({ type: "gateway.runs", groups: [{ ...group, runs: [run] }] }).success).toBe(false);
    expect(
      ServerUpdate.safeParse({ type: "gateway.runs", groups: [{ ...group, prompt: "x".repeat(601) }] }).success,
    ).toBe(false);
    expect(ServerUpdate.parse({ type: "gateway.runs.answer", requestId: "r1", answer: {} })).toMatchObject({
      answer: {},
    });
    expect(
      ServerUpdate.parse({ type: "gateway.runs.answer", requestId: "r1", answer: { error: "Not yet." } }),
    ).toMatchObject({ answer: { error: "Not yet." } });
    expect(
      ServerUpdate.safeParse({ type: "gateway.runs.answer", requestId: "r1", answer: { error: "" } }).success,
    ).toBe(false);
    expect(
      ServerUpdate.parse({
        type: "gateway.scratch",
        requestId: "r3",
        answer: { projectId: "0d3c1f8a-6b1e-4a35-9c2f-4f6e2c1a9b10" },
      }),
    ).toMatchObject({ type: "gateway.scratch", answer: { projectId: "0d3c1f8a-6b1e-4a35-9c2f-4f6e2c1a9b10" } });
    expect(ServerUpdate.safeParse({ type: "gateway.scratch", requestId: "r3", answer: {} }).success).toBe(false);

    const ready = {
      type: "gateway.ready",
      desktopName: "Studio",
      environmentId: "6f9619ff-8b86-4d01-b42d-00cf4fc964ff",
      hosts: ["192.168.1.20"],
      port: 47321,
    };
    expect(ServerControl.parse({ ...ready, runs: true, scratch: true })).toMatchObject({ runs: true, scratch: true });
    expect(ServerControl.parse(ready)).not.toHaveProperty("runs");
    expect(ServerControl.parse(ready)).not.toHaveProperty("scratch");
  });
});
