import type { RuntimeProjection } from "@zli-v2/contracts";
import { useCallback, useState } from "react";

import { providerDisplayName } from "../agent/providers.js";
import type { NotificationSettings } from "../runtime/bridge.js";
import { useExternalStore } from "../runtime/useExternalStore.js";
import { type AgentSession, sessionTitle } from "../sessions/sessions.js";
import type { PaletteCommand } from "./CommandPalette.js";
import { type SidePane, sidePaneIcon } from "./Topbar.js";

export type WorkspaceSpace = { width: number; height: number; gutter: number };

const NARROW_WINDOW = "(max-width: 720px)";

/** The icon on a panel's tab. */
export const panelIcon = (pane: SidePane) =>
  pane === "pullRequest"
    ? "pullRequest"
    : pane === "sideChat"
      ? "message"
      : pane === "start"
        ? "plus"
        : sidePaneIcon[pane];

export function notificationCommands(
  settings: NotificationSettings | undefined,
  update: (patch: Partial<NotificationSettings>) => void,
): PaletteCommand[] {
  if (!settings) return [];
  return [
    {
      label: settings.enabled ? "Turn off agent notifications" : "Turn on agent notifications",
      icon: "bell",
      group: "App",
      action: () => update({ enabled: !settings.enabled }),
    },
    ...(settings.enabled
      ? [
          {
            label: settings.sound ? "Mute notification sound" : "Play a sound with notifications",
            icon: "bell" as const,
            group: "App" as const,
            action: () => update({ sound: !settings.sound }),
          },
        ]
      : []),
  ];
}

/** The agent's task and provider. A chat with no messages yet is titled by its provider, so that shows once. */
export function renameSubtitle(session: AgentSession, projection: RuntimeProjection): string {
  const provider = providerDisplayName(session.provider, projection.providers);
  const title = sessionTitle(session, projection.messages, projection.providers);
  return title === provider ? provider : `${title} · ${provider}`;
}

/** The content width of an element, kept current as it resizes. */
export function useElementWidth<T extends HTMLElement>(): [(element: T | null) => void, number | undefined] {
  const [width, setWidth] = useState<number>();
  const ref = useCallback((element: T | null) => {
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** The content box the agent grid shares with the terminal drawer and the side panel, and the gutter between them. */
export function useWorkspaceSpace(): [(element: HTMLElement | null) => void, WorkspaceSpace | undefined] {
  const [space, setSpace] = useState<WorkspaceSpace>();
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) return;
    const measure = () => {
      // An element that is not laid out (as in jsdom) has no size to fit panels into.
      if (element.clientWidth === 0 && element.clientHeight === 0) return;
      const style = getComputedStyle(element);
      const next = {
        width: Math.floor(
          element.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight),
        ),
        height: Math.floor(
          element.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom),
        ),
        gutter: Number.parseFloat(style.getPropertyValue("--zli-gutter")) || 0,
      };
      setSpace((current) =>
        current?.width === next.width && current.height === next.height && current.gutter === next.gutter
          ? current
          : next,
      );
    };
    // Measuring on attach, during the commit, means a remembered size that no longer fits is never painted.
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, space];
}

/** Whether the window is too narrow for the sidebar and the work side by side, which zooming in can cause. */
export function useNarrowWindow(): boolean {
  return useExternalStore(
    (onChange) => {
      if (typeof window.matchMedia !== "function") return () => undefined;
      const query = window.matchMedia(NARROW_WINDOW);
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => typeof window.matchMedia === "function" && window.matchMedia(NARROW_WINDOW).matches,
  );
}

/**
 * Whether anything was said in any of the session's chats. A session whose chats are all empty, as after
 * moving a new chat to another agent, can still move to another folder, since nothing would be lost.
 */
export function sessionHasMessages(
  session: AgentSession,
  messages: readonly { threadId: string; role: string }[] | undefined,
): boolean {
  const threads = new Set<string>((session.threads ?? []).map((thread) => thread.threadId));
  return (messages ?? []).some(
    (message) => (message.role === "user" || message.role === "agent") && threads.has(message.threadId),
  );
}
