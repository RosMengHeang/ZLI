import * as Updates from "expo-updates";
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { AppUpdater, type UpdateState } from "./lib/appUpdates.js";
import type { RemoteLink } from "./lib/link.js";
import { liveStatus } from "./lib/liveStatus.js";
import { liveDisplay } from "./liveDisplay.js";

/** One for the whole app, so Settings shows and steers the same update the app looks for by itself. */
const updater = new AppUpdater({
  download: async () => {
    const check = await Updates.checkForUpdateAsync();
    if (!check.isAvailable) return false;
    return (await Updates.fetchUpdateAsync()).isNew;
  },
  apply: () => Updates.reloadAsync(),
});

const updateNow = () => void updater.updateNow();

/** Where the app is with updates, and a way to get the newest one now. */
export function useUpdateStatus(): { enabled: boolean; state: UpdateState; updateNow: () => void } {
  const state = useSyncExternalStore(updater.subscribe, updater.getState);
  return { enabled: Updates.isEnabled, state, updateNow };
}

/**
 * Moves the app onto new updates published to its channel with `eas update`. Builds without
 * expo-updates turned on, such as development ones, skip this.
 */
export function useAppUpdates(link: RemoteLink): void {
  useEffect(() => {
    if (!Updates.isEnabled) return;
    void updater.onVisible();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void updater.onVisible();
      else if (state === "background") {
        // On Android a busy agent keeps the app running for its live status; restarting then would drop it.
        const live = liveDisplay.keepsAppRunning && liveStatus(link.getSnapshot().projection) !== undefined;
        if (!live) void updater.onHidden();
      }
    });
    return () => subscription.remove();
  }, [link]);
}
