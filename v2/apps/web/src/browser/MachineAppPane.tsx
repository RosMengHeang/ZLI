import { parseDevServerUrl, type RemotePort, type RemotePreviewPage } from "@zli-v2/contracts";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import type { MachineBridge } from "../runtime/bridge.js";
import { pageBounds } from "../sessions/RunPreviews.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { EmptyState, LoadingState, PaneHeader } from "../ui/Pane.js";
import type { BrowserOpenRequest } from "./BrowserPane.js";
import "../forges/forges.css";
import "./browser.css";
import "./machineApp.css";

type Preview = NonNullable<MachineBridge["preview"]>;
type Shown = { port: number; base: string; path: string };

/** The app last open, so it is still there after another panel was shown. Each machine's page has its own copy. */
let remembered: { port: number; path: string } | undefined;
let handledRequest: number | undefined;

/** Forgets the app of an earlier page. Only tests load two pages into one window. */
export function resetMachineApp(): void {
  remembered = undefined;
  handledRequest = undefined;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The address of a path on the app, or nothing when it would leave the app. */
export function appUrl(base: string, path: string): string | undefined {
  try {
    const url = new URL(path.trim() || "/", base);
    if (url.origin !== new URL(base).origin) return undefined;
    url.hash = "";
    return parseDevServerUrl(url.href) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** This page's frame in the window around it, when another machine is shown beside this computer's chats. */
function ownFrame(): HTMLElement | undefined {
  try {
    return (window.frameElement as HTMLElement | null) ?? undefined;
  } catch {
    return undefined;
  }
}

const POINTS = [
  [0.5, 0.5],
  [0.1, 0.1],
  [0.9, 0.1],
  [0.1, 0.9],
  [0.9, 0.9],
] as const;

/** The page is drawn over the window, so it hides while anything of the app, or of the window around it, is on top. */
function isCovered(surface: HTMLElement, frame: HTMLElement | undefined): boolean {
  const { left, top, width, height } = surface.getBoundingClientRect();
  const outer = frame?.getBoundingClientRect();
  return POINTS.some(([across, down]) => {
    const x = left + width * across;
    const y = top + height * down;
    const over = document.elementFromPoint?.(x, y);
    if (over && !surface.contains(over)) return true;
    if (!frame || !outer) return false;
    return frame.ownerDocument.elementFromPoint(outer.left + x, outer.top + y) !== frame;
  });
}

/** Keeps the app's page over its place on screen, and closes it when this goes away. */
function usePlacedPage(
  preview: Preview,
  machineId: string,
  page: { port: number; url: string } | undefined,
  covered: boolean,
  surface: { current: HTMLElement | null },
  onError: (message: string) => void,
): void {
  const { port, url } = page ?? {};
  const failed = useRef(onError);
  failed.current = onError;
  useEffect(() => {
    const place = surface.current;
    if (!port || !url || !place) return;
    const frame = ownFrame();
    let last = "";
    let queued: number | undefined;
    const sync = () => {
      queued = undefined;
      const { left, top, right, bottom } = place.getBoundingClientRect();
      const outer = frame?.getBoundingClientRect() ?? { left: 0, top: 0 };
      const width = Math.min(1_920, Math.max(320, Math.floor(right - left)));
      const bounds = pageBounds(
        { left: left + outer.left, top: top + outer.top, right: right + outer.left, bottom: bottom + outer.top },
        width,
      );
      const next: RemotePreviewPage = {
        port,
        url,
        bounds,
        pageWidth: width,
        visible: !covered && !isCovered(place, frame),
      };
      const key = JSON.stringify(next);
      if (key === last) return;
      last = key;
      void preview.show(machineId, next).catch((error: unknown) => failed.current(messageOf(error)));
    };
    const schedule = () => {
      queued ??= requestAnimationFrame(sync);
    };
    sync();
    const windows = [window, ...(frame ? [window.parent] : [])];
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : undefined;
    resize?.observe(place);
    const mutations = new MutationObserver(schedule);
    const events = ["resize", "scroll", "transitionend", "animationend"] as const;
    for (const target of windows) {
      mutations.observe(target.document.body, { childList: true, subtree: true, attributes: true });
      for (const event of events) target.addEventListener(event, schedule, true);
    }
    return () => {
      if (queued !== undefined) cancelAnimationFrame(queued);
      resize?.disconnect();
      mutations.disconnect();
      for (const target of windows) for (const event of events) target.removeEventListener(event, schedule, true);
    };
  }, [preview, machineId, port, url, covered, surface]);
  useEffect(() => {
    if (!port) return;
    return () => void preview.show(machineId, undefined).catch(() => undefined);
  }, [preview, machineId, port]);
}

/** The Browser panel while a sandbox or SSH host is shown: the apps running there, opened over ZLI's own SSH link. */
export function MachineAppPane({
  machine,
  covered,
  openRequest,
}: {
  machine: MachineBridge;
  covered: boolean;
  /** A dev server the person picked elsewhere, by the address it printed on the machine. */
  openRequest?: BrowserOpenRequest | undefined;
}) {
  const { machineId, label, kind } = machine.current();
  const preview = kind === "ssh" ? machine.preview : undefined;
  if (!preview) {
    return <EmptyState icon="globe" title="Browser is off for this machine" detail={machine.unsupported.browser} />;
  }
  return (
    <MachineApps preview={preview} machineId={machineId} label={label} covered={covered} openRequest={openRequest} />
  );
}

function MachineApps({
  preview,
  machineId,
  label,
  covered,
  openRequest,
}: {
  preview: Preview;
  machineId: string;
  label: string;
  covered: boolean;
  openRequest: BrowserOpenRequest | undefined;
}) {
  const [apps, setApps] = useState<RemotePort[]>();
  const [looking, setLooking] = useState(false);
  const [listProblem, setListProblem] = useState<string>();
  const [opening, setOpening] = useState<number>();
  const [problem, setProblem] = useState<string>();
  const [shown, setShown] = useState<Shown>();
  const [path, setPath] = useState("/");
  const surface = useRef<HTMLDivElement>(null);
  const latest = useRef(0);

  const look = useCallback(async () => {
    setLooking(true);
    setListProblem(undefined);
    try {
      setApps(await preview.ports(machineId));
    } catch (error) {
      setListProblem(messageOf(error));
    } finally {
      setLooking(false);
    }
  }, [preview, machineId]);

  const open = useCallback(
    async (port: number, at = "/") => {
      latest.current += 1;
      const turn = latest.current;
      setOpening(port);
      setProblem(undefined);
      try {
        const { url } = await preview.open(machineId, port);
        if (turn !== latest.current) return;
        remembered = { port, path: at };
        setPath(at);
        setShown({ port, base: url, path: at });
      } catch (error) {
        if (turn !== latest.current) return;
        remembered = undefined;
        setShown(undefined);
        setProblem(messageOf(error));
        void look();
      } finally {
        if (turn === latest.current) setOpening(undefined);
      }
    },
    [preview, machineId, look],
  );

  useEffect(() => {
    const asked = openRequest && openRequest.key !== handledRequest ? new URL(openRequest.url) : undefined;
    if (openRequest) handledRequest = openRequest.key;
    if (asked) void open(Number(asked.port), `${asked.pathname}${asked.search}`);
    else if (remembered) void open(remembered.port, remembered.path);
    else void look();
    return () => {
      latest.current += 1;
    };
  }, [open, look, openRequest]);

  const url = shown && appUrl(shown.base, shown.path);
  usePlacedPage(preview, machineId, shown && url ? { port: shown.port, url } : undefined, covered, surface, setProblem);

  if (shown) {
    const go = (event: FormEvent) => {
      event.preventDefault();
      if (!appUrl(shown.base, path)) {
        setProblem("Write a path in this app, for example /login.");
        return;
      }
      const next = path.trim().startsWith("/") ? path.trim() : `/${path.trim()}`;
      setProblem(undefined);
      setPath(next);
      remembered = { port: shown.port, path: next };
      if (next === shown.path) void preview.reload(machineId).catch((error: unknown) => setProblem(messageOf(error)));
      else setShown({ ...shown, path: next });
    };
    return (
      <div className="machine-app">
        <form className="browser-toolbar" aria-label="App address" onSubmit={go}>
          <div className="browser-controls">
            <IconButton
              label="All apps"
              icon="arrowLeft"
              size="sm"
              onClick={() => {
                remembered = undefined;
                setShown(undefined);
                setProblem(undefined);
                void look();
              }}
            />
            <IconButton
              label="Reload"
              icon="reload"
              size="sm"
              onClick={() =>
                void open(shown.port, shown.path)
                  .then(() => preview.reload(machineId))
                  .catch(() => undefined)
              }
            />
          </div>
          <label className="browser-address machine-app-address">
            <span className="machine-app-port">:{shown.port}</span>
            <input
              aria-label="Path"
              value={path}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setPath(event.target.value)}
            />
          </label>
          <IconButton
            label="Open in your browser"
            icon="externalLink"
            size="sm"
            disabled={!url}
            onClick={() =>
              url && void preview.openExternal(url).catch((error: unknown) => setProblem(messageOf(error)))
            }
          />
        </form>
        {problem ? (
          <p className="inline-error" role="alert">
            {problem}
          </p>
        ) : null}
        <div className="browser-surface" ref={surface}>
          {problem ? null : <LoadingState label={`Opening port ${shown.port} on ${label}`} />}
        </div>
      </div>
    );
  }

  return (
    <div className="machine-app">
      <PaneHeader icon="globe" title="Apps" detail={label}>
        <IconButton label="Look again" icon="reload" size="sm" disabled={looking} onClick={() => void look()} />
      </PaneHeader>
      {problem ? (
        <p className="inline-error" role="alert">
          {problem}
        </p>
      ) : null}
      {listProblem ? (
        <EmptyState icon="alert" tone="danger" title="Could not look for apps" detail={listProblem}>
          <Button loading={looking} onClick={() => void look()}>
            Try again
          </Button>
        </EmptyState>
      ) : !apps ? (
        <LoadingState label={opening ? `Opening port ${opening} on ${label}` : `Looking for apps on ${label}`} />
      ) : apps.length === 0 ? (
        <EmptyState
          icon="globe"
          title={`No app is running on ${label}`}
          detail="Ask the agent to start the dev server, or start it in the terminal. Then look again."
        >
          <Button loading={looking} onClick={() => void look()}>
            Look again
          </Button>
        </EmptyState>
      ) : (
        <div className="machine-app-list">
          <ul className="forge-list" aria-label={`Apps on ${label}`}>
            {apps.map(({ port, process }) => (
              <li key={port} className="forge-row">
                <div className="forge-copy">
                  <div className="forge-title">
                    <span className="machine-app-number">{port}</span>
                    {process ? <span className="machine-app-process">{process}</span> : null}
                  </div>
                </div>
                <div className="forge-side">
                  <Button
                    size="sm"
                    aria-label={`Open port ${port}`}
                    loading={opening === port}
                    disabled={opening !== undefined}
                    onClick={() => void open(port)}
                  >
                    Open
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          <p className="machine-app-note">
            <Icon name="lock" size={12} />
            Opens over your SSH link. The app is not made public.
          </p>
        </div>
      )}
    </div>
  );
}
