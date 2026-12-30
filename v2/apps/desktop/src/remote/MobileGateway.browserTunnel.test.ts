import { mkdtemp, rm } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BrowserTabId, BrowserTabProjection } from "@zli-v2/contracts";
import {
  type CreateWebSocket,
  fromBase64Url,
  generateKeyPair,
  openRemoteSession,
  webCryptoRandomBytes as random,
  remoteUrl,
  type ServerControl,
  toBase64Url,
  type WebSocketLike,
} from "@zli-v2/remote-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import type { CdpClientLike } from "../browser/BrowserAutomation.js";
import { type BrowserHostBackend, BrowserStreamHost } from "./BrowserStreamHost.js";
import { MobileAccessStore, type SecretCodec } from "./MobileAccessStore.js";
import { MobileGateway } from "./MobileGateway.js";
import { PairingWindow } from "./PairingWindow.js";

const environmentId = "00000000-0000-4000-8000-000000000001";
const worktreeId = "50000000-0000-4000-8000-000000000001";
const tabId = BrowserTabId.parse("11111111-1111-4111-8111-111111111111");
const profileId = "33333333-3333-4333-8333-333333333333";

const plainCodec: SecretCodec = {
  seal: (secret) => toBase64Url(secret),
  open: (sealed) => fromBase64Url(sealed),
};

const createSocket: CreateWebSocket = (url) => new WebSocket(url) as unknown as WebSocketLike;

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("MobileGateway end-to-end browser streaming and preview tunnel", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  it("streams CDP browser frames, forwards input, and tunnels localhost TCP over an encrypted phone session", async () => {
    // 1. Fake loopback runtime
    const runtime = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => runtime.once("listening", r));
    cleanups.push(() => new Promise<void>((r) => runtime.close(() => r())));
    runtime.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string };
        if (msg.type === "hello") {
          ws.send(
            JSON.stringify({
              type: "hello",
              protocolVersion: 1,
              environment: { environmentId, label: "Local", protocolVersion: 1, capabilities: {} },
            }),
          );
        }
      });
    });
    const runtimePort = (runtime.address() as AddressInfo).port;

    // 2. Real loopback TCP echo server (simulates localhost dev server)
    const echo = createServer((socket) => {
      socket.on("data", (chunk) => socket.write(Buffer.concat([Buffer.from("HTTP/1.1 200 OK\r\n\r\n"), chunk])));
    });
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => echo.close(() => r())));
    const echoPort = (echo.address() as AddressInfo).port;

    // 3. Fake CDP + BrowserHostBackend
    const cdpListeners = new Set<(method: string, params: unknown) => void>();
    const cdpSent: Array<{ method: string; params: unknown }> = [];
    const cdp: CdpClientLike = {
      send: vi.fn(async (method: string, params?: unknown) => {
        cdpSent.push({ method, params });
        if (method === "Runtime.evaluate") return { result: { value: { width: 640, height: 480 } } };
        if (method === "Page.captureScreenshot") return { data: "INITIAL_STILL" };
        return {};
      }),
      onMessage: (listener) => {
        cdpListeners.add(listener);
        return () => cdpListeners.delete(listener);
      },
    };
    const sampleTab = BrowserTabProjection.parse({
      browserTabId: tabId,
      profileId,
      worktreeId,
      url: `http://localhost:${echoPort}/`,
      title: "Dev Server",
      active: true,
      status: "idle",
    });
    const inputs: unknown[] = [];
    const backend: BrowserHostBackend = {
      list: () => [sampleTab],
      subscribe: () => () => undefined,
      create: async () => sampleTab,
      close: () => undefined,
      navigate: async () => sampleTab,
      back: () => undefined,
      forward: () => undefined,
      reload: () => undefined,
      stop: () => undefined,
      wake: async () => undefined,
      draw: async () => undefined,
      phoneInput: async (_tab, event) => {
        inputs.push(event);
      },
      setViewport: async () => undefined,
      drawnScale: () => 1,
      cdpFor: (id) => (id === tabId ? cdp : undefined),
    };

    // 4. Start MobileGateway with BrowserStreamHost
    const dir = await mkdtemp(join(tmpdir(), "zli-gw-e2e-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = new MobileAccessStore(join(dir, "mobile-access.json"), plainCodec, random);
    await store.load();
    const pairing = new PairingWindow(random);
    const pending = pairing.open();
    const gateway = new MobileGateway({
      store,
      pairing,
      random,
      upstream: async () => ({ url: `ws://127.0.0.1:${runtimePort}/rpc`, token: "t", environmentId }),
      projection: () => undefined,
      desktopName: () => "Test PC",
      hosts: () => ["127.0.0.1"],
      onChange: () => undefined,
      browser: new BrowserStreamHost(() => backend),
    });
    const gwPort = await gateway.start({ port: 0, host: "127.0.0.1" });
    cleanups.push(() => gateway.stop());

    // 5. Connect an encrypted phone session
    const session = await openRemoteSession({
      url: remoteUrl("127.0.0.1", gwPort),
      serverPublicKey: (await store.keyPair()).publicKey,
      clientStatic: generateKeyPair(random),
      target: {
        mode: "pair",
        pairingId: pending.pairingId,
        pairingSecret: pending.secret,
        deviceName: "Test Phone",
      },
      random,
      createSocket,
    });
    cleanups.push(() => session.transport.close());

    expect(session.ready.browser).toBe(true);
    expect(session.ready.previewTunnel).toBe(true);

    const controls: ServerControl[] = [];
    session.transport.onControl?.((msg) => controls.push(msg));

    // 6. Test browser listing, CDP streaming, and input forwarding
    session.transport.send({ type: "gateway.browser.list", worktreeId });
    const tabsMsg = await waitFor(() => controls.find((m) => m.type === "gateway.browser.tabs"));
    expect(tabsMsg.type === "gateway.browser.tabs" && tabsMsg.tabs).toHaveLength(1);

    session.transport.send({ type: "gateway.browser.subscribe", browserTabId: tabId });
    const initialFrame = await waitFor(() =>
      controls.find((m) => m.type === "gateway.browser.frame" && m.data === "INITIAL_STILL"),
    );
    expect(initialFrame.type).toBe("gateway.browser.frame");

    for (const listener of cdpListeners) {
      listener("Page.screencastFrame", {
        data: "LIVE_FRAME_DATA",
        sessionId: 42,
        metadata: { deviceWidth: 640, deviceHeight: 480 },
      });
    }
    const liveFrame = await waitFor(() =>
      controls.find((m) => m.type === "gateway.browser.frame" && m.data === "LIVE_FRAME_DATA"),
    );
    expect(liveFrame.type).toBe("gateway.browser.frame");

    session.transport.send({
      type: "gateway.browser.input",
      browserTabId: tabId,
      event: { kind: "mouseDown", x: 50, y: 80, button: "left", clickCount: 1 },
    });
    await waitFor(() => inputs[0]);
    expect(inputs).toEqual([{ kind: "mouseDown", x: 50, y: 80, button: "left", clickCount: 1 }]);

    // 7. Test loopback TCP preview tunnel over the encrypted session
    session.transport.send({ type: "gateway.tunnel.open", streamId: "stream-1", port: echoPort });
    await waitFor(() => controls.find((m) => m.type === "gateway.tunnel.opened" && m.streamId === "stream-1"));

    session.transport.send({
      type: "gateway.tunnel.data",
      streamId: "stream-1",
      data: Buffer.from("hello-zli").toString("base64"),
    });
    const echoReply = await waitFor(() =>
      controls.find((m) => m.type === "gateway.tunnel.data" && m.streamId === "stream-1"),
    );
    expect(echoReply.type === "gateway.tunnel.data" && Buffer.from(echoReply.data, "base64").toString()).toBe(
      "HTTP/1.1 200 OK\r\n\r\nhello-zli",
    );

    // 8. Turning off Preview tunnel closes active tunnels immediately and refuses new ones
    await store.setPreviewTunnel(false);
    gateway.disablePreviewTunnels();
    const disabledClose = await waitFor(() =>
      controls.find((m) => m.type === "gateway.tunnel.closed" && m.streamId === "stream-1" && m.reason === "disabled"),
    );
    expect(disabledClose.type).toBe("gateway.tunnel.closed");

    session.transport.send({ type: "gateway.tunnel.open", streamId: "stream-2", port: echoPort });
    const refused = await waitFor(() =>
      controls.find((m) => m.type === "gateway.tunnel.closed" && m.streamId === "stream-2" && m.reason === "disabled"),
    );
    expect(refused.type).toBe("gateway.tunnel.closed");
  });
});
