import type { RuntimeProjection } from "@zli-v2/contracts";
import type { PhoneMachine } from "@zli-v2/remote-protocol";
import { createContext, type ReactNode, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { demoMode, demoStates } from "./demo.js";
import { openDemoDesktop, openDemoSession } from "./lib/demoDesktop.js";
import { statesDesktop } from "./lib/demoStates.js";
import { type LinkSnapshot, RemoteLink } from "./lib/link.js";
import { liveStatus } from "./lib/liveStatus.js";
import type { StoredPairing } from "./lib/pairingRecord.js";
import { liveLine, QuietFeed } from "./lib/quietFeed.js";
import { liveDisplay } from "./liveDisplay.js";
import { createSocket, newId, random, savePairing } from "./platform.js";
import { pushRegistration } from "./push.js";
import { useAppUpdates } from "./useAppUpdates.js";

const openDemo = () => (demoStates ? openDemoDesktop(statesDesktop) : openDemoSession());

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
          ? { openSession: openDemo }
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

export type Machine = { readonly id: string; readonly name: string };

const MachineContext = createContext<Machine | undefined>(undefined);

/**
 * Points everything inside at another machine's chats, reached through the desktop. The connection lasts as long as
 * the screen does. It saves no pairing and sends no push token; those belong to the main one.
 */
export function MachineLinkProvider({
  machineId,
  name,
  children,
}: {
  machineId: string;
  name: string;
  children: ReactNode;
}) {
  const main = useLink();
  const [link] = useState(
    () =>
      new RemoteLink({
        pairing: main.getSnapshot().pairing,
        machineId,
        random,
        createSocket,
        newId,
        ...(demoMode ? { openSession: openDemo } : {}),
      }),
  );
  const [machine] = useState<Machine>({ id: machineId, name });

  useEffect(() => {
    if (AppState.currentState !== "background") link.start();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") link.start();
      else if (state === "background") link.pause();
    });
    return () => {
      subscription.remove();
      link.pause();
    };
  }, [link]);

  return (
    <MachineContext.Provider value={machine}>
      <LinkContext.Provider value={link}>{children}</LinkContext.Provider>
    </MachineContext.Provider>
  );
}

/** The other machine this screen's chat runs on, or undefined for the desktop's own chats. */
export function useMachine(): Machine | undefined {
  return useContext(MachineContext);
}

/** Other machines and their chats, for the chat list. The same list until one of them changes. */
export function useMachines(): readonly PhoneMachine[] | undefined {
  const link = useLink();
  return useSyncExternalStore(link.subscribe, link.getMachines);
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

/** The best-of runs the desktop shows. The same list until one of them changes. */
export function useRunGroups(): LinkSnapshot["runs"] {
  const link = useLink();
  return useSyncExternalStore(link.subscribe, () => link.getSnapshot().runs);
}

/** What agents ask to run on the desktop. The same list until one of them changes. */
export function useProposals(): LinkSnapshot["proposals"] {
  const link = useLink();
  return useSyncExternalStore(link.subscribe, () => link.getSnapshot().proposals);
}

const quiet = new WeakMap<RemoteLink, { feed: QuietFeed; shown: LinkSnapshot | undefined }>();

function quietOf(link: RemoteLink) {
  let known = quiet.get(link);
  if (!known) {
    known = { feed: new QuietFeed(), shown: undefined };
    quiet.set(link, known);
  }
  return known;
}

/** The projection as lists see it, see `useQuietProjection`. */
export function quietProjection(link: RemoteLink): RuntimeProjection | undefined {
  return quietOf(link).feed.read(link.getSnapshot().projection);
}

function quietSnapshot(link: RemoteLink): LinkSnapshot {
  const known = quietOf(link);
  const next = { ...link.getSnapshot(), projection: quietProjection(link) };
  const { shown } = known;
  const same = shown && (Object.keys(next) as (keyof LinkSnapshot)[]).every((key) => shown[key] === next[key]);
  if (!same) known.shown = next;
  return known.shown ?? next;
}

/** `useLinkSnapshot` for a screen that shows no chat being written: it redraws only when something it lists changes. */
export function useQuietSnapshot(): LinkSnapshot {
  const link = useLink();
  return useSyncExternalStore(link.subscribe, () => quietSnapshot(link));
}

/**
 * What the desktop runs, for lists and menus. It stays the same object while agents only write messages and take
 * steps, so those screens do not redraw for every word. Its `messages` and `activities` can be out of date.
 */
export function useQuietProjection(): RuntimeProjection | undefined {
  const link = useLink();
  return useSyncExternalStore(link.subscribe, () => quietProjection(link));
}

/** What one working agent does right now. Redraws only the row it is in, and only when the words change. */
export function useLiveLine(threadId: string): string | undefined {
  const link = useLink();
  return useSyncExternalStore(link.subscribe, () => liveLine(link.getSnapshot().projection, threadId));
}

/** "Connected", or what the link is doing instead, for headers. Counts down while offline. */
export function useConnectionLabel(): string {
  const snapshot = useQuietSnapshot();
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
