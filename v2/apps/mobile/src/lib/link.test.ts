import { EnvironmentId, type MobileProposal, type PhoneRunGroup, ProjectId, type RpcResponse } from "@zli-v2/contracts";
import {
  failureMessage,
  generateKeyPair,
  PhoneMachine,
  RemoteCloseCode,
  type RemoteCloseInfo,
  RemoteConnectError,
  type RemoteSession,
  type RemoteTransport,
  type ServerUpdate,
  toBase64Url,
  type WebSocketLike,
  webCryptoRandomBytes,
} from "@zli-v2/remote-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import { explainRefusal, type LinkOptions, RemoteLink } from "./link.js";
import type { StoredPairing } from "./pairingRecord.js";
import type { PushRegistration } from "./push.js";

const environmentId = EnvironmentId.parse("6f9619ff-8b86-4d01-b42d-00cf4fc964ff");
const key = `${"A".repeat(42)}A`;
const pairing: StoredPairing = {
  v: 1,
  desktopName: "Studio",
  hosts: ["192.168.1.20", "10.0.0.5"],
  port: 47321,
  desktopKey: key,
  deviceId: `${"B".repeat(21)}A`,
  credential: key,
  phoneSecret: key,
  deviceName: "Pixel",
  pairedAt: "2026-01-01T00:00:00.000Z",
};
const environment = { environmentId, label: "Studio", protocolVersion: 1, capabilities: {} };
const projection = {
  environment,
  projects: [],
  worktrees: [],
  threads: [],
  terminals: [],
  browserTabs: [],
  attention: [],
  lastSequence: 0,
};

type FakeDesktop = {
  transport: RemoteTransport;
  sent: unknown[];
  emit(message: unknown): void;
  close(info: RemoteCloseInfo): void;
  update(update: ServerUpdate): void;
};

function fakeSession(ready: Partial<RemoteSession["ready"]> = {}): { session: RemoteSession; desktop: FakeDesktop } {
  const messageListeners = new Set<(message: unknown) => void>();
  const closeListeners = new Set<(info: RemoteCloseInfo) => void>();
  const updateListeners = new Set<(update: ServerUpdate) => void>();
  const sent: unknown[] = [];
  let closed = false;
  const emit = (message: unknown) =>
    queueMicrotask(() => {
      for (const listener of messageListeners) listener(message);
    });
  const close = (info: RemoteCloseInfo) => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener(info);
  };
  const transport: RemoteTransport = {
    send(message) {
      sent.push(message);
      const type = (message as { type: string }).type;
      if (type === "hello") emit({ type: "hello", protocolVersion: 1, environment });
      if (type === "subscribe") emit({ type: "projection", projection });
    },
    close: () => close({ failure: "network", code: 1000 }),
    onMessage(listener) {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    },
    onUpdate(listener) {
      updateListeners.add(listener);
      return () => updateListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
  };
  return {
    session: {
      transport,
      ready: {
        type: "gateway.ready",
        desktopName: "Studio",
        environmentId,
        hosts: ["192.168.1.20"],
        port: 47321,
        ...ready,
      },
    },
    desktop: {
      transport,
      sent,
      emit,
      close,
      update: (update) => {
        for (const listener of updateListeners) listener(update);
      },
    },
  };
}

function makeLink(
  openSession: (url: string) => Promise<RemoteSession>,
  onPairingChange = vi.fn(),
  extra: Partial<LinkOptions> = {},
) {
  return new RemoteLink({
    pairing,
    random: webCryptoRandomBytes,
    createSocket: () => {
      throw new Error("not used");
    },
    newId: () => crypto.randomUUID(),
    onPairingChange,
    openSession: (options) => openSession(options.url),
    ...extra,
  });
}

const controls = (sent: unknown[]) =>
  sent.filter((message) => (message as { type: string }).type.startsWith("gateway."));

async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(check()).toBe(true);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("RemoteLink", () => {
  it("gives a desktop that takes them the push token after each connection, and the away state", async () => {
    const { session, desktop } = fakeSession({ push: true });
    const token = "ExponentPushToken[abc]";
    const pushRegistration = vi.fn(async (): Promise<PushRegistration> => ({ token, platform: "ios" }));
    const link = makeLink(async () => session, vi.fn(), { pushRegistration });
    link.setAway(true);
    link.start();
    await until(() => controls(desktop.sent).length === 2);
    expect(controls(desktop.sent)).toEqual([
      { type: "gateway.away", away: true },
      { type: "gateway.push", token, platform: "ios" },
    ]);
    link.setAway(false);
    link.setAway(false);
    pushRegistration.mockResolvedValueOnce({ token: null, platform: "ios" });
    link.refreshPush();
    await until(() => controls(desktop.sent).length === 4);
    expect(controls(desktop.sent).slice(2)).toEqual([
      { type: "gateway.away", away: false },
      { type: "gateway.push", token: null, platform: "ios" },
    ]);
    link.pause();
    await link.settled();
  });

  it("sends no control messages to an older desktop, or when push is unavailable", async () => {
    const older = fakeSession();
    const pushRegistration = vi.fn(async () => ({ token: "ExponentPushToken[abc]", platform: "ios" as const }));
    const link = makeLink(async () => older.session, vi.fn(), { pushRegistration });
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    link.setAway(true);
    link.refreshPush();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(pushRegistration).not.toHaveBeenCalled();
    expect(controls(older.desktop.sent)).toEqual([]);
    link.pause();
    await link.settled();

    const current = fakeSession({ push: true });
    const failing = makeLink(async () => current.session, vi.fn(), {
      pushRegistration: async () => {
        throw new Error("no aps-environment entitlement");
      },
    });
    failing.start();
    await until(() => failing.getSnapshot().state.kind === "online");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(controls(current.desktop.sent)).toEqual([]);
    expect(failing.getSnapshot().state.kind).toBe("online");
    failing.pause();
    await failing.settled();
  });

  it("connects through the first address that answers and loads the projection", async () => {
    const { session } = fakeSession();
    const urls: string[] = [];
    const onPairingChange = vi.fn();
    const link = makeLink(async (url) => {
      urls.push(url);
      if (url.includes("192.168.1.20")) throw new RemoteConnectError("network", failureMessage("network"));
      return session;
    }, onPairingChange);
    link.start();
    await until(() => link.getSnapshot().projection !== undefined);
    expect(urls).toEqual(["ws://192.168.1.20:47321/remote", "ws://10.0.0.5:47321/remote"]);
    expect(link.getSnapshot().state).toEqual({ kind: "online", host: "10.0.0.5" });
    expect(onPairingChange).toHaveBeenCalledWith(expect.objectContaining({ lastHost: "10.0.0.5" }));
    link.pause();
    await link.settled();
    expect(link.getSnapshot().state.kind).toBe("paused");
  });

  it("falls back to the relay when the LAN is stale, and records the route", async () => {
    const { session } = fakeSession();
    const relay = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    const urls: string[] = [];
    const onPairingChange = vi.fn();
    const link = makeLink(
      async (url) => {
        urls.push(url);
        if (!url.startsWith("wss://")) throw new RemoteConnectError("network", failureMessage("network"));
        return session;
      },
      onPairingChange,
      { pairing: { ...pairing, relay, lastHost: "10.0.0.5" } },
    );
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    expect(urls.at(-1)).toBe(`wss://relay.example.com/v1/phone/${relay.room}`);
    expect(link.getSnapshot().route).toBe("relay");
    expect(link.getSnapshot().state).toEqual({ kind: "online" });
    expect(onPairingChange).toHaveBeenCalledWith(expect.objectContaining({ relay, lastRoute: "relay" }));
    // The address that failed is no longer tried first; the desktop's own list leads.
    expect(link.getSnapshot().pairing.lastHost).toBeUndefined();
    expect(link.getSnapshot().pairing.hosts[0]).toBe("192.168.1.20");
    link.pause();
    await link.settled();
  });

  it("reaches the working LAN host within about 3 s when the first one is a dead address", async () => {
    const relay = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const { session } = fakeSession();
    const link = new RemoteLink({
      pairing: { ...pairing, relay, lastHost: "10.0.0.5" },
      random: webCryptoRandomBytes,
      createSocket: () => {
        throw new Error("not used");
      },
      newId: () => crypto.randomUUID(),
      // Stands in for the client: a dead address never opens, so the attempt ends at the open deadline.
      openSession: async (options) => {
        if (options.url.includes("10.0.0.5")) {
          await delay(options.openTimeoutMs ?? options.timeoutMs ?? 10_000);
          throw new RemoteConnectError("network", failureMessage("network"));
        }
        // The relay is a round trip through the internet, so it is slower than a LAN host.
        if (options.url.startsWith("wss://")) await delay(2_500);
        return session;
      },
    });
    const started = Date.now();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online", 4_000);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(link.getSnapshot().route).toBe("lan");
    expect(link.getSnapshot().state).toEqual({ kind: "online", host: "192.168.1.20" });
    link.pause();
    await link.settled();
  });

  it("moves from the relay to the LAN when a background probe finds the desktop", async () => {
    const relay = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    const relayed = fakeSession();
    const local = fakeSession();
    let lanUp = false;
    const urls: string[] = [];
    const link = makeLink(
      async (url) => {
        urls.push(url);
        if (url.startsWith("wss://")) return relayed.session;
        if (!lanUp) throw new RemoteConnectError("network", failureMessage("network"));
        return local.session;
      },
      vi.fn(),
      { pairing: { ...pairing, relay }, lanProbeMs: 30 },
    );
    const relayClosed = new Promise<void>((resolve) => relayed.session.transport.onClose(() => resolve()));
    link.start();
    await until(() => link.getSnapshot().route === "relay");
    const generation = link.getSnapshot().generation;
    lanUp = true;
    await until(() => link.getSnapshot().route === "lan", 2_000);
    expect(link.getSnapshot().state).toEqual({ kind: "online", host: "192.168.1.20" });
    expect(link.getSnapshot().generation).toBe(generation + 1);
    expect(link.getSnapshot().pairing).toMatchObject({ lastRoute: "lan", lastHost: "192.168.1.20" });
    await relayClosed;
    // The switch is not a drop: the link stays on the LAN session and does not race again.
    const attempts = urls.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(link.getSnapshot().route).toBe("lan");
    expect(urls.length).toBe(attempts);
    link.pause();
    await link.settled();
  });

  it("keeps the relay session when the background probe finds nothing", async () => {
    const relay = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    const relayed = fakeSession();
    let probes = 0;
    const link = makeLink(
      async (url) => {
        if (url.startsWith("wss://")) return relayed.session;
        probes += 1;
        throw new RemoteConnectError("network", failureMessage("network"));
      },
      vi.fn(),
      { pairing: { ...pairing, relay }, lanProbeMs: 20 },
    );
    link.start();
    await until(() => link.getSnapshot().route === "relay");
    const first = probes;
    await until(() => probes >= first + 4, 2_000);
    expect(link.getSnapshot()).toMatchObject({ route: "relay", state: { kind: "online" } });
    link.pause();
    await link.settled();
    const stopped = probes;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(probes).toBe(stopped);
  });

  describe("keepalives over the relay", () => {
    const relay = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    const keepalives = (sent: unknown[]) =>
      sent.filter((message) => (message as { type: string }).type === "gateway.keepalive").length;
    const offLan = async (url: string, relayed: RemoteSession) => {
      if (url.startsWith("wss://")) return relayed;
      throw new RemoteConnectError("network", failureMessage("network"));
    };

    it("sends one every keepaliveMs while online over the relay, and stops when the connection ends", async () => {
      const { session, desktop } = fakeSession({ push: true, keepalive: true });
      const link = makeLink((url) => offLan(url, session), vi.fn(), {
        pairing: { ...pairing, relay },
        keepaliveMs: 20,
        lanProbeMs: 60_000,
      });
      link.start();
      await until(() => keepalives(desktop.sent) >= 3);
      link.pause();
      await link.settled();
      const sent = keepalives(desktop.sent);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(keepalives(desktop.sent)).toBe(sent);
    });

    it("sends none to a desktop that did not say it takes them, since older desktops close on unknown controls", async () => {
      const { session, desktop } = fakeSession({ push: true });
      const link = makeLink((url) => offLan(url, session), vi.fn(), {
        pairing: { ...pairing, relay },
        keepaliveMs: 10,
        lanProbeMs: 60_000,
      });
      link.start();
      await until(() => link.getSnapshot().route === "relay");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(keepalives(desktop.sent)).toBe(0);
      link.pause();
      await link.settled();
    });

    it("sends none on the LAN, where nothing cuts a quiet connection", async () => {
      const { session, desktop } = fakeSession({ push: true, keepalive: true });
      const link = makeLink(async () => session, vi.fn(), { keepaliveMs: 10 });
      link.start();
      await until(() => link.getSnapshot().route === "lan");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(keepalives(desktop.sent)).toBe(0);
      link.pause();
      await link.settled();
    });
  });

  it("says the PC is unreachable, not 'same network', when the relay failed too", async () => {
    const relay = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    const link = makeLink(
      async () => {
        throw new RemoteConnectError("network", failureMessage("network"));
      },
      vi.fn(),
      { pairing: { ...pairing, relay } },
    );
    link.start();
    await until(() => link.getSnapshot().state.kind === "offline");
    expect(link.getSnapshot().state).toMatchObject({
      message: "Your PC is not reachable. Check that it is on and connected to the internet.",
    });
    link.pause();
    await link.settled();
  });

  it("says the PC is unreachable when the relay closes with desktop offline", async () => {
    const relay = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    // The real client, over a socket that opens and is then closed the way the relay closes it.
    const createSocket = () => {
      const socket = {
        binaryType: "arraybuffer",
        readyState: 0,
        send() {},
        close() {},
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      } as unknown as WebSocketLike;
      setTimeout(() => {
        socket.onopen?.({});
        socket.onclose?.({ code: RemoteCloseCode.desktopOffline });
      }, 0);
      return socket;
    };
    // Real keys, since the real client runs the handshake math before it sends the hello.
    const desktop = generateKeyPair(webCryptoRandomBytes);
    const phone = generateKeyPair(webCryptoRandomBytes);
    const link = new RemoteLink({
      pairing: {
        ...pairing,
        relay,
        lastRoute: "relay",
        desktopKey: toBase64Url(desktop.publicKey),
        phoneSecret: toBase64Url(phone.secretKey),
      },
      random: webCryptoRandomBytes,
      createSocket,
      newId: () => crypto.randomUUID(),
      onPairingChange: vi.fn(),
    });
    link.start();
    await until(() => link.getSnapshot().state.kind === "offline");
    expect(link.getSnapshot().state).toMatchObject({
      message: "Your PC is not reachable. Check that it is on and connected to the internet.",
    });
    link.pause();
    await link.settled();
  });

  it("keeps the pairing and retries when only the relay says this phone is not paired", async () => {
    const relay = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    const onPairingChange = vi.fn();
    const link = makeLink(
      async (url) => {
        if (url.startsWith("wss://")) throw new RemoteConnectError("not-paired", failureMessage("not-paired"));
        throw new RemoteConnectError("network", failureMessage("network"));
      },
      onPairingChange,
      { pairing: { ...pairing, relay } },
    );
    link.start();
    await until(() => link.getSnapshot().state.kind === "offline");
    expect(link.getSnapshot().state).toMatchObject({ failure: "not-paired", message: failureMessage("not-paired") });
    expect(link.getSnapshot().pairing).toEqual({ ...pairing, relay });
    expect(onPairingChange).not.toHaveBeenCalled();
    link.pause();
    await link.settled();
  });

  it("uses the unreachable message for a relay pairing that timed out", async () => {
    const relay = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    const link = makeLink(
      async () => {
        throw new RemoteConnectError("timeout", failureMessage("timeout"));
      },
      vi.fn(),
      { pairing: { ...pairing, relay } },
    );
    link.start();
    await until(() => link.getSnapshot().state.kind === "offline");
    expect(link.getSnapshot().state).toMatchObject({
      message: "Your PC is not reachable. Check that it is on and connected to the internet.",
    });
    link.pause();
    await link.settled();
  });

  it("sends commands with a fresh command id", async () => {
    const { session, desktop } = fakeSession();
    const link = makeLink(async () => session);
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    void link.command({ type: "thread.stop", threadId: "1b4e28ba-2fa1-4d2b-883f-0016d3cca427" }).catch(() => {});
    expect(desktop.sent.at(-1)).toMatchObject({
      type: "command",
      request: { protocolVersion: 1, command: { type: "thread.stop" } },
    });
    link.pause();
    await link.settled();
  });

  it("follows the desktop's waiting agent switches and asks it for changes", async () => {
    const { session, desktop } = fakeSession({ switches: true });
    const link = makeLink(async () => session);
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    expect(controls(desktop.sent)).toEqual([{ type: "gateway.switches.follow" }]);
    desktop.update({ type: "gateway.switches", switches: [] });
    expect(link.getSnapshot().switches).toEqual([]);

    const answered = link.switchAgent({ action: "cancel", threadId: "t" });
    const request = desktop.sent.at(-1) as { type: string; requestId: string };
    expect(request).toMatchObject({ type: "gateway.switch", request: { action: "cancel", threadId: "t" } });
    desktop.update({ type: "gateway.switch.answer", requestId: request.requestId, answer: { held: [{ text: "Hi" }] } });
    expect(await answered).toEqual({ held: [{ text: "Hi" }] });

    const lost = link.switchAgent({ action: "now", threadId: "t" });
    desktop.close({ failure: "network", code: 1006 });
    expect((await lost).error).toContain("lost");
    expect((await link.switchAgent({ action: "now", threadId: "t" })).error).toContain("Not connected");
    link.pause();
    await link.settled();
  });

  it("sends an older desktop none of it, since it would close the connection", async () => {
    const { session, desktop } = fakeSession();
    const link = makeLink(async () => session);
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    expect(link.getSnapshot().switches).toBeUndefined();
    expect((await link.switchAgent({ action: "now", threadId: "t" })).error).toContain("Not connected");
    expect(controls(desktop.sent)).toEqual([]);
    link.pause();
    await link.settled();
  });

  it("stops trying once the desktop no longer knows this phone", async () => {
    const link = makeLink(async () => {
      throw new RemoteConnectError("not-paired", failureMessage("not-paired"));
    });
    link.start();
    await until(() => link.getSnapshot().state.kind === "blocked");
    expect(link.getSnapshot().state).toEqual({ kind: "blocked", message: failureMessage("not-paired") });
    await link.settled();
  });

  it("reconnects after a dropped connection and blocks when the phone is revoked", async () => {
    const first = fakeSession();
    const second = fakeSession();
    const sessions = [first.session, second.session];
    const link = makeLink(async () => {
      const next = sessions.shift();
      if (!next) throw new RemoteConnectError("network", failureMessage("network"));
      return next;
    });
    link.start();
    await until(() => link.getSnapshot().generation === 1);
    first.desktop.close({ failure: "network", code: 1006 });
    await until(() => link.getSnapshot().state.kind === "offline");
    link.retryNow();
    await until(() => link.getSnapshot().generation === 2);
    second.desktop.close({ failure: "not-paired", code: 4003 });
    await until(() => link.getSnapshot().state.kind === "blocked");
    await expect(
      link.command({ type: "thread.stop", threadId: "1b4e28ba-2fa1-4d2b-883f-0016d3cca427" }),
    ).rejects.toThrow("Not connected");
  });

  it("keeps the pairing and retries when a relay session is closed as not paired", async () => {
    const relay = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    const { session, desktop } = fakeSession();
    const link = makeLink(
      async (url) => {
        if (!url.startsWith("wss://")) throw new RemoteConnectError("network", failureMessage("network"));
        return session;
      },
      vi.fn(),
      { pairing: { ...pairing, relay } },
    );
    link.start();
    await until(() => link.getSnapshot().route === "relay");
    desktop.close({ failure: "not-paired", code: 4003 });
    await until(() => link.getSnapshot().state.kind === "offline");
    expect(link.getSnapshot().state).toMatchObject({ failure: "not-paired", message: failureMessage("not-paired") });
    expect(link.getSnapshot().pairing.credential).toBe(pairing.credential);
    link.pause();
    await link.settled();
  });

  it("waits and says why when no address answers", async () => {
    const link = makeLink(async () => {
      throw new RemoteConnectError("timeout", failureMessage("timeout"));
    });
    link.start();
    await until(() => link.getSnapshot().state.kind === "offline");
    expect(link.getSnapshot().state).toMatchObject({ kind: "offline", failure: "timeout" });
    link.pause();
    await link.settled();
    expect(link.getSnapshot().state.kind).toBe("paused");
  });
});

describe("the light feed", () => {
  const chat = "60000000-0000-4000-8000-000000000001";
  const gatewayMessages = (desktop: FakeDesktop) =>
    desktop.sent.filter((message) => /^gateway\.s/u.test((message as { type: string }).type));

  it("asks for it before the runtime hello, and loads each chat's steps once", async () => {
    const { session, desktop } = fakeSession({ slim: true });
    const link = makeLink(async () => session);
    link.viewThread(chat);
    link.start();
    await vi.waitFor(() => expect(link.getSnapshot().state.kind).toBe("online"));
    expect(desktop.sent[0]).toEqual({ type: "gateway.slim", threads: [chat] });
    link.viewThread(chat);
    const other = chat.replace(/1$/u, "2");
    link.viewThread(other);
    link.viewThread(other);
    expect(gatewayMessages(desktop).slice(1)).toEqual([{ type: "gateway.steps", threadId: other }]);
    link.pause();
  });

  it("is never asked for from a desktop without it", async () => {
    const { session, desktop } = fakeSession();
    const link = makeLink(async () => session);
    link.viewThread(chat);
    link.start();
    await vi.waitFor(() => expect(link.getSnapshot().state.kind).toBe("online"));
    link.viewThread(chat);
    expect(gatewayMessages(desktop)).toEqual([]);
    link.pause();
  });

  it("shows a fresh sync immediately even during a burst of events", async () => {
    const { session, desktop } = fakeSession({ slim: true });
    const link = makeLink(async () => session, vi.fn(), { now: () => 10_000 });
    link.start();
    try {
      await until(() => link.getSnapshot().projection !== undefined);
      desktop.emit({ type: "projection", projection: { ...projection, lastSequence: 7 } });
      await Promise.resolve();
      expect(link.getSnapshot().projection?.lastSequence).toBe(7);
    } finally {
      link.pause();
    }
  });

  it("shows a burst of events in a few redraws and ends on the last one", async () => {
    const { session, desktop } = fakeSession();
    const link = makeLink(async () => session);
    link.start();
    await vi.waitFor(() => expect(link.getSnapshot().projection).toBeDefined());
    let redraws = 0;
    link.subscribe(() => {
      redraws += 1;
    });
    for (let sequence = 1; sequence <= 50; sequence += 1) {
      desktop.emit({
        type: "event",
        envelope: {
          protocolVersion: 1,
          sequence,
          eventId: crypto.randomUUID(),
          occurredAt: "2026-01-01T00:00:00.000Z",
          event: { type: "runtime.ready" },
        },
      });
    }
    await vi.waitFor(() => expect(link.getSnapshot().projection?.lastSequence).toBe(50));
    expect(redraws).toBeLessThanOrEqual(2);
    link.pause();
  });

  it("lists the desktop's best-of runs and starts, keeps and asks through it", async () => {
    const { session, desktop } = fakeSession({ runs: true, scratch: true });
    const link = makeLink(async () => session);
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    expect(link.getSnapshot().capabilities).toMatchObject({ runs: true, scratch: true });
    expect(link.getSnapshot().runs).toBeUndefined();
    expect(controls(desktop.sent)).toEqual([{ type: "gateway.runs.follow" }]);
    const groups: PhoneRunGroup[] = [
      {
        groupId: "g1",
        sourceSessionId: "source",
        sourceThreadId: "1b4e28ba-2fa1-4d2b-883f-0016d3cca427",
        label: "main",
        prompt: "Fix the login form",
        createdAt: "2026-12-02T10:00:00.000Z",
        runs: [
          {
            number: 1,
            sessionId: "run-1",
            threadId: "1b4e28ba-2fa1-4d2b-883f-0016d3cca428",
            state: "done",
            provider: "codex",
            agent: "Codex",
            modelLabel: "Auto",
            worktreeId: "w1",
            branch: "main-run1",
            deletesBranch: true,
            files: 1,
            additions: 2,
            deletions: 0,
          },
          {
            number: 2,
            sessionId: "run-2",
            state: "running",
            agent: "Codex",
            modelLabel: "Auto",
            deletesBranch: true,
            files: 0,
            additions: 0,
            deletions: 0,
          },
        ],
      },
    ];
    desktop.update({ type: "gateway.runs", groups });
    expect(link.getSnapshot().runs).toEqual(groups);

    const started = link.startRuns("1b4e28ba-2fa1-4d2b-883f-0016d3cca427", "Fix it three ways", [
      { provider: "codex" },
      { provider: "codex" },
      { provider: "codex" },
    ]);
    const request = desktop.sent.at(-1) as { type: string; requestId: string };
    expect(request).toMatchObject({
      type: "gateway.runs.start",
      threadId: "1b4e28ba-2fa1-4d2b-883f-0016d3cca427",
      prompt: "Fix it three ways",
    });
    desktop.update({ type: "gateway.runs.answer", requestId: request.requestId, answer: {} });
    await expect(started).resolves.toEqual({});

    const kept = link.keepRun("g1", "1b4e28ba-2fa1-4d2b-883f-0016d3cca428");
    const keep = desktop.sent.at(-1) as { type: string; requestId: string };
    expect(keep).toMatchObject({ type: "gateway.runs.keep", groupId: "g1" });
    desktop.update({
      type: "gateway.runs.answer",
      requestId: keep.requestId,
      answer: { error: "That run is still working." },
    });
    await expect(kept).resolves.toEqual({ error: "That run is still working." });

    const scratch = link.ensureScratch();
    const ensure = desktop.sent.at(-1) as { type: string; requestId: string };
    expect(ensure).toMatchObject({ type: "gateway.scratch.ensure" });
    desktop.update({
      type: "gateway.scratch",
      requestId: ensure.requestId,
      answer: { projectId: ProjectId.parse("0d3c1f8a-6b1e-4a35-9c2f-4f6e2c1a9b99") },
    });
    await expect(scratch).resolves.toEqual({ projectId: "0d3c1f8a-6b1e-4a35-9c2f-4f6e2c1a9b99" });
    link.pause();
    await link.settled();
  });

  it("shows what agents ask to run, sends the answer, and forgets the list on an older desktop", async () => {
    const { session, desktop } = fakeSession({ proposals: true });
    const older = fakeSession();
    const sessions = [session, older.session];
    const link = makeLink(async () => sessions.shift() ?? older.session);
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    expect(controls(desktop.sent)).toEqual([{ type: "gateway.proposals.follow" }]);
    const proposal: MobileProposal = {
      proposalId: "70000000-0000-4000-8000-000000000001",
      worktreeId: "w",
      source: "agent",
      sourceLabel: "Proposed by the agent in fix",
      title: "Install expo-camera",
      reason: "",
      action: { kind: "command", program: "npx", args: ["expo", "install", "expo-camera"], cwd: "." },
      state: "pending",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    desktop.update({ type: "gateway.proposals", proposals: [proposal] });
    expect(link.getSnapshot().proposals).toEqual([proposal]);

    const answered = link.answerProposal(proposal.proposalId, "run");
    const sent = controls(desktop.sent).at(-1) as { requestId: string };
    expect(sent).toEqual({
      type: "gateway.proposal.answer",
      requestId: sent.requestId,
      proposalId: proposal.proposalId,
      answer: "run",
    });
    const answer = { proposal: { ...proposal, state: "started" as const } };
    desktop.update({ type: "gateway.proposal.answered", requestId: sent.requestId, answer });
    await expect(answered).resolves.toEqual(answer);

    link.pause();
    await link.settled();
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    expect(link.getSnapshot().proposals).toEqual([]);
    await expect(link.answerProposal(proposal.proposalId, "run")).resolves.toMatchObject({
      error: expect.stringContaining("Update ZLI"),
    });
    link.pause();
    await link.settled();
  });

  it("refuses runs and the no-project folder on an older desktop, and a dropped connection ends the wait", async () => {
    const older = fakeSession();
    const link = makeLink(async () => older.session);
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    expect(link.getSnapshot().runs).toBeUndefined();
    await expect(
      link.startRuns("1b4e28ba-2fa1-4d2b-883f-0016d3cca427", "Fix it", [{ provider: "codex" }, { provider: "codex" }]),
    ).resolves.toMatchObject({ error: expect.stringContaining("Update ZLI") });
    await expect(link.ensureScratch()).resolves.toMatchObject({ error: expect.stringContaining("Update ZLI") });
    await expect(link.saveFile("a.pdf", "AA==")).resolves.toMatchObject({
      error: expect.stringContaining("Update ZLI"),
    });
    await expect(link.savedPrompts(undefined)).resolves.toMatchObject({
      error: expect.stringContaining("Update ZLI"),
    });
    expect(controls(older.desktop.sent)).toEqual([]);
    link.pause();
    await link.settled();

    const { session, desktop } = fakeSession({ runs: true });
    const wired = makeLink(async () => session);
    wired.start();
    await until(() => wired.getSnapshot().state.kind === "online");
    const lost = wired.startRuns("1b4e28ba-2fa1-4d2b-883f-0016d3cca427", "Fix it", [
      { provider: "codex" },
      { provider: "codex" },
    ]);
    desktop.close({ failure: "network", code: 1006 });
    await expect(lost).resolves.toMatchObject({ error: expect.stringContaining("lost") });
    wired.pause();
    await wired.settled();
  });
});

describe("explainRefusal", () => {
  const refused = (message: string, code: "unauthorized" | "invalid_request" = "unauthorized") =>
    ({ commandId: "c1", accepted: false, error: { code, message, retryable: false } }) as RpcResponse;

  it("asks for a desktop update when an older desktop does not let phones send a command", () => {
    const response = explainRefusal(refused("Phones cannot send review.pr.status."));
    expect(response.accepted ? undefined : response.error.message).toBe(
      "Your desktop's ZLI does not support this yet. Update ZLI on the desktop when a new version is out.",
    );
  });

  it("asks for a desktop update when an older desktop does not know a command", () => {
    const response = explainRefusal(
      refused("Invalid discriminator value. Expected 'project.register' | 'project.archive' | 'project.git'"),
    );
    expect(response.accepted ? undefined : response.error.message).toBe(
      "Your desktop's ZLI does not support this yet. Update ZLI on the desktop when a new version is out.",
    );
  });

  it("passes other refusals and accepted answers through", () => {
    const other = refused("That worktree does not exist.");
    expect(explainRefusal(other)).toBe(other);
    const invalid = refused("Phones cannot send review.pr.status.", "invalid_request");
    expect(explainRefusal(invalid)).toBe(invalid);
    const accepted = { commandId: "c1", accepted: true, result: 1 } as RpcResponse;
    expect(explainRefusal(accepted)).toBe(accepted);
  });
});

describe("RemoteLink machines", () => {
  const machine: PhoneMachine = PhoneMachine.parse({
    id: "demo-laptop",
    name: "Laptop upstairs",
    state: "connected",
    chats: [
      {
        threadId: "aa000000-0000-4000-8000-000000000002",
        title: "Add the dark theme",
        provider: "claude-code",
        project: "app",
        branch: "feat/dark-theme",
        status: "working",
        needsYou: false,
        text: "Editing src/theme.ts",
        lastAt: "2026-12-01T08:00:00.000Z",
      },
      {
        threadId: "aa000000-0000-4000-8000-000000000003",
        title: "Draft the release notes",
        provider: "codex",
        project: "app",
        branch: "main",
        status: "waiting",
        needsYou: true,
        text: "Can I run the build? It writes to dist/.",
        lastAt: "2026-12-01T07:40:00.000Z",
      },
    ],
  });

  it("follows the desktop's other machines without changing the snapshot the screens read", async () => {
    const { session, desktop } = fakeSession({ machines: true });
    const link = makeLink(async () => session);
    const notified = vi.fn();
    link.subscribe(notified);
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    expect(controls(desktop.sent)).toEqual([{ type: "gateway.machines.follow" }]);
    const before = link.getSnapshot();
    desktop.update({ type: "gateway.machines", machines: [machine] });
    await until(() => link.getMachines() !== undefined);
    expect(link.getMachines()).toEqual([machine]);
    // A chat on another machine is not a change to this desktop's own state.
    expect(link.getSnapshot()).toBe(before);
    expect(notified).toHaveBeenCalled();
    // The same list again keeps every object, so the rows that show it do not redraw.
    const shown = link.getMachines();
    desktop.update({
      type: "gateway.machines",
      machines: [{ ...machine, chats: machine.chats.map((chat) => ({ ...chat })) }],
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(link.getMachines()).toBe(shown);
    link.pause();
    await link.settled();
  });

  it("keeps the machines while it retries, and drops them once the desktop stops offering them", async () => {
    let current = fakeSession({ machines: true });
    const link = makeLink(async () => current.session);
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    current.desktop.update({ type: "gateway.machines", machines: [machine] });
    await until(() => link.getMachines() !== undefined);
    current.desktop.close({ failure: "network", code: 1000 });
    await until(() => link.getSnapshot().state.kind === "offline");
    expect(link.getMachines()).toEqual([machine]);
    current = fakeSession({});
    await until(() => link.getSnapshot().state.kind === "online", 8_000);
    expect(controls(current.desktop.sent)).toEqual([]);
    expect(link.getMachines()).toBeUndefined();
    link.pause();
    await link.settled();
  });

  it("opens a chat on another machine without any of the main connection's controls", async () => {
    const { session, desktop } = fakeSession({
      machines: true,
      slim: true,
      switches: true,
      runs: true,
      push: true,
    });
    const onPairingChange = vi.fn();
    const pushRegistration = vi.fn(async () => ({ token: "ExponentPushToken[abc]", platform: "ios" as const }));
    const link = makeLink(async () => session, onPairingChange, { machineId: machine.id, pushRegistration });
    link.setAway(true);
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    expect(controls(desktop.sent)).toEqual([
      { type: "gateway.slim", threads: [] },
      { type: "gateway.machine.open", machineId: machine.id },
    ]);
    // The main connection owns the pairing, the push token and the lists, so this one leaves them alone.
    expect(link.getSnapshot().pairing).toEqual(pairing);
    expect(onPairingChange).not.toHaveBeenCalled();
    expect(pushRegistration).not.toHaveBeenCalled();
    expect(link.getSnapshot().capabilities).toEqual({
      browser: false,
      browserPhone: false,
      previewTunnel: false,
      runs: false,
      scratch: false,
      files: false,
      proposals: false,
      prompts: false,
    });
    expect(link.getMachines()).toBeUndefined();
    link.pause();
    await link.settled();
  });

  it("closes with the desktop's own words when the machine goes away, and waits before trying again", async () => {
    const { session, desktop } = fakeSession({ machines: true });
    const link = makeLink(async () => session, vi.fn(), { machineId: machine.id });
    link.start();
    await until(() => link.getSnapshot().state.kind === "online");
    desktop.update({
      type: "gateway.machine.closed",
      message: "The desktop lost its connection to Laptop upstairs.",
    });
    desktop.close({ failure: "unavailable", code: 1013 });
    await until(() => link.getSnapshot().state.kind === "offline");
    const { state } = link.getSnapshot();
    expect(state).toMatchObject({
      kind: "offline",
      failure: "unavailable",
      message: "The desktop lost its connection to Laptop upstairs.",
    });
    expect(state.kind === "offline" && state.retryAt).toBeGreaterThan(Date.now());
    // The chat on screen stays while it reconnects.
    expect(link.getSnapshot().projection).toBeDefined();
    link.pause();
    await link.settled();
  });

  it("says the desktop's words when it refuses the machine before the runtime hello", async () => {
    const { session, desktop } = fakeSession({ machines: true });
    const send = session.transport.send.bind(session.transport);
    session.transport.send = (message: unknown) => {
      if ((message as { type: string }).type === "gateway.machine.open") {
        desktop.update({
          type: "gateway.machine.closed",
          message: "That computer is no longer in ZLI on the desktop.",
        });
        desktop.close({ failure: "unavailable", code: 1013 });
        return;
      }
      send(message);
    };
    const link = makeLink(async () => session, vi.fn(), { machineId: machine.id });
    link.start();
    await until(() => link.getSnapshot().state.kind === "offline");
    expect(link.getSnapshot().state).toMatchObject({
      kind: "offline",
      message: "That computer is no longer in ZLI on the desktop.",
    });
    link.pause();
    await link.settled();
  });

  it("refuses to open a machine chat on a desktop that does not show other computers, sending nothing", async () => {
    const { session, desktop } = fakeSession({});
    const link = makeLink(async () => session, vi.fn(), { machineId: machine.id });
    link.start();
    await until(() => link.getSnapshot().state.kind === "offline");
    expect(link.getSnapshot().state).toMatchObject({
      kind: "offline",
      message:
        "The desktop does not show chats from other computers. Turn them on in its Settings, or update ZLI there.",
    });
    expect(controls(desktop.sent)).toEqual([]);
    link.pause();
    await link.settled();
  });
});
