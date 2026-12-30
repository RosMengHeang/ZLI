import {
  BROWSER_DEVICE_PRESETS,
  type BrowserTabProjection,
  type BrowserViewport,
  type ProjectProjection,
  type RuntimeProjection,
  type WorktreeProjection,
  worktreeDevServers,
} from "@zli-v2/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DevServerBar, devServerLabel, originOf } from "../devservers/DevServers.js";
import { SendToAgentButton, type SentNotice } from "../review/SendToAgentButton.js";
import type { OtherWorktrees } from "../review/sendToAgent.js";
import { useRuntime, useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import type { SessionMode } from "../sessions/sessions.js";
import { usePopupOver } from "../ui/anchoredPopup.js";
import { Button, cx, IconButton } from "../ui/Button.js";
import { useFullscreen } from "../ui/fullscreen.js";
import { Icon } from "../ui/Icon.js";
import { useUnderModal } from "../ui/openModals.js";
import { EmptyState } from "../ui/Pane.js";
import { Picker } from "../ui/Picker.js";
import { BrowserChromeHeader, type BrowserChromeOptions, SignedInSites, SiteTile } from "./BrowserChrome.js";
import { DesignPanel } from "./DesignPanel.js";
import {
  type DesignAnnotateMode,
  type DesignAnnotation,
  type DesignPickResult,
  designAnnotationReady,
  designAttachments,
  designMarks,
  designWorktreeContext,
  designWorktreeNote,
  formatDesignMessage,
  MAX_DESIGN_ANNOTATIONS,
  parseDesignImage,
  parseDesignInspection,
  parseDesignPickResult,
} from "./designMode.js";
import { type NativeViewPlace, takeNativeViewPlace } from "./nativeView.js";
import "./browser.css";

const DEFAULT_PROFILE_ID = "00000000-0000-4000-8000-000000000002";
const DEFAULT_DEVICE_ID = "iphone-15";
const CUSTOM_DEVICE = "custom";
/** How long a reveal waits for its tab to reach the projection before the pane falls back to normal restore. */
const REVEAL_WAIT_MS = 3_000;

export type BrowserReveal = { browserTabId: string; worktreeId: string; key: number };
/** A dev server address to show, from the topbar chip or the command palette. */
export type BrowserOpenRequest = { url: string; worktreeId: string; key: number };

type Props = {
  /** Names the worktree's branch in the header, for when several of the same task run side by side. */
  showBranch?: boolean | undefined;
  worktree: WorktreeProjection | undefined;
  /** True while app UI (dialogs, palette) must sit above the pane; the native view cannot be layered under DOM. */
  obscured?: boolean;
  /** A tab an agent opened that the pane should bring to the front once it belongs to this worktree. */
  reveal?: BrowserReveal | undefined;
  /** Called once the revealed tab is up, so it is not brought forward again the next time the pane opens. */
  onRevealed?: ((reveal: BrowserReveal) => void) | undefined;
  openRequest?: BrowserOpenRequest | undefined;
  onShowAgent?: ((sessionId: string, mode: SessionMode) => void) | undefined;
  /** Confirms annotations that went to an agent without the send dialog. */
  onNotice?: ((notice: SentNotice) => void) | undefined;
  /** Projects offered when there is no worktree, such as a folder without Git that was just added. */
  projects?: readonly ProjectProjection[] | undefined;
  /** Opens the project's own folder as its checkout so the browser has somewhere to keep tabs. */
  onOpenProject?: ((projectId: string) => Promise<void>) | undefined;
  /** Draws it as a browser window of its own: tabs on top, an address bar and a ⋯ menu. */
  chrome?: BrowserChromeOptions | undefined;
};

const selectBrowserTabs = (projection: RuntimeProjection | undefined) => projection?.browserTabs;
const selectDevServers = (projection: RuntimeProjection | undefined) => projection?.devServers;

/** The tab each worktree showed last, per desktop bridge, so a pane opened again shows it at once. */
const shownTabs = new WeakMap<object, Map<string, string>>();

function lastShownTab(
  bridge: object | undefined,
  worktreeId: string | undefined,
  tabs: readonly BrowserTabProjection[] | undefined,
): BrowserTabProjection | undefined {
  if (!bridge || !worktreeId) return undefined;
  const browserTabId = shownTabs.get(bridge)?.get(worktreeId);
  return tabs?.find((candidate) => candidate.browserTabId === browserTabId && candidate.worktreeId === worktreeId);
}

export function BrowserPane({
  worktree,
  obscured: obscuredByDialog = false,
  reveal,
  onRevealed,
  openRequest,
  onShowAgent,
  onNotice,
  projects = [],
  onOpenProject,
  chrome,
  showBranch = false,
}: Props) {
  const { bridge } = useRuntime();
  const browserTabs = useRuntimeSelector(selectBrowserTabs);
  const allDevServers = useRuntimeSelector(selectDevServers);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const popupOver = usePopupOver(surfaceRef);
  // Modals opened from inside the chat are not known to the shell.
  const underModal = useUnderModal(surfaceRef);
  const fullscreen = useFullscreen();
  const obscuredByApp = obscuredByDialog || popupOver || underModal;
  const urlInputRef = useRef<HTMLInputElement>(null);
  /** The person changed the address and has not opened it yet. */
  const [urlEdited, setUrlEdited] = useState(false);
  const urlEditedRef = useRef(false);
  const obscuredRef = useRef(obscuredByApp);
  // A tab the agent or a dev server asks for wins over the one shown last.
  const [seeded] = useState(() =>
    reveal?.worktreeId === worktree?.worktreeId || openRequest?.worktreeId === worktree?.worktreeId
      ? undefined
      : lastShownTab(bridge, worktree?.worktreeId, browserTabs),
  );
  const seededIdRef = useRef(seeded?.browserTabId);
  const [tab, setTab] = useState<BrowserTabProjection | undefined>(seeded);
  const [url, setUrlState] = useState(() => (!seeded || seeded.url === "about:blank" ? "" : seeded.url));
  const placeRef = useRef<NativeViewPlace | undefined>(undefined);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [annotating, setAnnotating] = useState(false);
  const [annotateMode, setAnnotateMode] = useState<DesignAnnotateMode>("select");
  const [inspecting, setInspecting] = useState(false);
  const [annotations, setAnnotations] = useState<DesignAnnotation[]>([]);
  const [sendingDesign, setSendingDesign] = useState(false);
  /** The running annotate session; a pick that resolves after it ended or moved to another tab is dropped. */
  const annotateRef = useRef<{ browserTabId: string } | undefined>(undefined);
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  const tabUrlRef = useRef<string | undefined>(undefined);
  const canDesign = typeof bridge?.browser.designPick === "function";
  // The window's ⋯ menu and its sites panel sit over the page. The page is a native view drawn over the DOM, so
  // it steps aside for them and a still picture of it holds its place.
  const [covered, setCovered] = useState(false);
  const [frozen, setFrozen] = useState<string>();
  const [sitesOpen, setSitesOpen] = useState(false);
  // The native view draws over the DOM, so it is hidden while the send menu or dialog is open.
  /** The app covers the page and its still picture is in place, so the native page can step aside. */
  const [appCovered, setAppCovered] = useState(false);
  const obscured = appCovered || fullscreen || sendingDesign || covered || sitesOpen;
  const worktreeId = worktree?.worktreeId;
  const showUrl = useCallback((value: string) => {
    urlEditedRef.current = false;
    setUrlEdited(false);
    setUrlState(value === "about:blank" ? "" : value);
  }, []);
  const editUrl = (value: string) => {
    urlEditedRef.current = true;
    setUrlEdited(true);
    setUrlState(value);
  };

  useEffect(() => {
    obscuredRef.current = obscured;
  }, [obscured]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the app covering or uncovering the page is news.
  useEffect(() => {
    if (!obscuredByApp) {
      setAppCovered(false);
      return;
    }
    let live = true;
    const browserTabId = tab?.browserTabId;
    // Take the picture while the page still shows, but never hold the cover back for long.
    const giveUp = setTimeout(() => live && setAppCovered(true), 250);
    void (async () => {
      if (bridge && browserTabId) {
        try {
          const shot = (await bridge.browser.screenshot({ browserTabId, format: "jpeg" })) as
            | { data?: string; mimeType?: string }
            | undefined;
          if (live && shot?.data) setFrozen(`data:${shot.mimeType ?? "image/jpeg"};base64,${shot.data}`);
        } catch {
          // No picture; the page area stays empty while covered.
        }
      }
      if (live) setAppCovered(true);
    })();
    return () => {
      live = false;
      clearTimeout(giveUp);
    };
  }, [obscuredByApp]);
  // A tab just closed stays in the projection until the runtime hears of it; it must not come back meanwhile.
  const [closedIds, setClosedIds] = useState<ReadonlySet<string>>(() => new Set());
  const worktreeTabs = useMemo(
    () =>
      browserTabs?.filter(
        (candidate) => candidate.worktreeId === worktreeId && !closedIds.has(candidate.browserTabId),
      ) ?? [],
    [browserTabs, worktreeId, closedIds],
  );
  const restoredTab = worktreeTabs.find((candidate) => candidate.active) ?? worktreeTabs[0];
  const [handledRevealKey, setHandledRevealKey] = useState<number>();
  const pendingReveal =
    reveal && reveal.key !== handledRevealKey && reveal.worktreeId === worktreeId ? reveal : undefined;
  const devServers = useMemo(() => worktreeDevServers(allDevServers, worktreeId), [allDevServers, worktreeId]);
  const [handledOpenKey, setHandledOpenKey] = useState<number>();
  const pendingOpen =
    openRequest && openRequest.key !== handledOpenKey && openRequest.worktreeId === worktreeId
      ? openRequest
      : undefined;

  // The worktree on screen, or null once the pane is gone. Opening a tab waits for its page to load, and by then
  // the pane may have closed or moved on; showing the native page would leave it stuck over the app.
  const shownWorktreeRef = useRef<string | null | undefined>(null);
  useEffect(() => {
    shownWorktreeRef.current = worktreeId;
    return () => {
      shownWorktreeRef.current = null;
    };
  }, [worktreeId]);
  const stillShown = useCallback(() => shownWorktreeRef.current === worktreeId, [worktreeId]);

  /** Shows a tab in the pane. Gives nothing back when the pane has closed or moved to another worktree. */
  const activateInSurface = useCallback(
    async (browserTabId: string) => {
      if (!bridge) throw new Error("The desktop bridge is unavailable.");
      if (!stillShown()) return undefined;
      if (surfaceRef.current) await bridge.browser.setBounds(browserTabId, measureBounds(surfaceRef.current));
      if (!stillShown()) return undefined;
      const active = await bridge.browser.activate(browserTabId);
      const place = placeRef.current;
      if (place && (obscuredRef.current || !place.leading())) place.settle();
      else if (!place && obscuredRef.current) await bridge.browser.hide();
      return active;
    },
    [bridge, stillShown],
  );

  const previousWorktreeId = useRef(worktreeId);
  useEffect(() => {
    if (previousWorktreeId.current === worktreeId) return;
    previousWorktreeId.current = worktreeId;
    // A tab still being restored for the last worktree is already on screen, before this pane shows it itself.
    placeRef.current?.want(undefined);
    placeRef.current?.settle();
    setTab(undefined);
    showUrl("");
    setError(undefined);
    setAnnotations([]);
    setSendingDesign(false);
  }, [showUrl, worktreeId]);

  useEffect(() => {
    if (!bridge || !worktreeId || !restoredTab || tab || pendingReveal || pendingOpen) return;
    let disposed = false;
    setBusy(true);
    setError(undefined);
    void bridge.browser
      .create({
        browserTabId: restoredTab.browserTabId,
        worktreeId: restoredTab.worktreeId,
        profileId: restoredTab.profileId,
        url: restoredTab.url,
      })
      .then((next) => activateInSurface(next.browserTabId))
      .then((next) => {
        if (disposed || !next) return;
        setTab(next);
        showUrl(next.url);
      })
      .catch((cause) => {
        if (!disposed)
          setError(cause instanceof Error ? cause.message : "The saved browser tab could not be restored.");
      })
      .finally(() => {
        if (!disposed) setBusy(false);
      });
    return () => {
      disposed = true;
    };
  }, [activateInSurface, bridge, pendingOpen, pendingReveal, restoredTab, showUrl, tab, worktreeId]);

  useEffect(() => {
    if (!bridge || !worktreeId || !tab) return;
    let worktrees = shownTabs.get(bridge);
    if (!worktrees) {
      worktrees = new Map();
      shownTabs.set(bridge, worktrees);
    }
    worktrees.set(worktreeId, tab.browserTabId);
  }, [bridge, worktreeId, tab]);

  useEffect(() => {
    if (!bridge) return;
    const place = takeNativeViewPlace(bridge);
    placeRef.current = place;
    return () => {
      if (placeRef.current === place) placeRef.current = undefined;
      place.release();
    };
  }, [bridge]);

  const visibleTabId = tab && !obscured ? tab.browserTabId : undefined;
  useEffect(() => {
    const place = placeRef.current;
    if (!bridge || !place) return;
    const surface = surfaceRef.current;
    if (!visibleTabId || !surface) {
      place.want(undefined);
      return;
    }
    let lastKey: string | undefined;
    let frame: number | undefined;
    const sync = () => {
      // Only the pane in front places the page; another pane's surface would pull it out from under it.
      if (!place.leading()) return;
      const bounds = measureBounds(surface);
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      if (key === lastKey) return;
      lastKey = key;
      void bridge.browser.setBounds(visibleTabId, bounds).catch(() => undefined);
    };
    // Coalesce layout shifts (notice bar, attention panel, sidebar collapse, resize, scroll) into one frame
    // without keeping an idle 60-120fps requestAnimationFrame loop running.
    const scheduleSync = () => {
      if (frame !== undefined) return;
      if (typeof window.requestAnimationFrame === "function") {
        frame = window.requestAnimationFrame(() => {
          frame = undefined;
          sync();
        });
      } else {
        sync();
      }
    };
    const show = () => {
      lastKey = undefined;
      sync();
      void bridge.browser.activate(visibleTabId).catch(() => {
        // The tab shown last can be gone from the desktop; restore it from the projection instead.
        if (seededIdRef.current !== visibleTabId) return;
        seededIdRef.current = undefined;
        setTab(undefined);
      });
    };
    place.want(show);
    const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(scheduleSync) : undefined;
    resizeObserver?.observe(surface);
    if (surface.parentElement) resizeObserver?.observe(surface.parentElement);
    resizeObserver?.observe(document.documentElement);
    const mutationObserver = typeof MutationObserver === "function" ? new MutationObserver(scheduleSync) : undefined;
    mutationObserver?.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden"],
    });
    window.addEventListener("resize", scheduleSync);
    window.addEventListener("scroll", scheduleSync, true);
    window.addEventListener("transitionend", scheduleSync, true);
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("scroll", scheduleSync, true);
      window.removeEventListener("transitionend", scheduleSync, true);
      place.want(undefined);
    };
  }, [bridge, visibleTabId]);

  const openUrl = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!bridge || !worktree || !url.trim()) return;
    const target = normalizeUrl(url);
    if (tab) {
      // The tab reports its own loading and its final address, so the bar stays free while the page loads.
      showUrl(target);
      await run((activeBridge, activeTab) => activeBridge.browser.navigate(activeTab.browserTabId, target));
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const next = await bridge.browser
        .create({ worktreeId: worktree.worktreeId, profileId: DEFAULT_PROFILE_ID, url: target })
        .then((created) => activateInSurface(created.browserTabId));
      if (!next || !stillShown()) return;
      setTab(next);
      showUrl(next.url);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The browser could not open this URL.");
    } finally {
      setBusy(false);
    }
  };

  // Tabs the projection has listed. A tab just opened here is not listed yet, and must not be dropped meanwhile.
  const listedRef = useRef(new Set<string>());
  useEffect(() => {
    for (const candidate of browserTabs ?? []) listedRef.current.add(candidate.browserTabId);
  }, [browserTabs]);
  useEffect(() => {
    if (!tab) return;
    const next = browserTabs?.find((candidate) => candidate.browserTabId === tab.browserTabId);
    if (!next) {
      if (!listedRef.current.has(tab.browserTabId)) return;
      setTab(undefined);
      showUrl("");
      return;
    }
    if (
      next.title === tab.title &&
      next.url === tab.url &&
      next.status === tab.status &&
      next.active === tab.active &&
      next.loadError === tab.loadError &&
      next.favicon === tab.favicon &&
      next.canGoBack === tab.canGoBack &&
      next.canGoForward === tab.canGoForward &&
      sameViewport(next.viewport, tab.viewport)
    )
      return;
    const editing = urlEditedRef.current && document.activeElement === urlInputRef.current;
    if (next.url !== tab.url && !editing) showUrl(next.url);
    setTab(next);
  }, [browserTabs, showUrl, tab]);

  const run = async (
    operation: (activeBridge: NonNullable<typeof bridge>, activeTab: BrowserTabProjection) => Promise<unknown>,
  ) => {
    if (!tab) return;
    setError(undefined);
    try {
      if (!bridge) throw new Error("The desktop bridge is unavailable.");
      await operation(bridge, tab);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The browser operation failed.");
    }
  };

  const selectTab = async (candidate: BrowserTabProjection) => {
    if (!bridge) return;
    setBusy(true);
    setError(undefined);
    try {
      const restored = await bridge.browser.create({
        browserTabId: candidate.browserTabId,
        worktreeId: candidate.worktreeId,
        profileId: candidate.profileId,
        url: candidate.url,
      });
      const active = await activateInSurface(restored.browserTabId);
      if (!active || !stillShown()) return;
      setTab(active);
      showUrl(active.url);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The browser tab could not be activated.");
    } finally {
      setBusy(false);
    }
  };

  const selectTabRef = useRef(selectTab);
  selectTabRef.current = selectTab;
  const pendingRevealTab = pendingReveal
    ? worktreeTabs.find((candidate) => candidate.browserTabId === pendingReveal.browserTabId)
    : undefined;
  const revealingKeyRef = useRef<number | undefined>(undefined);
  const onRevealedRef = useRef(onRevealed);
  onRevealedRef.current = onRevealed;
  useEffect(() => {
    if (!pendingReveal) return;
    const finishReveal = () => {
      setHandledRevealKey(pendingReveal.key);
      onRevealedRef.current?.(pendingReveal);
    };
    if (!pendingRevealTab) {
      const timer = window.setTimeout(finishReveal, REVEAL_WAIT_MS);
      return () => window.clearTimeout(timer);
    }
    if (revealingKeyRef.current === pendingReveal.key) return;
    revealingKeyRef.current = pendingReveal.key;
    // The reveal stays pending until the tab is shown, which keeps the restore effect from
    // activating the previously active tab in the meantime.
    const shown =
      pendingRevealTab.browserTabId === tab?.browserTabId ? Promise.resolve() : selectTabRef.current(pendingRevealTab);
    void shown.finally(finishReveal);
    return undefined;
  }, [pendingReveal, pendingRevealTab, tab?.browserTabId]);

  /** Shows a tab already on the server's origin, or opens one, so the person's current page stays put. */
  const openDevServer = async (target: string) => {
    if (!bridge || !worktree) return;
    const origin = originOf(target);
    if (tab && originOf(tab.url) === origin) return;
    const existing = worktreeTabs.find((candidate) => originOf(candidate.url) === origin);
    if (existing) {
      await selectTab(existing);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const next =
        tab && (tab.url === "about:blank" || !tab.url)
          ? await bridge.browser.navigate(tab.browserTabId, target)
          : await bridge.browser
              .create({ worktreeId: worktree.worktreeId, profileId: tab?.profileId ?? DEFAULT_PROFILE_ID, url: target })
              .then((created) => activateInSurface(created.browserTabId));
      if (!next || !stillShown()) return;
      setTab(next);
      showUrl(next.url);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The dev server could not be opened.");
    } finally {
      setBusy(false);
    }
  };
  const openDevServerRef = useRef(openDevServer);
  openDevServerRef.current = openDevServer;
  const openingKeyRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!pendingOpen || !bridge || openingKeyRef.current === pendingOpen.key) return;
    openingKeyRef.current = pendingOpen.key;
    void openDevServerRef.current(pendingOpen.url).finally(() => setHandledOpenKey(pendingOpen.key));
  }, [bridge, pendingOpen]);

  const setViewport = (viewport: BrowserViewport | null) =>
    void run((activeBridge, activeTab) => activeBridge.browser.setViewport(activeTab.browserTabId, viewport));
  const devicePreset = tab?.viewport ? findPreset(tab.viewport) : undefined;
  const toggleDevice = () => {
    if (tab?.viewport) setViewport(null);
    else {
      const preset = BROWSER_DEVICE_PRESETS.find((candidate) => candidate.id === DEFAULT_DEVICE_ID);
      if (preset) setViewport(preset.viewport);
    }
  };

  const closeTab = async (candidate: BrowserTabProjection) => {
    if (!bridge) return;
    setBusy(true);
    setError(undefined);
    try {
      const closingShown = candidate.browserTabId === tab?.browserTabId;
      setClosedIds((current) => new Set([...current, candidate.browserTabId]));
      const worktrees = shownTabs.get(bridge);
      if (worktrees?.get(candidate.worktreeId) === candidate.browserTabId) worktrees.delete(candidate.worktreeId);
      // The page steps aside first, so nothing moves or shows a tab that is going away.
      if (closingShown) setTab(undefined);
      await bridge.browser.close(candidate.browserTabId);
      if (closingShown) {
        const next = worktreeTabs.find((tabCandidate) => tabCandidate.browserTabId !== candidate.browserTabId);
        if (next) await selectTab(next);
        else {
          setTab(undefined);
          showUrl("");
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The browser tab could not be closed.");
    } finally {
      setBusy(false);
    }
  };

  const newTab = async () => {
    if (!bridge || !worktree) return;
    setBusy(true);
    setError(undefined);
    try {
      const created = await bridge.browser.create({
        worktreeId: worktree.worktreeId,
        profileId: tab?.profileId ?? DEFAULT_PROFILE_ID,
        url: "about:blank",
      });
      const active = await activateInSurface(created.browserTabId);
      if (!active || !stillShown()) return;
      setTab(active);
      showUrl("");
      urlInputRef.current?.focus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The new browser tab could not be opened.");
    } finally {
      setBusy(false);
    }
  };

  tabUrlRef.current = tab?.url;

  /** Ends the session on the page. Annotations stay in the panel until they are sent or cleared. */
  const stopAnnotating = useCallback(() => {
    const session = annotateRef.current;
    annotateRef.current = undefined;
    setAnnotating(false);
    setAnnotateMode("select");
    if (session) void bridge?.browser.designCancel?.(session.browserTabId).catch(() => undefined);
  }, [bridge]);

  const readAnnotation = async (
    browserTabId: string,
    result: Extract<DesignPickResult, { kind: "element" | "region" }>,
  ): Promise<DesignAnnotation | undefined> => {
    if (!bridge) return undefined;
    if (result.kind === "element") {
      const pick = parseDesignInspection(
        await bridge.browser.designInspect({ browserTabId, selector: result.selector }),
        result.selector,
        result.id,
      );
      if (!pick) throw new Error("The element could not be read. Try clicking it again.");
      return { ...pick, kind: "element", instruction: "" };
    }
    const screenshot = parseDesignImage(
      await bridge.browser
        .designCapture?.({ browserTabId, bounds: result.bounds, strokes: result.strokes })
        .catch(() => undefined),
    );
    const url = tabUrlRef.current;
    return {
      kind: "region",
      id: result.id,
      ...(url ? { url } : {}),
      bounds: result.bounds,
      ...(result.viewport ? { viewport: result.viewport } : {}),
      strokes: result.strokes,
      ...(screenshot ? { screenshot } : {}),
      instruction: result.instruction,
    };
  };

  /** Keeps the page's annotate session open and turns what happens there into annotations and their notes. */
  const startAnnotating = async () => {
    const designPick = bridge?.browser.designPick;
    if (!bridge || !designPick || !tab || annotateRef.current) return;
    const browserTabId = tab.browserTabId;
    const session = { browserTabId };
    annotateRef.current = session;
    setAnnotating(true);
    setError(undefined);
    // The page draws a pick and opens its note right away, so one the panel turns down is dropped there.
    const dropInPage = (id: string) =>
      void bridge.browser
        .designMark?.({ browserTabId, marks: designMarks(annotationsRef.current, tabUrlRef.current), drop: [id] })
        .catch(() => undefined);
    while (annotateRef.current === session) {
      let result: DesignPickResult | undefined;
      try {
        result = parseDesignPickResult(await designPick(browserTabId));
      } catch (cause) {
        if (annotateRef.current !== session) return;
        setError(cause instanceof Error ? cause.message : "Annotate could not start on this page.");
        stopAnnotating();
        return;
      }
      if (annotateRef.current !== session) return;
      // Escape in the page, a navigation, or a closed tab ends the session.
      if (!result) {
        stopAnnotating();
        return;
      }
      if (result.kind === "mode") {
        setAnnotateMode(result.mode);
        continue;
      }
      const { id } = result;
      if (result.kind === "remove") {
        setAnnotations((current) => current.filter((annotation) => annotation.id !== id));
        continue;
      }
      if (result.kind === "note") {
        const { instruction, edits } = result;
        setAnnotations((current) =>
          current.map((annotation) => {
            if (annotation.id !== id) return annotation;
            if (annotation.kind === "element" && edits !== undefined)
              return { ...annotation, instruction, edits: edits ?? undefined };
            return { ...annotation, instruction };
          }),
        );
        continue;
      }
      if (annotationsRef.current.length >= MAX_DESIGN_ANNOTATIONS) {
        setError(`Send these first. Up to ${MAX_DESIGN_ANNOTATIONS} annotations go in one message.`);
        dropInPage(id);
        continue;
      }
      setInspecting(true);
      try {
        const annotation = await readAnnotation(browserTabId, result);
        if (annotation)
          setAnnotations((current) => (current.length >= MAX_DESIGN_ANNOTATIONS ? current : [...current, annotation]));
        else dropInPage(id);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The annotation could not be read.");
        dropInPage(id);
      } finally {
        setInspecting(false);
      }
    }
  };

  const pickTabId = tab?.browserTabId;
  // A session belongs to the page it started on; switching tabs or closing the pane ends it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pickTabId is the trigger to stop.
  useEffect(() => () => stopAnnotating(), [pickTabId, stopAnnotating]);

  useEffect(() => {
    if (!annotating || sendingDesign) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      stopAnnotating();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [annotating, sendingDesign, stopAnnotating]);

  const marksKey = JSON.stringify(designMarks(annotations, tab?.url));
  useEffect(() => {
    const designMark = bridge?.browser.designMark;
    if (!annotating || !pickTabId || !designMark) return;
    void designMark({ browserTabId: pickTabId, marks: JSON.parse(marksKey) }).catch(() => undefined);
  }, [annotating, bridge, marksKey, pickTabId]);

  const designReady = annotations.some(designAnnotationReady);
  const designMessage = useMemo(
    () => (worktree && annotations.length > 0 ? formatDesignMessage(annotations, worktree.branch) : ""),
    [annotations, worktree],
  );
  const designFiles = useMemo(() => designAttachments(annotations), [annotations]);
  // The browser stays with its worktree, but any agent in the project can take the annotations.
  const designElsewhere = useMemo(
    (): OtherWorktrees | undefined =>
      worktree && {
        context: (target) => designWorktreeContext(annotations, worktree, target.branch),
        note: (target) => designWorktreeNote(annotations, target.agent, target.branch, worktree.branch),
      },
    [annotations, worktree],
  );
  const annotationCount = `${annotations.length} annotation${annotations.length === 1 ? "" : "s"}`;

  /** Holds a still picture of the page in its place, then lets the menu or panel cover it. */
  const cover = async (on: boolean) => {
    if (!on) {
      setCovered(false);
      return;
    }
    if (bridge && tab) {
      try {
        const shot = (await bridge.browser.screenshot({ browserTabId: tab.browserTabId, format: "jpeg" })) as
          | { data?: string; mimeType?: string }
          | undefined;
        setFrozen(shot?.data ? `data:${shot.mimeType ?? "image/jpeg"};base64,${shot.data}` : undefined);
      } catch {
        setFrozen(undefined);
      }
    }
    setCovered(true);
  };
  const loading = tab?.status === "loading";
  const goBack = () => void run((activeBridge, activeTab) => activeBridge.browser.back(activeTab.browserTabId));
  const goForward = () => void run((activeBridge, activeTab) => activeBridge.browser.forward(activeTab.browserTabId));
  const reload = () => void run((activeBridge, activeTab) => activeBridge.browser.reload(activeTab.browserTabId));
  const stop = () => void run((activeBridge, activeTab) => activeBridge.browser.stop(activeTab.browserTabId));
  const profileId = tab?.profileId ?? DEFAULT_PROFILE_ID;
  const canListSites = typeof bridge?.browser.sites === "function" && typeof bridge.browser.forgetSite === "function";
  const chromeMenu = [
    { label: "New tab", hint: "Ctrl T", onSelect: () => void newTab(), disabled: !worktree || busy },
    ...(canListSites
      ? [
          {
            label: "Signed-in sites",
            onSelect: () => {
              void cover(true).then(() => setSitesOpen(true));
            },
          },
        ]
      : []),
    ...(canDesign
      ? [
          {
            label: annotating ? "Stop annotating" : "Annotate",
            divided: true,
            pressed: annotating,
            disabled: !tab,
            onSelect: () => (annotating ? stopAnnotating() : void startAnnotating()),
          },
        ]
      : []),
    {
      label: tab?.viewport ? "Full size" : "Device size",
      divided: !canDesign,
      disabled: !tab,
      onSelect: toggleDevice,
    },
    {
      label: "Dev tools",
      hint: "F12",
      disabled: !tab,
      onSelect: () => void run((activeBridge, activeTab) => activeBridge.browser.openDevTools(activeTab.browserTabId)),
    },
    {
      label: "Copy address",
      divided: true,
      disabled: !tab?.url,
      onSelect: () => void navigator.clipboard?.writeText(tab?.url ?? "").catch(() => undefined),
    },
  ];

  return (
    <div className={cx("tool-pane browser-pane", chrome && "is-chrome")}>
      {chrome ? (
        <BrowserChromeHeader
          options={chrome}
          tabs={worktreeTabs}
          activeTab={tab}
          url={url}
          busy={busy}
          inputRef={urlInputRef}
          onUrlChange={editUrl}
          onSubmit={(event) => void openUrl(event)}
          onSelectTab={(candidate) => void selectTab(candidate)}
          onCloseTab={(candidate) => void closeTab(candidate)}
          onNewTab={() => void newTab()}
          onBack={goBack}
          onForward={goForward}
          onReload={reload}
          onStop={stop}
          menu={chromeMenu}
          onMenuOpenChange={(open) => void cover(open)}
          overlay={
            sitesOpen && worktree && bridge?.browser.sites && bridge.browser.forgetSite ? (
              <SignedInSites
                owner={chrome.ownerName ?? "It"}
                load={() => bridge.browser.sites?.(worktree.worktreeId, profileId) ?? Promise.resolve([])}
                forget={(site) =>
                  bridge.browser.forgetSite?.(worktree.worktreeId, profileId, site) ?? Promise.resolve()
                }
                onClose={() => {
                  setSitesOpen(false);
                  void cover(false);
                }}
              />
            ) : null
          }
        />
      ) : null}
      {chrome ? null : (
        <>
          <h2 className="sr-only">{tab?.title || "Browser"}</h2>
          {worktree && worktreeTabs.length > 1 && (
            <div className="browser-tabs" role="tablist" aria-label="Worktree browser tabs">
              {worktreeTabs.map((candidate) => (
                <div
                  className={`browser-tab${candidate.browserTabId === tab?.browserTabId ? " is-active" : ""}`}
                  key={candidate.browserTabId}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={candidate.browserTabId === tab?.browserTabId}
                    onClick={() => void selectTab(candidate)}
                    title={candidate.url}
                  >
                    {candidate.status === "loading" ? (
                      <span className="chrome-spinner" aria-hidden="true" />
                    ) : (
                      <SiteTile url={candidate.url} favicon={candidate.favicon} />
                    )}
                    <span className="browser-tab-title">{candidate.title || candidate.url || "New tab"}</span>
                  </button>
                  <IconButton
                    className="browser-tab-close"
                    icon="x"
                    size="xs"
                    iconSize={11}
                    onClick={() => void closeTab(candidate)}
                    label={`Close ${candidate.title || candidate.url}`}
                    tooltip="Close tab"
                  />
                </div>
              ))}
            </div>
          )}
          <div className="browser-toolbar">
            {showBranch && worktree ? (
              <span className="browser-branch" title={worktree.branch}>
                {worktree.branch}
              </span>
            ) : null}
            <nav className="browser-controls" aria-label="Browser controls">
              <IconButton
                icon="arrowLeft"
                size="sm"
                iconSize={15}
                disabled={!tab || tab.canGoBack === false}
                onClick={goBack}
                label="Back"
                tooltip="Back"
              />
              <IconButton
                icon="arrowRight"
                size="sm"
                iconSize={15}
                disabled={!tab || tab.canGoForward === false}
                onClick={goForward}
                label="Forward"
                tooltip="Forward"
              />
              <IconButton
                icon={loading ? "x" : "reload"}
                size="sm"
                iconSize={14}
                disabled={!tab}
                onClick={loading ? stop : reload}
                label={loading ? "Stop loading" : "Reload"}
                tooltip={loading ? "Stop loading" : "Reload"}
              />
            </nav>
            {annotating ? (
              <AnnotateHint mode={annotateMode} />
            ) : (
              <form className="browser-address" onSubmit={(event) => void openUrl(event)}>
                <span className="browser-address-icon">
                  <Icon name="globe" size={13} />
                </span>
                <input
                  ref={urlInputRef}
                  aria-label="Browser URL"
                  placeholder="localhost:3000 or https://…"
                  value={url}
                  spellCheck={false}
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => editUrl(event.target.value)}
                />
                {!tab || urlEdited ? (
                  <Button variant="primary" size="sm" type="submit" disabled={!worktree || !url.trim() || busy}>
                    {busy ? "Opening" : tab ? "Go" : "Open"}
                  </Button>
                ) : null}
              </form>
            )}
            {worktree && annotations.length > 0 ? (
              <SendToAgentButton
                className="browser-annotate-send"
                worktree={worktree}
                label={`Send ${annotationCount}`}
                dialogLabel="Send annotations"
                dialogTitle={`Send ${annotationCount}`}
                message={designMessage}
                attachments={designFiles}
                noAgentMessage={`No agent is running in ${worktree.branch}. Start one with New agent, then send the annotations. They stay here until then.`}
                otherWorktrees={designElsewhere}
                disabled={!designReady}
                disabledTooltip="Add a note to send"
                onSent={() => {
                  setAnnotations([]);
                  stopAnnotating();
                }}
                onNotice={onNotice}
                onOpenChange={setSendingDesign}
                onShowAgent={onShowAgent}
                submit
              >
                <span className="browser-annotate-count">{annotations.length}</span>
                Send
              </SendToAgentButton>
            ) : null}
            {canDesign ? (
              <IconButton
                icon="inspect"
                size="sm"
                iconSize={15}
                label="Annotate"
                className={cx("browser-annotate-toggle", annotating && "is-on")}
                disabled={!tab}
                pressed={annotating}
                onClick={() => (annotating ? stopAnnotating() : void startAnnotating())}
                tooltip={annotating ? "Stop selecting" : "Select an element on the page and leave a note for an agent"}
              />
            ) : null}
            <IconButton
              icon="smartphone"
              size="sm"
              iconSize={14}
              disabled={!tab}
              onClick={toggleDevice}
              pressed={Boolean(tab?.viewport)}
              label="Device size"
              tooltip={tab?.viewport ? "Back to full panel size" : "Preview at a device size"}
            />
            <IconButton
              icon="code"
              size="sm"
              iconSize={14}
              disabled={!tab}
              onClick={() =>
                void run((activeBridge, activeTab) => activeBridge.browser.openDevTools(activeTab.browserTabId))
              }
              label="Open browser developer tools"
              tooltip="Open DevTools in a window"
            />
            {worktree ? (
              <IconButton
                icon="plus"
                size="sm"
                iconSize={15}
                onClick={() => void newTab()}
                disabled={busy}
                label="New browser tab"
                tooltip="New tab"
              />
            ) : null}
            {loading || busy ? <span className="chrome-load" aria-hidden="true" /> : null}
          </div>
        </>
      )}
      {tab?.viewport ? (
        <div className="browser-device-bar">
          <Picker<string>
            label="Device"
            tooltip="Device"
            value={devicePreset?.id ?? CUSTOM_DEVICE}
            options={[
              ...(devicePreset ? [] : [{ value: CUSTOM_DEVICE, label: "Custom" }]),
              ...BROWSER_DEVICE_PRESETS.map((preset) => ({ value: preset.id, label: preset.label })),
            ]}
            onChange={(id) => {
              const preset = BROWSER_DEVICE_PRESETS.find((candidate) => candidate.id === id);
              if (preset) setViewport(preset.viewport);
            }}
          >
            <span className="picker-trigger-label">{devicePreset?.label ?? "Custom"}</span>
          </Picker>
          <span className="browser-device-size">
            {tab.viewport.width} × {tab.viewport.height}
            {tab.viewport.deviceScaleFactor && tab.viewport.deviceScaleFactor !== 1
              ? ` · ${tab.viewport.deviceScaleFactor}x`
              : ""}
          </span>
          <IconButton
            icon="rotate"
            size="sm"
            iconSize={14}
            onClick={() => {
              const current = tab.viewport;
              if (current) setViewport({ ...current, width: current.height, height: current.width });
            }}
            label="Rotate"
            tooltip="Rotate"
          />
          <Button variant="ghost" size="sm" onClick={() => setViewport(null)} tooltip="Back to full panel size">
            Fit panel
          </Button>
        </div>
      ) : null}
      {tab ? (
        <DevServerBar
          devServers={devServers}
          currentUrl={tab.url}
          busy={busy}
          onOpen={(target) => void openDevServer(target)}
        />
      ) : null}
      {(error ?? tab?.loadError) && (
        <div className="banner banner-danger" role="alert">
          <Icon name="alert" size={14} />
          <span className="banner-message">{error ?? tab?.loadError}</span>
          {!error && tab?.loadError ? (
            <div className="banner-actions">
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  void run((activeBridge, activeTab) =>
                    activeBridge.browser.navigate(activeTab.browserTabId, activeTab.url),
                  )
                }
              >
                Try again
              </Button>
            </div>
          ) : null}
        </div>
      )}
      <div
        className={`browser-surface${tab ? " has-tab" : ""}`}
        ref={surfaceRef}
        data-native-view={visibleTabId ? "" : undefined}
      >
        {((chrome && (covered || sitesOpen)) || appCovered) && frozen && tab ? (
          <img className="browser-frozen" src={frozen} alt="" />
        ) : null}
        {!worktree && onOpenProject && projects.length > 0 ? (
          <EmptyState
            className="browser-empty"
            icon="globe"
            title="Open the browser in a project"
            detail="Browser tabs belong to a project folder. Pick one to open the browser there."
          >
            <div className="devserver-list">
              {projects.map((project, index) => (
                <Button
                  key={project.projectId}
                  variant={index === 0 ? "primary" : "secondary"}
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    void onOpenProject(project.projectId).finally(() => setBusy(false));
                  }}
                >
                  Open {project.name}
                </Button>
              ))}
            </div>
          </EmptyState>
        ) : !worktree ? (
          <EmptyState
            className="browser-empty"
            icon="globe"
            title="Select a worktree first"
            detail="Browser tabs are restored per worktree, so the runtime needs a workspace before it can open Chromium."
          />
        ) : !tab && devServers.length > 0 ? (
          <EmptyState
            className="browser-empty"
            icon="globe"
            title="Open a dev server"
            detail="Started from a terminal in this worktree."
          >
            <div className="devserver-list">
              {devServers.map((devServer, index) => (
                <Button
                  key={`${devServer.terminalId}:${devServer.port}`}
                  variant={index === 0 ? "primary" : "secondary"}
                  size="sm"
                  disabled={busy}
                  onClick={() => void openDevServer(devServer.url)}
                >
                  Open {devServerLabel(devServer.url)}
                </Button>
              ))}
            </div>
          </EmptyState>
        ) : !tab && chrome ? (
          <EmptyState
            className="browser-empty"
            icon="globe"
            title="Nothing open yet"
            detail="Type an address above. Sign-ins made here stay in this browser."
          />
        ) : !tab ? (
          <EmptyState
            className="browser-empty"
            icon="globe"
            title="Open a page in this worktree"
            detail="Type a local dev server address or any HTTP(S) URL above. Cookies and storage stay separate for each worktree."
          />
        ) : null}
      </div>
      {annotations.length > 0 ? (
        <DesignPanel
          annotations={annotations}
          inspecting={inspecting}
          annotating={annotating}
          onRemove={(id) => setAnnotations((current) => current.filter((annotation) => annotation.id !== id))}
          onClear={() => setAnnotations([])}
        />
      ) : null}
    </div>
  );
}

const ANNOTATE_HELP: Record<DesignAnnotateMode, string> = {
  select: "Click an element or drag over an area. ↑ and ↓ move to the parent or child. Esc exits Annotate.",
  note: "Return saves the note, Shift+Return adds a line, and Esc cancels it.",
  draw: "Draw, circle, or point at what should change. Return saves and Esc cancels.",
};

/** The gestures for the step the page is on, in place of the address while Annotate is on. */
function AnnotateHint({ mode }: { mode: DesignAnnotateMode }) {
  return (
    <span className="browser-annotate-hint" role="status" title={ANNOTATE_HELP[mode]}>
      {mode === "note" ? (
        <>
          <b>Return</b> to save · <b>Esc</b> to cancel
        </>
      ) : mode === "draw" ? (
        <>
          Draw on the area · <b>Esc</b> to cancel
        </>
      ) : (
        <>
          <b>Click</b> or <b>drag</b> · <b>Esc</b> to exit
        </>
      )}
    </span>
  );
}
function sameViewport(left: BrowserViewport | undefined, right: BrowserViewport | undefined) {
  if (!left || !right) return left === right;
  return (
    left.width === right.width &&
    left.height === right.height &&
    left.deviceScaleFactor === right.deviceScaleFactor &&
    left.mobile === right.mobile
  );
}

function findPreset(viewport: BrowserViewport) {
  return BROWSER_DEVICE_PRESETS.find((preset) => sameViewport(preset.viewport, viewport));
}

function measureBounds(surface: HTMLElement) {
  const rect = surface.getBoundingClientRect();
  return {
    x: Math.max(0, Math.round(rect.left)),
    y: Math.max(0, Math.round(rect.top)),
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  };
}

function normalizeUrl(value: string): string {
  const trimmed = value.trim();
  return /^https?:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`;
}
