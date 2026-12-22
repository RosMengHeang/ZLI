import { NativeModule, requireOptionalNativeModule } from "expo";

import { agentLink, type LiveAction, type LiveDisplay } from "./lib/liveStatus.js";

type NativeStatus = {
  agent: string;
  state: string;
  detail: string;
  badge: string;
  others?: string;
  needsYou: boolean;
  url: string;
  actions: LiveAction[];
};

declare class LiveStatusModule extends NativeModule<{ onAction: (event: { target: string }) => void }> {
  show(status: NativeStatus): Promise<void>;
  hide(): Promise<void>;
}

// The module lives in modules/zli-live-status; Expo Go does not have it.
const native = requireOptionalNativeModule<LiveStatusModule>("ZliLiveStatus");

/**
 * An ongoing notification from a foreground service, which also keeps the app and its connection
 * running. Android 16 promotes it to a Live Update in the status bar.
 */
export const liveDisplay: LiveDisplay = {
  keepsAppRunning: native !== null,
  // Buttons show only on the expanded notification. This is four lines of it on a 320 dp wide screen, text at 200%.
  room: 46,
  show: async (status) => {
    await native?.show({
      agent: status.agent,
      state: status.state,
      detail: status.detail,
      badge: status.badge,
      ...(status.others ? { others: status.others } : {}),
      needsYou: status.needsYou,
      url: agentLink(status.threadId),
      // Android only lets a tap on the notification itself open the app, which it does.
      actions: status.actions.filter((action) => action.kind !== "open"),
    });
  },
  hide: async () => {
    await native?.hide();
  },
  onAction: (listener) => native?.addListener("onAction", (event) => listener(event.target)) ?? { remove: () => {} },
};
