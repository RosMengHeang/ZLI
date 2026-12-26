import { describe, expect, it } from "vitest";
import { AgentNotifier, type NotifierHost } from "./AgentNotifier.js";
import type { AlertProjection } from "./agentAlerts.js";
import type { NotificationSettings } from "./notificationSettings.js";

const worktreeId = "00000000-0000-4000-8000-000000000101";

function projection(status: string, requests: string[] = []): AlertProjection {
  return {
    worktrees: [{ worktreeId, projectId: "p", path: "/repo", branch: "main", status: "ready" }],
    threads: [
      {
        threadId: "t1",
        sessionId: "s1",
        worktreeId,
        provider: "codex",
        status,
        capabilities: {},
        activeTurnId: "turn-1",
      },
    ],
    terminals: [],
    requests: requests.map((requestId) => ({ requestId, threadId: "t1", kind: "approval", payload: {} })),
  } as unknown as AlertProjection;
}

function setup(initial: Partial<NotificationSettings> = {}) {
  const settings: NotificationSettings = { enabled: true, sound: true, tone: "chime", volume: 70, ...initial };
  const shown: { title: string; silent: boolean; click(): void }[] = [];
  const badges: number[] = [];
  const flashes: boolean[] = [];
  const activated: string[] = [];
  const connectors: string[] = [];
  const focusedWindow: boolean[] = [];
  const remoteShown: [string, string | undefined][] = [];
  let focused = false;
  const host: NotifierHost = {
    show: (notification, onClick) =>
      shown.push({ title: notification.title, silent: notification.silent, click: onClick }),
    setBadgeCount: (count) => badges.push(count),
    flashFrame: (flash) => flashes.push(flash),
    isFocused: () => focused,
    activate: (sessionId) => activated.push(sessionId),
    openConnector: (connectorId) => connectors.push(connectorId),
    activateRemote: (machineId, threadId) => remoteShown.push([machineId, threadId]),
    focusWindow: () => focusedWindow.push(true),
  };
  const notifier = new AgentNotifier(host, () => settings);
  return {
    notifier,
    settings,
    shown,
    badges,
    flashes,
    activated,
    connectors,
    focusedWindow,
    remoteShown,
    focus: (value: boolean) => {
      focused = value;
    },
  };
}

describe("AgentNotifier", () => {
  it("is silent for the first projection and notifies once per transition", () => {
    const { notifier, shown } = setup();
    notifier.update(projection("working"));
    expect(shown).toEqual([]);
    notifier.update(projection("idle"));
    notifier.update(projection("idle"));
    expect(shown.map((entry) => entry.title)).toEqual(["Codex finished"]);
  });

  it("does not repeat a transition it already announced", () => {
    const { notifier, shown } = setup();
    notifier.update(projection("working"));
    notifier.update(projection("idle"));
    notifier.update(projection("working"));
    notifier.update(projection("idle"));
    expect(shown).toHaveLength(1);
  });

  it("skips agents on screen while the window is focused", () => {
    const { notifier, shown, focus } = setup();
    focus(true);
    notifier.setViewing(["s1"]);
    notifier.update(projection("working"));
    notifier.update(projection("idle"));
    expect(shown).toEqual([]);

    notifier.setViewing([]);
    notifier.update(projection("working", ["r1"]));
    expect(shown.map((entry) => entry.title)).toEqual(["Codex needs approval"]);
  });

  it("skips a buddy's request while its conversation is open, and opens that conversation from any other", () => {
    const { notifier, shown, activated, focus } = setup();
    const buddy = (status: string, requests: string[] = []) =>
      ({
        ...projection(status, requests),
        buddies: [{ buddyId: "pip", name: "Pip", chatThreadId: "t1" }],
      }) as unknown as AlertProjection;
    focus(true);
    notifier.setViewing(["buddies:pip"]);
    notifier.update(buddy("working"));
    notifier.update(buddy("waiting", ["r1"]));
    expect(shown).toEqual([]);

    notifier.setViewing(["buddies:group:g1"]);
    notifier.update(buddy("waiting", ["r1", "r2"]));
    notifier.update(buddy("waiting", ["r1", "r2"]));
    expect(shown).toHaveLength(1);
    shown[0]?.click();
    expect(activated).toEqual(["buddies:pip"]);
  });

  it("notifies on screen agents when the window is in the background", () => {
    const { notifier, shown } = setup();
    notifier.setViewing(["s1"]);
    notifier.update(projection("working"));
    notifier.update(projection("idle"));
    expect(shown).toHaveLength(1);
  });

  it("tells about an agent on another machine, and opens that chat when clicked", () => {
    const { notifier, shown, remoteShown } = setup();
    notifier.updateRemote("m1", "build-box", projection("working"));
    expect(shown).toEqual([]);
    notifier.updateRemote("m1", "build-box", projection("idle"));
    notifier.updateRemote("m1", "build-box", projection("idle"));
    expect(shown.map((entry) => entry.title)).toEqual(["Codex finished"]);
    shown[0]?.click();
    expect(remoteShown).toEqual([["m1", "t1"]]);
  });

  it("skips a remote chat only while its machine is in front and the chat is on screen", () => {
    const { notifier, shown, focus } = setup();
    focus(true);
    notifier.setRemoteViewing("m1", ["s1"]);
    notifier.setFront("m1");
    notifier.updateRemote("m1", "build-box", projection("working"));
    notifier.updateRemote("m1", "build-box", projection("idle"));
    expect(shown).toEqual([]);

    notifier.setFront(undefined);
    notifier.updateRemote("m1", "build-box", projection("working", ["r1"]));
    expect(shown.map((entry) => entry.title)).toEqual(["Codex needs approval"]);
  });

  it("counts chats waiting on other machines, until the machine is gone", () => {
    const { notifier, badges } = setup();
    notifier.update(projection("idle"));
    notifier.updateRemote("m1", "build-box", projection("waiting", ["r1"]));
    expect(badges.at(-1)).toBe(1);
    notifier.forgetRemote("m1");
    expect(badges.at(-1)).toBe(0);
  });

  it("selects the session when a notification is clicked", () => {
    const { notifier, shown, activated } = setup();
    notifier.update(projection("working"));
    notifier.update(projection("idle"));
    shown[0]?.click();
    expect(activated).toEqual(["s1"]);
  });

  it("shows an agent's connect request even with focus, and opens the connector when clicked", () => {
    const { notifier, shown, connectors, focus } = setup();
    focus(true);
    notifier.connectorRequest({ title: "app", body: "Codex asks to connect GitHub.", connectorId: "github" });
    expect(shown.map((entry) => entry.title)).toEqual(["app"]);
    shown[0]?.click();
    expect(connectors).toEqual(["github"]);

    const off = setup({ enabled: false });
    off.notifier.connectorRequest({ title: "app", body: "x", connectorId: "github" });
    expect(off.shown).toEqual([]);
  });

  it("raises a reach request only while the window is in the background", () => {
    const { notifier, shown, flashes, focusedWindow, focus } = setup();
    focus(true);
    notifier.reachRequest({ title: "app", body: "Bob wants to reach Kim in web." });
    expect(shown).toEqual([]);
    focus(false);
    notifier.reachRequest({ title: "app", body: "Bob wants to reach Kim in web." });
    expect(shown.map((entry) => entry.title)).toEqual(["app"]);
    expect(flashes).toEqual([true]);
    shown[0]?.click();
    expect(focusedWindow).toEqual([true]);
  });

  it("keeps the badge at the number of waiting agents and flashes for new requests in the background", () => {
    const { notifier, badges, flashes } = setup();
    notifier.update(projection("working"));
    notifier.update(projection("waiting", ["r1"]));
    notifier.update(projection("waiting", ["r1", "r2"]));
    notifier.update(projection("working"));
    expect(badges).toEqual([0, 1, 0]);
    expect(flashes).toEqual([true, true]);
    notifier.windowFocused();
    expect(flashes.at(-1)).toBe(false);
  });

  it("plays no sound when sound is off and does nothing when notifications are off", () => {
    const sound = setup({ sound: false });
    sound.notifier.update(projection("working"));
    sound.notifier.update(projection("idle"));
    expect(sound.shown[0]?.silent).toBe(true);

    const off = setup({ enabled: false });
    off.notifier.update(projection("working"));
    off.notifier.update(projection("waiting", ["r1"]));
    expect(off.shown).toEqual([]);
    expect(off.badges).toEqual([0]);
    expect(off.flashes).toEqual([]);
  });

  it("clears the badge when notifications are turned off and restores it when turned back on", () => {
    const { notifier, badges, settings } = setup();
    notifier.update(projection("waiting", ["r1"]));
    settings.enabled = false;
    notifier.settingsChanged();
    settings.enabled = true;
    notifier.settingsChanged();
    expect(badges).toEqual([1, 0, 1]);
  });
});
