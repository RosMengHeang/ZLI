import { describe, expect, it, vi } from "vitest";

import { createPreloadApi } from "./preloadApi.js";

describe("preload API", () => {
  it("exposes fixed capabilities instead of raw ipcRenderer methods", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        return {
          accepted: true,
          commandId: payload && typeof payload === "object" ? (payload as { commandId?: string }).commandId : undefined,
        };
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });
    await api.runtime.dispatch({
      protocolVersion: 1,
      commandId: "00000000-0000-4000-8000-000000000901",
      command: { type: "runtime.getProjection" },
    });
    const unsubscribe = api.runtime.onEvent(() => undefined);
    unsubscribe();
    expect(calls[0]?.channel).toBe("zli:runtime:dispatch");
    expect(Object.keys(api.runtime)).toEqual([
      "dispatch",
      "getProjection",
      "onProjection",
      "onProjectionChange",
      "attachTerminal",
      "onTerminal",
      "connected",
      "onConnection",
      "onEvent",
    ]);
    expect("send" in api).toBe(false);
  });

  it("keeps the projection current from forwarded events and refetches it after a gap", async () => {
    const environmentId = "00000000-0000-4000-8000-000000000001";
    const projectionAt = (lastSequence: number, browserTabs: unknown[] = []) => ({
      environment: { environmentId, label: "Local", protocolVersion: 1, capabilities: {} },
      projects: [],
      worktrees: [],
      threads: [],
      terminals: [],
      browserTabs,
      attention: [],
      lastSequence,
    });
    const tab = {
      browserTabId: "00000000-0000-4000-8000-000000000010",
      profileId: "00000000-0000-4000-8000-000000000002",
      worktreeId: "00000000-0000-4000-8000-000000000011",
      url: "about:blank",
      title: "",
      active: true,
      status: "idle",
    };
    const event = (sequence: number, value: unknown) => ({
      protocolVersion: 1,
      sequence,
      eventId: `00000000-0000-4000-8000-0000000009${String(sequence).padStart(2, "0")}`,
      occurredAt: "2026-09-21T00:00:00.000Z",
      event: value,
    });
    const invoked: string[] = [];
    let mainProjection: unknown = projectionAt(5, [tab]);
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const api = createPreloadApi({
      invoke: async (channel) => {
        invoked.push(channel);
        return mainProjection;
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });
    const seen: Array<{ lastSequence: number; tabs: number }> = [];
    const unsubscribe = api.runtime.onProjection((projection) =>
      seen.push({ lastSequence: projection.lastSequence, tabs: projection.browserTabs.length }),
    );

    listeners.get("zli:runtime:projection")?.({}, projectionAt(1));
    listeners.get("zli:runtime:projection-event")?.({}, event(2, { type: "browser.updated", tab }));
    expect(seen).toEqual([
      { lastSequence: 1, tabs: 0 },
      { lastSequence: 2, tabs: 1 },
    ]);
    expect(invoked).toEqual([]);

    listeners.get("zli:runtime:projection-event")?.({}, event(5, { type: "browser.updated", tab }));
    await vi.waitFor(() => expect(seen.at(-1)).toEqual({ lastSequence: 5, tabs: 1 }));
    expect(invoked).toEqual(["zli:runtime:projection"]);

    mainProjection = projectionAt(6);
    listeners.get("zli:runtime:projection-event")?.(
      {},
      event(6, { type: "browser.closed", browserTabId: tab.browserTabId }),
    );
    expect(seen.at(-1)).toEqual({ lastSequence: 6, tabs: 0 });
    unsubscribe();
    expect(listeners.has("zli:runtime:projection")).toBe(false);
    expect(listeners.has("zli:runtime:projection-event")).toBe(false);
  });

  it("forwards validated changes without keeping or refetching a second projection", async () => {
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const invoke = vi.fn(async () => null);
    const api = createPreloadApi({
      invoke,
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });
    const seen = vi.fn();
    const stop = api.runtime.onProjectionChange(seen);
    const envelope = {
      protocolVersion: 1,
      sequence: 12,
      eventId: "00000000-0000-4000-8000-000000000912",
      occurredAt: "2026-09-21T00:00:00.000Z",
      event: { type: "browser.closed", browserTabId: "00000000-0000-4000-8000-000000000010" },
    };
    listeners.get("zli:runtime:projection-event")?.({}, {});
    listeners.get("zli:runtime:projection")?.({}, {});
    listeners.get("zli:runtime:projection-event")?.({}, envelope);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledWith({ kind: "event", envelope });
    expect(invoke).not.toHaveBeenCalled();
    stop();
    expect(listeners.size).toBe(0);
  });

  it("folds events onto the projection the renderer fetched first", async () => {
    const environmentId = "00000000-0000-4000-8000-000000000001";
    const projectionAt = (lastSequence: number) => ({
      environment: { environmentId, label: "Local", protocolVersion: 1, capabilities: {} },
      projects: [],
      worktrees: [],
      threads: [],
      terminals: [],
      browserTabs: [],
      attention: [],
      lastSequence,
    });
    const tab = {
      browserTabId: "00000000-0000-4000-8000-000000000010",
      profileId: "00000000-0000-4000-8000-000000000002",
      worktreeId: "00000000-0000-4000-8000-000000000011",
      url: "about:blank",
      title: "",
      active: true,
      status: "idle",
    };
    let mainProjection: unknown = projectionAt(3);
    const invoked: string[] = [];
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const api = createPreloadApi({
      invoke: async (channel) => {
        invoked.push(channel);
        return mainProjection;
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });
    const seen: number[] = [];
    const unsubscribe = api.runtime.onProjection((projection) => seen.push(projection.lastSequence));

    expect((await api.runtime.getProjection())?.lastSequence).toBe(3);
    listeners.get("zli:runtime:projection-event")?.(
      {},
      {
        protocolVersion: 1,
        sequence: 4,
        eventId: "00000000-0000-4000-8000-000000000904",
        occurredAt: "2026-09-21T00:00:00.000Z",
        event: { type: "browser.updated", tab },
      },
    );
    expect(seen.at(-1)).toBe(4);
    expect(invoked).toEqual(["zli:runtime:projection"]);

    mainProjection = projectionAt(2);
    expect((await api.runtime.getProjection())?.lastSequence).toBe(4);
    unsubscribe();
  });

  it("exposes crash injection only through the test-mode API", async () => {
    const calls: string[] = [];
    const ipc = {
      invoke: async (channel: string) => {
        calls.push(channel);
        return { accepted: true };
      },
      on: () => () => undefined,
    };
    const testApi = createPreloadApi(ipc, { testMode: true });
    const productionApi = createPreloadApi(ipc);

    await (testApi as typeof testApi & { test: { crashMain(): Promise<unknown> } }).test.crashMain();

    expect(calls).toEqual(["zli:test:crash-main"]);
    expect("test" in productionApi).toBe(false);
  });

  it("sends only known notification settings and delivers valid activation events", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        return { enabled: false, sound: true };
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });

    expect(await api.notifications.setSettings({ enabled: false, extra: true } as never)).toEqual({
      enabled: false,
      sound: true,
      tone: "chime",
      volume: 70,
    });
    await api.notifications.setViewing(["s1", 4 as never]);
    expect(calls).toEqual([
      { channel: "zli:notifications:set-settings", payload: { enabled: false } },
      { channel: "zli:notifications:set-viewing", payload: { sessionIds: ["s1"] } },
    ]);

    const activated: unknown[] = [];
    const unsubscribe = api.notifications.onActivate((event) => activated.push(event));
    listeners.get("zli:notifications:activate")?.({}, { sessionId: "s1" });
    listeners.get("zli:notifications:activate")?.({}, { sessionId: 7 });
    listeners.get("zli:notifications:activate")?.({}, null);
    expect(activated).toEqual([{ sessionId: "s1" }]);
    unsubscribe();
    expect(listeners.has("zli:notifications:activate")).toBe(false);

    const connectors: unknown[] = [];
    api.notifications.onOpenConnector((event) => connectors.push(event));
    listeners.get("zli:connectors:open")?.({}, { connectorId: "github" });
    listeners.get("zli:connectors:open")?.({}, { connectorId: 3 });
    expect(connectors).toEqual([{ connectorId: "github" }]);
  });

  it("passes only valid reach questions and answers", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const request = {
      requestId: "00000000-0000-4000-8000-000000000001",
      agent: "Bob",
      project: "collect",
      target: { agent: "Kim", project: "web" },
    };
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        return channel === "zli:agents:reach-current" ? request : undefined;
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });

    expect(await api.agentReach.current()).toEqual(request);
    await api.agentReach.answer({ requestId: request.requestId, allow: true, extra: 1 } as never);
    await expect(api.agentReach.answer({ requestId: "nope", allow: true })).rejects.toThrow();
    expect(calls.at(-1)).toEqual({
      channel: "zli:agents:reach-answer",
      payload: { requestId: request.requestId, allow: true },
    });

    const seen: unknown[] = [];
    api.agentReach.onRequest((value) => seen.push(value));
    listeners.get("zli:agents:reach-request")?.({}, request);
    listeners.get("zli:agents:reach-request")?.({}, { requestId: "bad" });
    listeners.get("zli:agents:reach-request")?.({}, null);
    expect(seen).toEqual([request, undefined]);
  });

  it("passes only valid warnings and answers", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const warning = {
      requestId: "00000000-0000-4000-8000-000000000001",
      tone: "caution",
      title: "Quit ZLI?",
      message: "An agent is still working.",
      confirmLabel: "Quit anyway",
    };
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        return channel === "zli:warnings:current" ? warning : undefined;
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });
    expect(await api.warnings.current()).toEqual(warning);
    await api.warnings.shown(warning.requestId);
    expect(calls.at(-1)).toEqual({ channel: "zli:warnings:shown", payload: { requestId: warning.requestId } });
    await api.warnings.answer({ requestId: warning.requestId, confirmed: true });
    expect(calls.at(-1)?.channel).toBe("zli:warnings:answer");
    await expect(api.warnings.answer({ requestId: "nope", confirmed: true })).rejects.toThrow();

    const seen: unknown[] = [];
    api.warnings.onRequest((value) => seen.push(value));
    listeners.get("zli:warnings:request")?.({}, warning);
    listeners.get("zli:warnings:request")?.({}, { ...warning, tone: "loud" });
    listeners.get("zli:warnings:request")?.({}, null);
    expect(seen).toEqual([warning, undefined]);
  });

  it("validates update status from main and sends only a boolean auto-install setting", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const status = {
      state: { status: "ready", version: "0.2.0", notes: "Faster startup" },
      currentVersion: "0.1.9",
      autoInstall: true,
      channel: "stable",
    };
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === "zli:updates:install") return true;
        if (channel === "zli:updates:whats-new") return { version: "0.2.0", releaseUrl: "not a url" };
        return status;
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });

    expect(await api.updates.getStatus()).toEqual(status);
    await api.updates.setAutoInstall("yes" as never);
    expect(await api.updates.quitAndInstall()).toBe(true);
    expect(await api.updates.whatsNew()).toBeUndefined();
    expect(calls.map((call) => call.channel)).toEqual([
      "zli:updates:get-status",
      "zli:updates:set-auto-install",
      "zli:updates:install",
      "zli:updates:whats-new",
    ]);
    expect(calls[1]?.payload).toEqual({ autoInstall: false });

    const received: unknown[] = [];
    const unsubscribe = api.updates.onStatus((next) => received.push(next));
    listeners.get("zli:updates:status")?.(
      {},
      { ...status, state: { status: "downloading", version: "0.2.0", percent: 40 } },
    );
    listeners.get("zli:updates:status")?.({}, { state: { status: "exploded" } });
    expect(received).toHaveLength(1);
    unsubscribe();
    expect(listeners.has("zli:updates:status")).toBe(false);
  });

  it("validates phone access status from main and sends only checked input", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const status = {
      enabled: true,
      state: "listening",
      hosts: ["192.168.1.20"],
      port: 47321,
      devices: [
        {
          deviceId: "d1",
          name: "Pixel 9",
          pairedAt: "2026-01-02T03:04:05.000Z",
          connected: true,
          push: false,
          lastRoute: "relay",
        },
      ],
      previewTunnel: true,
      otherMachines: false,
      relay: { available: true, enabled: true, state: "online", remoteTerminalInput: false },
      pairingRequest: { id: "req-1", deviceName: "Pixel 9", code: "042917", expiresAt: "2026-01-02T03:06:05.000Z" },
    };
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        return status;
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });

    expect(await api.mobileAccess.getStatus()).toEqual(status);
    await api.mobileAccess.setEnabled("yes" as never);
    await api.mobileAccess.startPairing();
    await api.mobileAccess.revoke("d1");
    await api.mobileAccess.setRelayEnabled("yes" as never);
    await api.mobileAccess.setRelayEnabled(true);
    await api.mobileAccess.setRemoteTerminalInput(1 as never);
    await api.mobileAccess.retryRelay();
    await api.mobileAccess.respondToPairing("req-1", true);
    await api.mobileAccess.respondToPairing("req-1", "yes" as never);
    await api.mobileAccess.respondToPairing(7 as never, true);
    expect(calls).toEqual([
      { channel: "zli:remote:get-status", payload: undefined },
      { channel: "zli:remote:set-enabled", payload: { enabled: false } },
      { channel: "zli:remote:start-pairing", payload: undefined },
      { channel: "zli:remote:revoke", payload: { deviceId: "d1" } },
      { channel: "zli:remote:set-relay-enabled", payload: { enabled: false } },
      { channel: "zli:remote:set-relay-enabled", payload: { enabled: true } },
      { channel: "zli:remote:set-remote-terminal-input", payload: { enabled: false } },
      { channel: "zli:remote:retry-relay", payload: undefined },
      { channel: "zli:remote:respond-to-pairing", payload: { id: "req-1", allow: true } },
      { channel: "zli:remote:respond-to-pairing", payload: { id: "req-1", allow: false } },
      { channel: "zli:remote:respond-to-pairing", payload: { id: "7", allow: true } },
    ]);

    const received: unknown[] = [];
    const unsubscribe = api.mobileAccess.onStatus((next) => received.push(next));
    listeners.get("zli:remote:status")?.({}, { ...status, enabled: false, state: "off" });
    listeners.get("zli:remote:status")?.({}, { enabled: "maybe" });
    expect(received).toHaveLength(1);
    unsubscribe();
    expect(listeners.has("zli:remote:status")).toBe(false);
  });

  it("hides native browser views through a dedicated channel", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        return undefined;
      },
      on: () => () => undefined,
    });

    await api.browser.hide();

    expect(calls).toEqual([{ channel: "zli:browser:hide", payload: undefined }]);
  });

  it("sets device viewports and delivers valid reveal events", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const browserTabId = "00000000-0000-4000-8000-000000000010";
    const worktreeId = "00000000-0000-4000-8000-000000000011";
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        return {
          browserTabId,
          profileId: "00000000-0000-4000-8000-000000000002",
          worktreeId,
          url: "about:blank",
          title: "",
          active: true,
          status: "idle",
        };
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });

    const viewport = { preset: "iphone-15", width: 393, height: 852, deviceScaleFactor: 3, mobile: true };
    await api.browser.setViewport(browserTabId, viewport);
    await api.browser.setViewport(browserTabId, null);
    expect(calls).toEqual([
      { channel: "zli:browser:set-viewport", payload: { browserTabId, viewport } },
      { channel: "zli:browser:set-viewport", payload: { browserTabId, viewport: null } },
    ]);

    const reveals: unknown[] = [];
    const unsubscribe = api.browser.onReveal((event) => reveals.push(event));
    listeners.get("zli:browser:reveal")?.({}, { browserTabId, worktreeId });
    listeners.get("zli:browser:reveal")?.({}, { browserTabId: "not-a-tab" });
    expect(reveals).toEqual([{ browserTabId, worktreeId }]);
    unsubscribe();
    expect(listeners.has("zli:browser:reveal")).toBe(false);
  });
});

describe("preload mobile API", () => {
  it("validates device ids before invoking main and passes valid stream events through", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        return channel === "zli:mobile:stream-start" ? { deviceId: "ios:1", mode: "stills", width: 0, height: 0 } : {};
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });
    expect(await api.mobile.startStream("ios:1")).toEqual({ deviceId: "ios:1", mode: "stills", width: 0, height: 0 });
    expect(calls).toEqual([{ channel: "zli:mobile:stream-start", payload: { deviceId: "ios:1" } }]);
    await expect(api.mobile.takeOver("")).rejects.toThrow();
    await expect(
      api.mobile.input({ deviceId: "ios:1", type: "touch", action: "down", x: -5, y: 0 } as never),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);

    const events: unknown[] = [];
    api.mobile.onStream((event) => events.push(event));
    const emit = listeners.get("zli:mobile:stream");
    const frame = { type: "frame", deviceId: "android:1", key: true, timestamp: 1, data: new Uint8Array([0, 0, 1]) };
    emit?.(undefined, frame);
    emit?.(undefined, { type: "frame", deviceId: "android:1", key: true, timestamp: 1, data: "not bytes" });
    emit?.(undefined, { type: "ended", deviceId: "android:1", reason: "The panel stopped showing this device." });
    expect(events).toEqual([
      frame,
      { type: "ended", deviceId: "android:1", reason: "The panel stopped showing this device." },
    ]);
  });

  it("validates Open URL, Logs, and Launch before invoking main and parses their answers", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === "zli:mobile:open-url") return { reversedPort: 8081 };
        if (channel === "zli:mobile:logs") return ["I/zli: ready"];
        return { accepted: true };
      },
      on: () => () => undefined,
    });
    expect(await api.mobile.openUrl("android:1", "exp://localhost:8081")).toEqual({ reversedPort: 8081 });
    expect(await api.mobile.logs("android:1", { filter: "zli", lines: 50 })).toEqual(["I/zli: ready"]);
    await api.mobile.launch("android:1", "com.example.app", { stop: true });
    expect(calls).toEqual([
      { channel: "zli:mobile:open-url", payload: { deviceId: "android:1", url: "exp://localhost:8081" } },
      { channel: "zli:mobile:logs", payload: { deviceId: "android:1", filter: "zli", lines: 50 } },
      { channel: "zli:mobile:launch", payload: { deviceId: "android:1", appId: "com.example.app", stop: true } },
    ]);

    await expect(api.mobile.openUrl("android:1", "")).rejects.toThrow();
    await expect(api.mobile.logs("android:1", { lines: 0 })).rejects.toThrow();
    await expect(api.mobile.logs("android:1", { appId: "a b" })).rejects.toThrow();
    await expect(api.mobile.launch("android:1", "com.example; reboot")).rejects.toThrow();
    expect(calls).toHaveLength(3);
  });

  it("validates Wi-Fi pairing and connect requests before invoking main and parses their answers", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === "zli:mobile:wifi-disconnect") return { accepted: true };
        return { connected: true, deviceId: "android:192.168.1.20:39457", message: "Connected to Pixel 8." };
      },
      on: () => () => undefined,
    });
    const pair = { host: "192.168.1.20", pairPort: 37_123, code: "123456" };
    expect(await api.mobile.pairWifi(pair)).toMatchObject({ connected: true });
    await api.mobile.connectWifi({ host: "192.168.1.20", port: 39_457 });
    await api.mobile.disconnectWifi("android:192.168.1.20:39457");
    expect(calls).toEqual([
      { channel: "zli:mobile:wifi-pair", payload: pair },
      { channel: "zli:mobile:wifi-connect", payload: { host: "192.168.1.20", port: 39_457 } },
      { channel: "zli:mobile:wifi-disconnect", payload: { deviceId: "android:192.168.1.20:39457" } },
    ]);

    await expect(api.mobile.pairWifi({ ...pair, code: "12345" })).rejects.toThrow();
    await expect(api.mobile.pairWifi({ ...pair, host: "-s" })).rejects.toThrow();
    await expect(api.mobile.connectWifi({ host: "192.168.1.20", port: 70_000 })).rejects.toThrow();
    await expect(api.mobile.disconnectWifi("")).rejects.toThrow();
    expect(calls).toHaveLength(3);
  });

  it("validates virtual device names and images before invoking main and parses the device list", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const list = {
      avdmanager: true,
      avds: [{ name: "Pixel_9", displayName: "Pixel 9", systemImage: "system-images;android-35;google_apis;x86_64" }],
      systemImages: ["system-images;android-35;google_apis;x86_64"],
      deviceProfiles: [{ id: "pixel_7", name: "Pixel 7" }],
      defaultDeviceProfile: "pixel_7",
    };
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        return channel === "zli:mobile:avd-delete" ? { ...list, avds: [] } : list;
      },
      on: () => () => undefined,
    });
    expect(await api.mobile.listAvds()).toEqual(list);
    const image = "system-images;android-35;google_apis;x86_64";
    expect(await api.mobile.createAvd({ name: "Pixel_9", systemImage: image, device: "pixel_7" })).toEqual(list);
    expect((await api.mobile.deleteAvd("Pixel_9")).avds).toEqual([]);
    expect(calls).toEqual([
      { channel: "zli:mobile:avd-list", payload: undefined },
      { channel: "zli:mobile:avd-create", payload: { name: "Pixel_9", systemImage: image, device: "pixel_7" } },
      { channel: "zli:mobile:avd-delete", payload: { name: "Pixel_9" } },
    ]);

    await expect(api.mobile.createAvd({ name: "Pixel 9", systemImage: image })).rejects.toThrow();
    await expect(api.mobile.createAvd({ name: "Pixel_9", systemImage: "android-35" })).rejects.toThrow();
    await expect(api.mobile.deleteAvd("../Pixel_9")).rejects.toThrow();
    expect(calls).toHaveLength(3);
  });

  it("validates simulator requests before invoking main and parses the catalog", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const catalog = {
      simctl: true,
      deviceTypes: [{ id: "com.apple.CoreSimulator.SimDeviceType.iPhone-16", name: "iPhone 16", family: "iPhone" }],
      runtimes: [
        {
          id: "com.apple.CoreSimulator.SimRuntime.iOS-18-2",
          name: "iOS 18.2",
          version: "18.2",
          deviceTypeIds: ["com.apple.CoreSimulator.SimDeviceType.iPhone-16"],
        },
      ],
    };
    const udid = "5A3F2C1D-1111-4222-8333-944455556666";
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === "zli:mobile:sim-create") return { deviceId: `ios:${udid}`, name: "iPhone 16" };
        return channel === "zli:mobile:sim-list" ? catalog : { accepted: true };
      },
      on: () => () => undefined,
    });
    const input = {
      name: "iPhone 16",
      deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
      runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-2",
    };
    expect(await api.mobile.listSimulators()).toEqual(catalog);
    expect(await api.mobile.createSimulator(input)).toEqual({ deviceId: `ios:${udid}`, name: "iPhone 16" });
    await api.mobile.deleteSimulator(udid);
    expect(calls).toEqual([
      { channel: "zli:mobile:sim-list", payload: undefined },
      { channel: "zli:mobile:sim-create", payload: input },
      { channel: "zli:mobile:sim-delete", payload: { udid } },
    ]);
    await expect(api.mobile.createSimulator({ ...input, name: "iPhone 16 " })).rejects.toThrow();
    await expect(api.mobile.createSimulator({ ...input, deviceTypeId: "iPhone-16" })).rejects.toThrow();
    await expect(api.mobile.deleteSimulator("../all")).rejects.toThrow();
    expect(calls).toHaveLength(3);
  });

  it("validates pop-out window requests and drops malformed pop-out events", async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const pixel = "android-avd:Pixel_8";
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === "zli:mobile:popout-close") return [];
        if (channel === "zli:mobile:popout-aspect") return { accepted: true };
        return [{ deviceId: pixel, pinned: channel === "zli:mobile:popout-pin" }];
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });
    expect(await api.mobile.popOut(pixel)).toEqual([{ deviceId: pixel, pinned: false }]);
    expect(await api.mobile.pinPopOut(pixel, true)).toEqual([{ deviceId: pixel, pinned: true }]);
    await api.mobile.setPopOutAspect({ deviceId: pixel, aspect: 0.47, extraWidth: 24, extraHeight: 96 });
    expect(await api.mobile.closePopOut(pixel)).toEqual([]);
    expect(await api.mobile.popOuts()).toEqual([{ deviceId: pixel, pinned: false }]);
    expect(calls).toEqual([
      { channel: "zli:mobile:popout-open", payload: { deviceId: pixel } },
      { channel: "zli:mobile:popout-pin", payload: { deviceId: pixel, pinned: true } },
      {
        channel: "zli:mobile:popout-aspect",
        payload: { deviceId: pixel, aspect: 0.47, extraWidth: 24, extraHeight: 96 },
      },
      { channel: "zli:mobile:popout-close", payload: { deviceId: pixel } },
      { channel: "zli:mobile:popout-list", payload: undefined },
    ]);
    await expect(api.mobile.popOut("")).rejects.toThrow();
    await expect(api.mobile.pinPopOut(pixel, "yes" as never)).rejects.toThrow();
    await expect(
      api.mobile.setPopOutAspect({ deviceId: pixel, aspect: -1, extraWidth: 0, extraHeight: 0 }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(5);

    const changes: unknown[] = [];
    api.mobile.onPopOuts((popOuts) => changes.push(popOuts));
    const emit = listeners.get("zli:mobile:popouts");
    emit?.(undefined, [{ deviceId: pixel, pinned: true }]);
    emit?.(undefined, [{ deviceId: pixel }]);
    expect(changes).toEqual([[{ deviceId: pixel, pinned: true }]]);
  });
});

describe("preload mobile dev API", () => {
  it("sends only a proposal id, and parses proposals from main and its events", async () => {
    const proposal = {
      proposalId: "00000000-0000-4000-8000-000000000001",
      worktreeId: "wt-1",
      source: "agent",
      sourceLabel: "Proposed by the agent in app",
      title: "Install packages",
      reason: "",
      action: { kind: "command", program: "npm", args: ["install"], cwd: "." },
      state: "pending",
      createdAt: "2026-01-02T03:04:05.000Z",
    };
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const listeners = new Map<string, (event: unknown, value: unknown) => void>();
    const api = createPreloadApi({
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === "zli:mobile:proposals:list") return [proposal];
        if (channel === "zli:mobile:proposals:accept") return { ...proposal, state: "started", terminalId: "t-1" };
        return { ...proposal, state: "bogus" };
      },
      on: (channel, listener) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    });
    expect(await api.mobile.dev.proposals.list("wt-1")).toEqual([proposal]);
    expect((await api.mobile.dev.proposals.accept(proposal.proposalId)).state).toBe("started");
    await expect(api.mobile.dev.proposals.dismiss(proposal.proposalId)).rejects.toThrow();
    await expect(api.mobile.dev.proposals.accept("not-an-id")).rejects.toThrow();
    expect(calls).toEqual([
      { channel: "zli:mobile:proposals:list", payload: { worktreeId: "wt-1" } },
      { channel: "zli:mobile:proposals:accept", payload: { proposalId: proposal.proposalId } },
      { channel: "zli:mobile:proposals:dismiss", payload: { proposalId: proposal.proposalId } },
    ]);
    const seen: unknown[] = [];
    api.mobile.dev.proposals.onChange((list) => seen.push(list));
    listeners.get("zli:mobile:proposals")?.({}, [proposal]);
    listeners.get("zli:mobile:proposals")?.({}, [
      { ...proposal, action: { kind: "command", program: "rm", args: [] } },
    ]);
    expect(seen).toEqual([[proposal]]);
  });
});
