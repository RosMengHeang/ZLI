import type { RuntimeProjection } from "@zli-v2/contracts";
import { useEffect, useRef } from "react";
import { AppState, Linking } from "react-native";

import { quietProjection, useLink } from "./LinkContext.js";
import { sendCommand } from "./lib/launch.js";
import type { RemoteLink } from "./lib/link.js";
import { LivePresses } from "./lib/livePresses.js";
import { agentFromLink, CHATS_LINK, liveCommand, liveStatus, liveThread, type Target } from "./lib/liveStatus.js";
import { REFUSED_PRESS } from "./lib/notices.js";
import { liveDisplay } from "./liveDisplay.js";
import { showNotice } from "./notifications.js";

const CONNECT_TIMEOUT_MS = 15_000;
/** Long enough for the desktop's next projection to reach the activity before iOS suspends the app. */
const SETTLE_MS = 3_000;

/** The projection once the link is online, connecting first when a button press woke the app. */
function onlineProjection(link: RemoteLink): Promise<RuntimeProjection | undefined> {
  return new Promise((resolve) => {
    let stop: () => void = () => {};
    const timer = setTimeout(() => finish(undefined), CONNECT_TIMEOUT_MS);
    function finish(projection: RuntimeProjection | undefined) {
      clearTimeout(timer);
      stop();
      resolve(projection);
    }
    function check() {
      const { state, projection } = link.getSnapshot();
      if (state.kind === "online") finish(projection);
      else if (state.kind === "blocked") finish(undefined);
    }
    stop = link.subscribe(check);
    if (link.getSnapshot().state.kind !== "online") link.start();
    check();
  });
}

/** Answers with whether the desktop took it. */
async function press(link: RemoteLink, target: string): Promise<boolean> {
  const threadId = liveThread(target);
  if (!threadId) return false;
  const desktop = link.getSnapshot().pairing.desktopName;
  const projection = await onlineProjection(link);
  if (!projection) {
    await showNotice({ title: `Could not reach ${desktop}`, body: "Open ZLI Remote to try again." }, threadId);
    return false;
  }
  const command = liveCommand(projection, target, liveDisplay.room);
  if (!command) {
    // A background press cannot open the app itself, so the notice says so, and a tap on it does.
    await showNotice(REFUSED_PRESS, threadId);
    return false;
  }
  const outcome = await sendCommand(link, command, `The answer did not reach ${desktop}.`);
  if (!outcome.ok) await showNotice({ title: "That did not go through", body: outcome.error }, threadId);
  return outcome.ok;
}

/**
 * Keeps the lock screen, Dynamic Island, or Android notification in step with the desktop, runs the
 * buttons pressed there, and opens the agent, or the chats when several work, when the status itself is tapped.
 */
export function useLiveStatus(onOpen: (target: Target) => void, onOpenChats: () => void): void {
  const link = useLink();
  const open = useRef(onOpen);
  open.current = onOpen;
  const openChats = useRef(onOpenChats);
  openChats.current = onOpenChats;
  const presses = useRef(new LivePresses());

  useEffect(() => {
    let featured: string | undefined;
    // Unknown at launch: an activity from before may still be up and has to go if nothing is live.
    let shown: string | undefined = "";
    let seen: readonly unknown[] = [];
    let needsYou = false;
    const render = () => {
      const snapshot = link.getSnapshot();
      if (!snapshot.projection && snapshot.state.kind !== "blocked") return;
      const background = AppState.currentState !== "active";
      const now = [quietProjection(link), snapshot.state.kind, background];
      // A working agent's status says nothing about what it writes. A waiting one's shows its last reply.
      if (!needsYou && now.every((part, index) => part === seen[index])) return;
      seen = now;
      const status =
        snapshot.state.kind === "blocked" ? undefined : liveStatus(snapshot.projection, liveDisplay.room, featured);
      featured = status?.threadId;
      needsYou = status?.needsYou === true;
      presses.current.show(status, Date.now());
      if (!status) {
        if (shown !== undefined) void liveDisplay.hide().catch(() => {});
        shown = undefined;
        // Nothing left to follow, so the open connection would only cost battery.
        if (background && liveDisplay.keepsAppRunning) link.pause();
        return;
      }
      const key = JSON.stringify([status, background]);
      if (key === shown) return;
      shown = key;
      void liveDisplay.show(status, { background }).catch((error: unknown) => {
        console.warn("The live status did not update", error);
      });
    };
    render();
    const stopLink = link.subscribe(render);
    const appState = AppState.addEventListener("change", render);
    return () => {
      stopLink();
      appState.remove();
      if (shown !== undefined) void liveDisplay.hide().catch(() => {});
    };
  }, [link]);

  useEffect(() => {
    const subscription = liveDisplay.onAction((target) => {
      if (!presses.current.begin(target, Date.now())) return;
      void press(link, target)
        .catch(() => false)
        .then((sent) => {
          if (!sent) presses.current.end(target);
          setTimeout(() => {
            // By now the desktop's answer has replaced the button that was pressed.
            if (sent) presses.current.end(target);
            // A press from the lock screen woke the app; on iOS the connection would die with it.
            if (AppState.currentState !== "active" && !liveDisplay.keepsAppRunning) link.pause();
          }, SETTLE_MS);
        });
    });
    return () => subscription.remove();
  }, [link]);

  useEffect(() => {
    const openLink = (url: string | null | undefined) => {
      if (url === CHATS_LINK) return openChats.current();
      const target = agentFromLink(url);
      if (target) open.current(target);
    };
    void Linking.getInitialURL().then(openLink, () => {});
    const subscription = Linking.addEventListener("url", (event) => openLink(event.url));
    return () => subscription.remove();
  }, []);
}
