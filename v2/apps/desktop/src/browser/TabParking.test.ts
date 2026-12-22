import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import type { BrowserAutomation, BrowserNetworkRequest } from "./BrowserAutomation.js";
import { createBrowserControlActions } from "./BrowserControlActions.js";
import { BrowserManager, type BrowserViewLike } from "./BrowserManager.js";
import { worktreeBusy } from "./TabParking.js";
import { PARK_CHECK_SCRIPT } from "./tabParkingScripts.js";

const worktreeId = "00000000-0000-4000-8000-000000000001";
const profileId = "00000000-0000-4000-8000-000000000002";
const HOUR = 60 * 60_000;

type Page = ReturnType<typeof fakePage>;

function fakePage() {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const emit = (event: string, ...args: unknown[]) => {
    for (const listener of listeners.get(event) ?? []) listener(...args);
  };
  const page = {
    /** What the check script answers in each frame. */
    frames: [[]] as unknown[],
    history: [] as { url: string; title: string }[],
    restored: undefined as unknown,
    ran: [] as string[],
    zoom: 1,
    typed: false,
    audible: false,
    devTools: false,
    refusesToClose: false,
    destroyed: false,
    visible: false,
    network: [] as BrowserNetworkRequest[],
    activity: { busy: false, lastUsedAt: 0 },
    emit,
  };
  const contents = {
    getURL: () => page.history.at(-1)?.url ?? "",
    getTitle: () => "Example",
    loadURL: async (url: string) => {
      page.history.push({ url, title: "Example" });
      emit("did-stop-loading");
    },
    canGoBack: () => page.history.length > 1,
    canGoForward: () => false,
    goBack: () => page.ran.push("back"),
    goForward: () => undefined,
    reload: () => undefined,
    reloadIgnoringCache: () => undefined,
    stop: () => undefined,
    isLoading: () => false,
    isDestroyed: () => page.destroyed,
    isCurrentlyAudible: () => page.audible,
    isBeingCaptured: () => false,
    isDevToolsOpened: () => page.devTools,
    getZoomFactor: () => page.zoom,
    setZoomFactor: (factor: number) => {
      page.zoom = factor;
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    mainFrame: {
      get framesInSubtree() {
        return page.frames.map((answer) => ({
          executeJavaScript: async (code: string) => {
            expect(code).toBe(PARK_CHECK_SCRIPT);
            return answer;
          },
        }));
      },
    },
    executeJavaScript: async (code: string) => page.ran.push(code),
    navigationHistory: {
      getAllEntries: () => page.history,
      getActiveIndex: () => page.history.length - 1,
      restore: async (options: { entries: { url: string; title: string }[]; index: number }) => {
        page.restored = options;
        page.history = [...options.entries];
        emit("did-start-navigation");
        emit("did-stop-loading");
      },
    },
    close: () => {
      if (page.refusesToClose) return emit("will-prevent-unload");
      page.destroyed = true;
      emit("destroyed");
    },
  };
  return { ...page, page, contents };
}

function setup(options: { inUse?: () => boolean; serverAnswers?: () => Promise<boolean> } = {}) {
  const pages: Page["page"][] = [];
  const emulated: unknown[] = [];
  let children = 0;
  let clock = HOUR;
  let sweep: () => void = () => undefined;
  const manager = new BrowserManager(
    {
      create: () => {
        const { page, contents } = fakePage();
        pages.push(page);
        return {
          webContents: contents,
          setBounds: () => undefined,
          setVisible: (visible) => {
            page.visible = visible;
          },
        } satisfies BrowserViewLike;
      },
    },
    { addChildView: () => (children += 1), removeChildView: () => (children -= 1) },
    {
      automationFactory: () => {
        const page = pages.at(-1);
        const automation = {
          start: async () => undefined,
          dispose: () => undefined,
          emulate: async (emulation: unknown) => emulated.push(emulation),
          networkRequests: () => page?.network ?? [],
          consoleMessages: () => [],
          snapshot: async () => ({ url: page?.history.at(-1)?.url }),
          get activity() {
            return page?.activity;
          },
        } as unknown as BrowserAutomation;
        return { cdp: {} as never, automation, designMode: {} as never };
      },
      parking: {
        inUse: options.inUse ?? (() => false),
        now: () => clock,
        ...(options.serverAnswers ? { serverAnswers: options.serverAnswers } : {}),
        every: (_milliseconds, run) => {
          sweep = run;
        },
      },
    },
  );
  /** Lets `minutes` pass with a sweep before and after, and waits for the last one. */
  const idle = async (minutes: number) => {
    sweep();
    await new Promise((resolve) => setTimeout(resolve, 5));
    clock += minutes * 60_000;
    sweep();
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { manager, pages, emulated, idle, children: () => children };
}

async function hiddenTab(options?: Parameters<typeof setup>[0], url = "https://example.com/") {
  const context = setup(options);
  const tab = await context.manager.create({ worktreeId, profileId, url });
  const page = context.pages[0];
  if (!page) throw new Error("No page");
  return { ...context, tab, page };
}

describe("parking browser tabs", () => {
  it("lets go of a hidden tab's page after half an hour and keeps the tab", async () => {
    const { manager, page, tab, idle, children } = await hiddenTab();
    await idle(29);
    expect(page.destroyed).toBe(false);
    await idle(2);
    expect(page.destroyed).toBe(true);
    expect(children()).toBe(0);
    expect(manager.list(worktreeId)).toEqual([tab]);
  });

  it("never lets go of the tab on screen", async () => {
    const { manager, page, tab, idle } = await hiddenTab();
    await manager.activate(tab.browserTabId);
    await idle(120);
    expect(page.destroyed).toBe(false);
    manager.hide();
    await idle(31);
    expect(page.destroyed).toBe(true);
  });

  it("brings back history, zoom, scroll position, and device size when the tab is shown", async () => {
    const { manager, pages, page, tab, idle, emulated } = await hiddenTab();
    await manager.navigate({ browserTabId: tab.browserTabId, url: "https://example.com/two" });
    await manager.setViewport(tab.browserTabId, { width: 390, height: 844, mobile: true });
    page.zoom = 1.25;
    page.frames = [[{ path: [], x: 0, y: 900 }]];
    emulated.length = 0;
    await idle(31);

    const shown = await manager.activate(tab.browserTabId);
    const back = pages[1];
    expect(shown).toMatchObject({ url: "https://example.com/two", active: true, viewport: { width: 390 } });
    expect(back?.restored).toMatchObject({
      index: 1,
      entries: [{ url: "https://example.com/" }, { url: "https://example.com/two" }],
    });
    expect(back?.visible).toBe(true);
    expect(back?.zoom).toBe(1.25);
    expect(back?.ran.join()).toContain('"y":900');
    expect(emulated).toEqual([expect.objectContaining({ width: 390, mobile: true })]);
  });

  it("gives an agent the page back before its command runs, once for commands that arrive together", async () => {
    const { manager, pages, tab, idle } = await hiddenTab();
    await manager.navigate({ browserTabId: tab.browserTabId, url: "https://example.com/two" });
    await idle(31);
    const run = createBrowserControlActions({
      manager: () => manager,
      worktrees: () => [{ worktreeId, path: "/work", status: "ready" }],
      reveal: () => undefined,
    });
    const [snapshot] = await Promise.all([run("snapshot", { worktreeId }), run("back", { worktreeId })]);
    expect(snapshot).toMatchObject({ url: "https://example.com/two" });
    expect(pages).toHaveLength(2);
    expect(pages[1]?.ran).toContain("back");
  });

  it.each<[string, (page: Page["page"]) => void]>([
    ["a frame holds form data", (page) => (page.frames = [[], "keep"])],
    ["a frame gives no answer", (page) => (page.frames = [undefined])],
    ["sound is playing", (page) => (page.audible = true)],
    ["DevTools is open", (page) => (page.devTools = true)],
    ["a command runs or a phone watches", (page) => (page.activity = { busy: true, lastUsedAt: 0 })],
    ["an agent used it a minute ago", (page) => (page.activity = { busy: false, lastUsedAt: HOUR + 30 * 60_000 })],
    ["someone typed in it", (page) => page.emit("before-input-event", {}, { type: "keyDown", key: "a" })],
    ["an upload is running", (page) => (page.network = [{ method: "PUT", url: "https://example.com/file" }])],
    [
      "it shows the answer to a form",
      (page) => (page.network = [{ method: "POST", url: "https://example.com/", type: "Document", status: 200 }]),
    ],
    ["the page asks not to be left", (page) => (page.refusesToClose = true)],
  ])("keeps a tab when %s", async (_reason, change) => {
    const { page, idle } = await hiddenTab();
    change(page);
    await idle(31);
    expect(page.destroyed).toBe(false);
  });

  it("keeps the tabs of a worktree in use, and pages whose own server has stopped", async () => {
    const busy = await hiddenTab({ inUse: () => true });
    await busy.idle(31);
    expect(busy.page.destroyed).toBe(false);
    const stopped = await hiddenTab({ serverAnswers: async () => false }, "http://localhost:5173/");
    await stopped.idle(31);
    expect(stopped.page.destroyed).toBe(false);
    const running = await hiddenTab({ serverAnswers: async () => true }, "http://localhost:5173/");
    await running.idle(31);
    expect(running.page.destroyed).toBe(true);
  });

  it("closes a parked tab", async () => {
    const { manager, tab, idle, children } = await hiddenTab();
    await idle(31);
    manager.close(tab.browserTabId);
    expect(manager.list()).toEqual([]);
    expect(children()).toBe(0);
  });
});

describe("worktreeBusy", () => {
  const projection = (parts: Record<string, unknown>) =>
    ({ threads: [], terminals: [], ...parts }) as unknown as RuntimeProjection;

  it("sees working chats, agent terminals, jobs, take-overs, and a buddy's own chat", () => {
    expect(worktreeBusy(undefined, worktreeId)).toBe(true);
    expect(worktreeBusy(projection({}), worktreeId)).toBe(false);
    expect(worktreeBusy(projection({ threads: [{ worktreeId, status: "waiting" }] }), worktreeId)).toBe(true);
    expect(worktreeBusy(projection({ threads: [{ worktreeId, status: "idle" }] }), worktreeId)).toBe(false);
    const terminal = { worktreeId, kind: "agent", status: "running" };
    expect(worktreeBusy(projection({ terminals: [{ ...terminal, activity: "working" }] }), worktreeId)).toBe(true);
    expect(worktreeBusy(projection({ terminals: [{ ...terminal, activity: "idle" }] }), worktreeId)).toBe(false);
    const takeover = { worktreeId, status: "needs_you", needs: { kind: "takeover" } };
    expect(worktreeBusy(projection({ tasks: [takeover] }), worktreeId)).toBe(true);
    const buddy = { home: { worktreeId }, chatThreadId: "chat" };
    const chat = { threadId: "chat", worktreeId: "other", status: "working" };
    expect(worktreeBusy(projection({ buddies: [buddy], threads: [chat] }), worktreeId)).toBe(true);
  });
});
