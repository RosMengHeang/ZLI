import type { RuntimeProjection } from "@zli-v2/contracts";
import { createContext, type ReactNode, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { demoMode } from "./demo.js";
import { openDemoSession } from "./lib/demoDesktop.js";
import { type LinkSnapshot, RemoteLink } from "./lib/link.js";
import { liveStatus } from "./lib/liveStatus.js";
import type { StoredPairing } from "./lib/pairingRecord.js";
import { liveDisplay } from "./liveDisplay.js";
import { createSocket, newId, random, savePairing } from "./platform.js";
import { pushRegistration } from "./push.js";
import { useAppUpdates } from "./useAppUpdates.js";

const LinkContext = createContext<RemoteLink | undefined>(undefined);

/** Owns the connection for one pairing. Mount it with `key={pairing.deviceId}`. */
export function LinkProvider({ pairing, children }: { pairing: StoredPairing; children: ReactNode }) {
  const [link] = useState(
    () =>
      new RemoteLink({
        pairing,
        random,
        createSocket,
        newId,
        ...(demoMode
          ? { openSession: openDemoSession }
          : {
              // A failed write only means the next launch tries the older addresses first.
              onPairingChange: (next: StoredPairing) => void savePairing(next).catch(() => {}),
              pushRegistration,
            }),
      }),
  );

  useEffect(() => {
    if (AppState.currentState === "background" && !liveDisplay.keepsAppRunning) link.setAway(true);
    link.start();
    // Phones suspend background sockets anyway; closing first avoids a long wait on a dead one. The
    // exception is Android with an agent busy: the live status runs a foreground service, which keeps
    // the app and the socket alive.
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        link.setAway(false);
        link.start();
        link.refreshPush();
      } else if (state === "background") {
        // Where the system suspends the app, the desktop pushes alerts from now on instead of waiting
        // for its heartbeat to notice the connection went quiet.
        if (!liveDisplay.keepsAppRunning) link.setAway(true);
        const live = liveDisplay.keepsAppRunning && liveStatus(link.getSnapshot().projection) !== undefined;
        if (!live) link.pause();
      }
    });
    return () => {
      subscription.remove();
      link.pause();
    };
  }, [link]);

  useAppUpdates(link);

  return <LinkContext.Provider value={link}>{children}</LinkContext.Provider>;
}

export function useLink(): RemoteLink {
  const link = useContext(LinkContext);
  if (!link) throw new Error("useLink needs a LinkProvider");
  return link;
}

export function useLinkSnapshot(): LinkSnapshot {
  const link = useLink();
  return useSyncExternalStore(link.subscribe, link.getSnapshot);
}

/** The connection state and the pairing alone, for screens that should not redraw on every event from the desktop. */
export function useLinkStatus(): Pick<LinkSnapshot, "state" | "pairing"> {
  const link = useLink();
  const state = useSyncExternalStore(link.subscribe, () => link.getSnapshot().state);
  const pairing = useSyncExternalStore(link.subscribe, () => link.getSnapshot().pairing);
  return { state, pairing };
}

const quiet = new WeakMap<RemoteLink, { seen: RuntimeProjection | undefined; kept: RuntimeProjection | undefined }>();

/** The parts that change many times a second while an agent works, and that no list of chats shows. */
const CHATTER = new Set(["messages", "activities", "lastSequence"]);

function quietProjection(link: RemoteLink): RuntimeProjection | undefined {
  const now = link.getSnapshot().projection;
  const known = quiet.get(link);
  if (known && known.seen === now) return known.kept;
  const kept = known?.kept && now && sameLists(known.kept, now) ? known.kept : now;
  quiet.set(link, { seen: now, kept });
  return kept;
}

function sameLists(before: RuntimeProjection, after: RuntimeProjection): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof RuntimeProjection>;
  return [...keys].every((key) => CHATTER.has(key) || before[key] === after[key]);
}

/**
 * What the desktop runs, for lists and menus. It stays the same object while agents only write messages and take
 * steps, so those screens do not redraw for every word. Its `messages` and `activities` can be out of date.
 */
export function useQuietProjection(): RuntimeProjection | undefined {
  const link = useLink();
  return useSyncExternalStore(link.subscribe, () => quietProjection(link));
}

/** "Connected", or what the link is doing instead, for headers. Counts down while offline. */
export function useConnectionLabel(): string {
  const snapshot = useLinkSnapshot();
  const [now, setNow] = useState(Date.now);
  const offline = snapshot.state.kind === "offline";
  useEffect(() => {
    if (!offline) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [offline]);
  return connectionLabel(snapshot, now);
}

function connectionLabel(snapshot: LinkSnapshot, now: number): string {
  const { state } = snapshot;
  switch (state.kind) {
    case "online":
      return "Connected";
    case "connecting":
      return state.attempt === 0 && snapshot.generation === 0 ? "Connecting…" : "Reconnecting…";
    case "offline": {
      const seconds = Math.max(1, Math.round((state.retryAt - now) / 1000));
      return `Offline, trying again in ${seconds} s`;
    }
    case "blocked":
      return "Not paired";
    case "paused":
      return "Paused";
  }
}
