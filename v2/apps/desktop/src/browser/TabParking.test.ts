import { runInNewContext } from "node:vm";

import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import type { BrowserAutomation } from "./BrowserAutomation.js";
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
    hangsOnClose: false,
    userAgent: "Desktop",
    /** Whether the page starts before anything can be sent to it. */
    startsAtOnce: false,
    pageMethod: undefined as string | undefined,
    sending: false,
    listenerCount: () => [...listeners.values()].reduce((count, all) => count + all.length, 0),
    destroyed: false,
    visible: false,
    activity: { busy: false, lastUsedAt: 0 },
    emit,
  };
  const contents = {
    getURL: () => page.history.at(-1)?.url ?? "",
    getTitle: () => "Example",
    loadURL: async (url: string) => {
      page.history.push({ url, title: "Example" });
      emit("did-navigate", {}, url);
      emit("did-stop-loading");
    },
    canGoBack: () => page.history.length > 1,
    canGoForward: () => false,
    goBack: () => page.ran.push("back"),
    goForward: () => undefined,
    reload: () => {
      page.ran.push(`reload as ${page.userAgent}`);
      emit("did-stop-loading");
    },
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
    removeListener: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((entry) => entry !== listener),
      );
    },
    getUserAgent: () => page.userAgent,
    setUserAgent: (userAgent: string) => {
      page.userAgent = userAgent;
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
        page.ran.push(`restore as ${page.userAgent}`);
        emit("did-start-navigation");
        if (!page.startsAtOnce) await new Promise((resolve) => setTimeout(resolve, 1));
        emit("did-navigate", {}, options.entries[options.index]?.url);
        emit("did-stop-loading");
      },
    },
    close: () => {
      if (page.hangsOnClose) return;
      if (page.refusesToClose) return emit("will-prevent-unload");
      page.destroyed = true;
      emit("destroyed");
    },
  };
  return { ...page, page, contents };
}

/** Another page in the same view, asked for in the ordinary way. */
function visit(page: Page["page"], url: string): void {
  page.pageMethod = "GET";
  page.emit("did-navigate", {}, url);
}

function setup(
  options: { inUse?: () => boolean; serverAnswers?: () => Promise<boolean>; startsAtOnce?: boolean } = {},
) {
  const contentsOf: object[] = [];
  let openSocket: () => void = () => undefined;
  const pages: Page["page"][] = [];
  const emulated: unknown[] = [];
  let children = 0;
  let clock = HOUR;
  let sweep: () => void = () => undefined;
  const manager = new BrowserManager(
    {
      create: () => {
        const { page, contents } = fakePage();
        page.startsAtOnce = options.startsAtOnce ?? false;
        pages.push(page);
        contentsOf.push(contents);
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
          fill: async () => undefined,
          press: async () => undefined,
          get pageMethod() {
            return page?.pageMethod;
          },
          get sending() {
            return page?.sending ?? false;
          },
          consoleMessages: () => [],
          snapshot: async () => ({ url: page?.history.at(-1)?.url }),
          get activity() {
            return page?.activity;
          },
        } as unknown as BrowserAutomation;
        return { cdp: {} as never, automation, designMode: {} as never };
      },
      sessionModule: {
        fromPartition: () => ({
          setPermissionRequestHandler: () => undefined,
          setPermissionCheckHandler: () => undefined,
          clearStorageData: async () => undefined,
          clearCache: async () => undefined,
          on: () => undefined,
          webRequest: {
            onBeforeRequest: (_filter, listener) => {
              openSocket = () => {
                const webContents = contentsOf.at(-1);
                listener(webContents ? { webContents } : {}, () => undefined);
              };
            },
          },
        }),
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
  return { manager, pages, emulated, idle, children: () => children, openSocket: () => openSocket() };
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
    page.pageMethod = "GET";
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
    const { manager, pages, page, tab, idle } = await hiddenTab();
    page.pageMethod = "GET";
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
    ["an upload is running", (page) => (page.sending = true)],
    ["it shows the answer to a form", (page) => (page.pageMethod = "POST")],
    ["nobody saw how its page was asked for", (page) => page.emit("did-navigate", {}, "https://example.com/two")],
    ["it has been to another address, as for a sign-in", (page) => visit(page, "https://login.example.net/")],
    ["the page asks not to be left", (page) => (page.refusesToClose = true)],
  ])("keeps a tab when %s", async (_reason, change) => {
    const { page, idle } = await hiddenTab();
    change(page);
    await idle(31);
    expect(page.destroyed).toBe(false);
  });

  it.each(["fill", "press"] as const)("keeps a tab after an agent's %s", async (command) => {
    const { manager, page, tab, idle } = await hiddenTab();
    if (command === "fill") await manager.fill(tab.browserTabId, { selector: "#name", value: "Ada" });
    else await manager.press(tab.browserTabId, { key: "a" });
    await idle(31);
    expect(page.destroyed).toBe(false);
    page.pageMethod = "GET";
    page.emit("did-navigate", {}, "https://example.com/saved");
    await idle(31);
    expect(page.destroyed).toBe(true);
  });

  it("keeps a page with a live connection, unless it comes from this computer", async () => {
    const remote = await hiddenTab();
    remote.openSocket();
    await remote.idle(31);
    expect(remote.page.destroyed).toBe(false);
    const local = await hiddenTab({ serverAnswers: async () => true }, "http://localhost:5173/");
    local.openSocket();
    await local.idle(31);
    expect(local.page.destroyed).toBe(true);
  });

  it("asks for a phone-size tab's page as the phone, and starts it again if it began without the screen", async () => {
    for (const startsAtOnce of [false, true]) {
      const { manager, pages, tab, idle } = await hiddenTab({ startsAtOnce });
      await manager.setViewport(tab.browserTabId, { width: 390, height: 844, mobile: true, preset: "iphone-15" });
      await idle(31);
      await manager.wake(tab.browserTabId);
      const ran = pages[1]?.ran.map((entry) => entry.replace(/ as .*iPhone.*/u, " as iPhone"));
      expect(ran).toEqual(startsAtOnce ? ["restore as iPhone", "reload as iPhone"] : ["restore as iPhone"]);
      expect(pages[1]?.userAgent).toBe("Desktop");
    }
  });

  it("does not bring back a tab closed while its page was leaving", async () => {
    const { manager, pages, page, tab, idle } = await hiddenTab();
    page.hangsOnClose = true;
    await idle(31);
    const waking = manager.wake(tab.browserTabId);
    manager.close(tab.browserTabId);
    page.emit("destroyed");
    await waking;
    expect(pages).toHaveLength(1);
  });

  it("answers a command while the page has not said whether it can be left", async () => {
    const { manager, page, tab, idle } = await hiddenTab();
    page.hangsOnClose = true;
    await idle(31);
    expect(await manager.snapshot(tab.browserTabId)).toMatchObject({ url: "https://example.com/" });
    expect(page.destroyed).toBe(false);
  });

  it("counts a command as use and leaves no listeners behind when the page refuses", async () => {
    const { manager, page, tab, idle } = await hiddenTab();
    page.refusesToClose = true;
    const before = page.listenerCount();
    await idle(31);
    await idle(11);
    expect(page.listenerCount()).toBe(before);
    page.refusesToClose = false;
    await manager.wake(tab.browserTabId);
    await idle(29);
    expect(page.destroyed).toBe(false);
    await idle(2);
    expect(page.destroyed).toBe(true);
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

describe("the page check", () => {
  class Element {}
  class Select extends Element {
    size = 0;
    multiple = false;
    constructor(
      readonly options: { defaultSelected: boolean; disabled?: boolean; parentElement?: object }[],
      readonly selectedIndex: number,
    ) {
      super();
    }
  }
  const check = (select: Select) =>
    runInNewContext(PARK_CHECK_SCRIPT, {
      HTMLMediaElement: class {},
      HTMLInputElement: class {},
      HTMLTextAreaElement: class {},
      HTMLSelectElement: Select,
      navigator: { userActivation: { hasBeenActive: false } },
      sessionStorage: { length: 0 },
      location: { protocol: "https:" },
      document: { querySelectorAll: () => [select], scrollingElement: null },
      window: {},
      top: {},
      scrollX: 0,
      scrollY: 0,
    }) as unknown;
  const option = (defaultSelected: boolean, disabled = false) => ({ defaultSelected, disabled, parentElement: {} });

  it("compares a choice with the one the page came with", () => {
    expect(check(new Select([option(false), option(true)], 1))).toHaveLength(0);
    expect(check(new Select([option(false), option(true)], 0))).toBe("keep");
    expect(check(new Select([option(false), option(false)], 0))).toHaveLength(0);
    expect(check(new Select([option(false, true), option(false)], 1))).toHaveLength(0);
    expect(check(new Select([option(false), option(false)], 1))).toBe("keep");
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
