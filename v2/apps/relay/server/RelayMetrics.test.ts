import { once } from "node:events";
import { roomIdFromSecret, toBase64Url } from "@zli-v2/remote-protocol";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { DEFAULT_LIMITS, RelayRoom } from "../src/RelayRoom.js";
import { NodeRelay } from "./NodeRelay.js";
import { RelayMetrics } from "./RelayMetrics.js";

const idle = { timeMs: 0, cpuUs: 0, rssBytes: 0, memoryLimitBytes: 1000 };

it("reports only aggregate fields, warns at thresholds and rolls the CPU baseline forward", () => {
  const metrics = new RelayMetrics(idle);
  for (let i = 0; i < 8; i++) metrics.firstReply(i % 2 ? 4000 : 2000);
  metrics.unanswered();
  metrics.refusedPhones++;
  metrics.refusedUpgrades++;
  metrics.desktopReplaced();
  const busy = { ...idle, timeMs: 60_000, cpuUs: 48_000_000, rssBytes: 800 };
  expect(metrics.take(8, 10, busy)).toEqual({
    event: "relay_metrics",
    windowMs: 60_000,
    activeConnections: 8,
    maxConnections: 10,
    refusedUpgrades: 1,
    sessionSuccesses: 8,
    sessionFailures: 2,
    refusedPhones: 1,
    desktopReconnects: 1,
    meanFirstReplyMs: 3000,
    cpuPercent: 80,
    rssBytes: 800,
    memoryLimitBytes: 1000,
    warnings: ["connections", "memory", "cpu", "failures", "slow_reply"],
  });
  expect(metrics.take(1, 10, { ...idle, timeMs: 120_000, cpuUs: busy.cpuUs })).toMatchObject({
    windowMs: 60_000,
    refusedUpgrades: 0,
    sessionSuccesses: 0,
    sessionFailures: 0,
    refusedPhones: 0,
    desktopReconnects: 0,
    meanFirstReplyMs: null,
    cpuPercent: 0,
    warnings: [],
  });
});

it("counts a first reply, a timeout and an early close once each across windows", () => {
  let now = 0;
  const clock = { now: () => now, setTimer: () => {}, clearTimer: () => {} };
  const metrics = new RelayMetrics(idle);
  const key = new Uint8Array(32).fill(1);
  const room = new RelayRoom(roomIdFromSecret(key), DEFAULT_LIMITS, clock, undefined, undefined, metrics);
  const socket = () => ({ send: () => {}, close: () => {} });
  const control = socket();
  room.claimHost(socket(), toBase64Url(key));
  room.claimHost(control, toBase64Url(key));
  room.claimHost(control, toBase64Url(key));
  const phone = socket();
  const host = socket();
  room.phoneConnected(phone, "client", "answered");
  room.phoneConnected(socket(), "client", "timeout");
  room.sessionHostConnected("answered", host);
  expect(metrics.take(4, 10, idle)).toMatchObject({ desktopReconnects: 1, sessionSuccesses: 0, sessionFailures: 0 });
  now = 123;
  room.onFrame("host", "answered", "private", host);
  now = 200;
  room.onFrame("host", "answered", "private", host);
  room.onClose("phone", "answered", phone);
  room.onClose("host", "answered", host);
  room.phoneConnected(phone, "client", "early");
  room.onClose("phone", "early", phone, 4001, "private");
  now = DEFAULT_LIMITS.dialTimeoutMs;
  room.sweep();
  const report = metrics.take(1, 10, idle);
  expect(report).toMatchObject({ meanFirstReplyMs: 123, sessionSuccesses: 1, sessionFailures: 2, warnings: [] });
  expect(JSON.stringify(report)).not.toMatch(/private|client|answered|early|timeout/);
});

it("keeps connection counts and refused phone attempts out of public HTTP responses", async () => {
  const relay = new NodeRelay({ host: "127.0.0.1", port: 0 });
  const address = `127.0.0.1:${await relay.start()}`;
  try {
    const room = roomIdFromSecret(new Uint8Array(32).fill(1));
    const control = new WebSocket(`ws://${address}/v1/host/${room}`);
    await once(control, "open");
    expect(relay.takeMetrics().activeConnections).toBe(1);
    const phone = new WebSocket(`ws://${address}/v1/phone/${room}`);
    await once(phone, "close");
    const report = relay.takeMetrics();
    expect(report).toMatchObject({ refusedPhones: 1, sessionFailures: 1, sessionSuccesses: 0 });
    expect(JSON.stringify(report)).not.toContain(room);
    expect(JSON.stringify(report)).not.toContain("127.0.0.1");
    expect(await (await fetch(`http://${address}/health`)).text()).toBe("ok");
    expect((await fetch(`http://${address}/metrics`)).status).toBe(404);
  } finally {
    await relay.stop();
  }
});
