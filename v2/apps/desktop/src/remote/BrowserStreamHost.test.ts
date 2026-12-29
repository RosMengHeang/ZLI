import { BrowserTabId, BrowserTabProjection } from "@zli-v2/contracts";
import type { ServerControl } from "@zli-v2/remote-protocol";
import { describe, expect, it, vi } from "vitest";

import type { CdpClientLike } from "../browser/BrowserAutomation.js";
import { type BrowserHostBackend, BrowserStreamHost } from "./BrowserStreamHost.js";

function makeFakeCdp() {
  const listeners = new Set<(method: string, params: unknown) => void>();
  const sent: Array<{ method: string; params: unknown }> = [];
  const cdp: CdpClientLike = {
    send: vi.fn(async (method: string, params?: unknown) => {
      sent.push({ method, params });
      if (method === "Page.getLayoutMetrics") return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
      if (method === "Page.captureScreenshot") return { data: "STILL_JPEG_BASE64" };
      return {};
    }),
    onMessage: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    cdp,
    sent,
    emit: (method: string, params: unknown) => {
      for (const listener of listeners) listener(method, params);
    },
  };
}

function makeBackend(tab: BrowserTabProjection, cdp: CdpClientLike): BrowserHostBackend {
  const listeners = new Set<(t: BrowserTabProjection) => void>();
  return {
    list: () => [tab],
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    create: vi.fn(async () => tab),
    close: vi.fn(async () => undefined),
    navigate: vi.fn(async () => tab),
    back: vi.fn(async () => undefined),
    forward: vi.fn(async () => undefined),
    reload: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    cdpFor: (id) => (id === tab.browserTabId ? cdp : undefined),
  };
}

const tabId = BrowserTabId.parse("11111111-1111-4111-8111-111111111111");
const sampleTab: BrowserTabProjection = BrowserTabProjection.parse({
  browserTabId: "11111111-1111-4111-8111-111111111111",
  profileId: "33333333-3333-4333-8333-333333333333",
  worktreeId: "22222222-2222-4222-8222-222222222222",
  url: "http://localhost:5173/",
  title: "Vite App",
  active: true,
  status: "idle",
  canGoBack: false,
  canGoForward: false,
});

describe("BrowserStreamHost", () => {
  it("shares one CDP screencast across two viewers and only stops when the last viewer leaves", async () => {
    const fakeCdp = makeFakeCdp();
    const host = new BrowserStreamHost(() => makeBackend(sampleTab, fakeCdp.cdp));
    const messagesA: ServerControl[] = [];
    const messagesB: ServerControl[] = [];
    const viewerA = host.createSession((m) => messagesA.push(m));
    const viewerB = host.createSession((m) => messagesB.push(m));

    await viewerA.subscribe(tabId);
    await viewerB.subscribe(tabId);

    const startCalls = fakeCdp.sent.filter((c) => c.method === "Page.startScreencast");
    expect(startCalls).toHaveLength(1);

    fakeCdp.emit("Page.screencastFrame", {
      data: "LIVE_FRAME_1",
      sessionId: 7,
      metadata: { deviceWidth: 800, deviceHeight: 600 },
    });

    const showsLive = (messages: ServerControl[]) =>
      messages.some((m) => m.type === "gateway.browser.frame" && m.data === "LIVE_FRAME_1");
    await vi.waitFor(() => {
      expect(showsLive(messagesA)).toBe(true);
      expect(showsLive(messagesB)).toBe(true);
    });
    expect(fakeCdp.sent.some((c) => c.method === "Page.screencastFrameAck")).toBe(true);

    viewerA.dispose();
    expect(fakeCdp.sent.filter((c) => c.method === "Page.stopScreencast")).toHaveLength(0);

    viewerB.dispose();
    expect(fakeCdp.sent.filter((c) => c.method === "Page.stopScreencast")).toHaveLength(1);
  });

  it("sends a slow viewer only the newest frame, and the last one even after the page stops changing", async () => {
    vi.useFakeTimers();
    try {
      const fakeCdp = makeFakeCdp();
      const host = new BrowserStreamHost(() => makeBackend(sampleTab, fakeCdp.cdp));
      let behind = false;
      const slow: string[] = [];
      const fast: string[] = [];
      const frames = (into: string[]) => (message: ServerControl) => {
        if (message.type === "gateway.browser.frame") into.push(message.data);
      };
      const slowViewer = host.createSession(frames(slow), () => behind);
      const fastViewer = host.createSession(frames(fast));
      await slowViewer.subscribe(tabId);
      await fastViewer.subscribe(tabId);
      await vi.advanceTimersByTimeAsync(50);
      slow.length = 0;
      fast.length = 0;
      const paint = async (data: string) => {
        fakeCdp.emit("Page.screencastFrame", { data, sessionId: 1 });
        await vi.advanceTimersByTimeAsync(50);
      };

      await paint("one");
      behind = true;
      await paint("two");
      await paint("three");
      await paint("four");
      expect(slow).toEqual(["one"]);
      expect(fast).toEqual(["one", "two", "three", "four"]);

      behind = false;
      await vi.advanceTimersByTimeAsync(50);
      expect(slow).toEqual(["one", "four"]);

      behind = true;
      await paint("five");
      slowViewer.unsubscribe(tabId);
      behind = false;
      await vi.advanceTimersByTimeAsync(500);
      expect(slow).toEqual(["one", "four"]);
      fastViewer.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the last frame of a burst, which nothing repaints after", async () => {
    vi.useFakeTimers();
    try {
      const fakeCdp = makeFakeCdp();
      const host = new BrowserStreamHost(() => makeBackend(sampleTab, fakeCdp.cdp));
      const seen: Array<{ data: string; seq: number }> = [];
      const viewer = host.createSession((message) => {
        if (message.type === "gateway.browser.frame") seen.push({ data: message.data, seq: message.seq });
      });
      await viewer.subscribe(tabId);
      await vi.advanceTimersByTimeAsync(50);
      for (const data of ["one", "two", "three"]) {
        fakeCdp.emit("Page.screencastFrame", { data, sessionId: 1 });
        await vi.advanceTimersByTimeAsync(10);
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(seen.map((frame) => frame.data)).toEqual(["STILL_JPEG_BASE64", "one", "three"]);
      const order = seen.map((frame) => frame.seq);
      expect(order).toEqual([...new Set(order)].sort((left, right) => left - right));
      viewer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  /** Ten seconds of a moving page on a phone that needs 100 ms a frame: how old the picture is, and what waits. */
  async function watchOnSlowPhone(paced: boolean) {
    const fakeCdp = makeFakeCdp();
    const host = new BrowserStreamHost(() => makeBackend(sampleTab, fakeCdp.cdp));
    const waiting: string[] = [];
    let reading = false;
    let shown = "";
    let oldest = 0;
    let shownCount = 0;
    const read = () => {
      const data = waiting[0];
      if (reading || data === undefined) return;
      reading = true;
      setTimeout(() => {
        waiting.shift();
        reading = false;
        shown = data;
        shownCount += 1;
        if (data !== "STILL_JPEG_BASE64") oldest = Math.max(oldest, Date.now() - Number(data));
        if (paced) viewer.received(tabId);
        read();
      }, 100);
    };
    const viewer = host.createSession((message) => {
      if (message.type !== "gateway.browser.frame") return;
      waiting.push(message.data);
      read();
    });
    await viewer.subscribe(tabId, { paced });
    let last = "";
    for (let elapsed = 0; elapsed < 10_000; elapsed += 16) {
      last = String(Date.now());
      fakeCdp.emit("Page.screencastFrame", { data: last, sessionId: 1 });
      await vi.advanceTimersByTimeAsync(16);
    }
    const stillWaiting = waiting.length;
    await vi.advanceTimersByTimeAsync(60_000);
    viewer.dispose();
    return { oldest, stillWaiting, shownCount, endsOnLast: shown === last };
  }

  it("keeps a slow phone on the newest picture when it says what it has read", async () => {
    vi.useFakeTimers();
    try {
      const unpaced = await watchOnSlowPhone(false);
      const paced = await watchOnSlowPhone(true);
      expect(paced.stillWaiting).toBeLessThanOrEqual(2);
      expect(paced.oldest).toBeLessThanOrEqual(250);
      expect(paced.shownCount).toBeGreaterThan(95);
      expect(paced.endsOnLast).toBe(true);
      expect(unpaced.oldest).toBeGreaterThan(paced.oldest * 10);
      expect(unpaced.endsOnLast).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards pointer, wheel, and text input events to CDP", async () => {
    const fakeCdp = makeFakeCdp();
    const host = new BrowserStreamHost(() => makeBackend(sampleTab, fakeCdp.cdp));
    const viewer = host.createSession(() => undefined);

    await viewer.input(tabId, { kind: "mouseDown", x: 100, y: 200, button: "left", clickCount: 1 });
    await viewer.input(tabId, { kind: "wheel", x: 100, y: 200, deltaX: 0, deltaY: 120 });
    await viewer.input(tabId, { kind: "text", text: "hello" });

    expect(fakeCdp.sent).toContainEqual({
      method: "Input.dispatchMouseEvent",
      params: { type: "mousePressed", x: 100, y: 200, button: "left", clickCount: 1 },
    });
    expect(fakeCdp.sent).toContainEqual({
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseWheel", x: 100, y: 200, deltaX: 0, deltaY: 120 },
    });
    expect(fakeCdp.sent).toContainEqual({
      method: "Input.insertText",
      params: { text: "hello" },
    });
    viewer.dispose();
  });
});
