import type { OpenInApp, OpenInKind } from "@zli-v2/contracts";
import { useCallback, useEffect, useState } from "react";

import { useRuntime } from "../runtime/RuntimeProvider.js";
import { Icon, type IconName } from "../ui/Icon.js";
import { Menu, type MenuItem, type MenuRequest } from "../ui/Menu.js";
import type { AppLogo } from "./openInLogos.js";

const STORAGE_KEY = "zli.openIn.v1";
const GAP = 4;

const KIND_ICONS: Record<OpenInKind, IconName> = {
  editor: "code",
  agent: "bot",
  terminal: "terminal",
  files: "folderOpen",
};
const KIND_ORDER: readonly OpenInKind[] = ["editor", "agent", "terminal", "files"];

function readPreferred(): string | undefined {
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function writePreferred(appId: string): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, appId);
  } catch {
    // Storage can be unavailable; the choice still holds until the window closes.
  }
}

/** The app the main button opens: the one picked last, else the first editor, else the file manager. */
export function primaryApp(apps: readonly OpenInApp[], preferred: string | undefined): OpenInApp | undefined {
  return apps.find((app) => app.id === preferred) ?? apps.find((app) => app.kind === "editor") ?? apps[0];
}

/** Menu entries grouped by kind, with a rule between groups. */
export function openInMenuItems(apps: readonly OpenInApp[], open: (app: OpenInApp) => void): MenuItem[] {
  const items: MenuItem[] = [];
  for (const kind of KIND_ORDER) {
    const group = apps.filter((app) => app.kind === kind);
    if (group.length === 0) continue;
    if (items.length > 0) items.push({ separator: true });
    for (const app of group) {
      items.push({ label: app.name, media: <AppMark app={app} />, run: () => open(app) });
    }
  }
  return items;
}

function errorText(cause: unknown, app: OpenInApp): string {
  const message = cause instanceof Error ? cause.message : "";
  // Electron prefixes errors thrown in the main process with the IPC channel.
  const plain = message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
  return plain || `${app.name} could not open this folder.`;
}

let appLogos: Readonly<Record<string, AppLogo>> = {};

/** The bundled logos, loaded only where some app has no icon from the system: they are large, and macOS has them all. */
export async function loadAppLogos(apps: readonly OpenInApp[]): Promise<void> {
  if (apps.some((app) => !app.icon)) appLogos = (await import("./openInLogos.js")).APP_LOGOS;
}

const logoUrls = new Map<string, string>();

function logoUrl(appId: string, svg: string): string {
  let url = logoUrls.get(appId);
  if (!url) {
    url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    logoUrls.set(appId, url);
  }
  return url;
}

/**
 * The app's icon from the system when there is one (macOS and Windows), else its bundled logo, else a
 * generic icon for its kind.
 */
export function AppMark({ app }: { app: OpenInApp }) {
  if (app.icon) {
    return <img className="app-mark" src={app.icon} alt="" width={16} height={16} draggable={false} />;
  }
  const logo = appLogos[app.id];
  if (!logo) return <Icon name={KIND_ICONS[app.kind]} size={13} />;
  const url = logoUrl(app.id, logo.svg);
  return logo.mono ? (
    <span
      className="app-mark is-mono"
      aria-hidden="true"
      style={{ maskImage: `url("${url}")`, WebkitMaskImage: `url("${url}")` }}
    />
  ) : (
    <img className="app-mark" src={url} alt="" width={16} height={16} draggable={false} />
  );
}

/** Opens the worktree folder in an editor or another app; the arrow picks which one. Desktop only. */
export function OpenInButton({
  worktreeId,
  onError,
  row = false,
}: {
  worktreeId: string;
  onError(message: string): void;
  /** A full-width "Open in <app>" row with the app picker at its end, as in the environment card. */
  row?: boolean;
}) {
  const { bridge } = useRuntime();
  const openIn = bridge?.openIn;
  const [apps, setApps] = useState<OpenInApp[]>();
  const [preferred, setPreferred] = useState(readPreferred);
  const [menu, setMenu] = useState<MenuRequest>();
  const closeMenu = useCallback(() => setMenu(undefined), []);

  const refresh = useCallback(() => {
    if (!openIn) return;
    void openIn
      .apps()
      .then(async (found) => {
        // An app without its logo still opens; it shows a plain icon.
        await loadAppLogos(found).catch(() => undefined);
        setApps(found);
      })
      .catch(() => setApps((current) => current ?? []));
  }, [openIn]);
  useEffect(refresh, [refresh]);

  if (!openIn || !apps || apps.length === 0) return null;
  const primary = primaryApp(apps, preferred);
  if (!primary) return null;

  const open = (app: OpenInApp) => {
    setPreferred(app.id);
    writePreferred(app.id);
    openIn.open(worktreeId, app.id).catch((cause: unknown) => onError(errorText(cause, app)));
  };

  const openMenu = (anchor: HTMLElement) => {
    if (menu) {
      closeMenu();
      return;
    }
    refresh();
    const rect = anchor.getBoundingClientRect();
    setMenu({
      x: rect.right,
      y: rect.bottom + GAP,
      align: "end",
      anchor,
      label: "Open in",
      items: openInMenuItems(apps, open),
    });
  };

  if (row) {
    return (
      <div className="env-row open-in-row">
        <button type="button" className="open-in-row-main" onClick={() => open(primary)}>
          <AppMark app={primary} />
          <span className="env-row-label">Open in {primary.name}</span>
        </button>
        <button
          type="button"
          className="open-in-row-more"
          aria-label="Open in another app"
          aria-haspopup="menu"
          aria-expanded={!!menu}
          data-tooltip={menu ? undefined : "Open in another app"}
          onClick={(event) => openMenu(event.currentTarget)}
        >
          <Icon name="chevronDown" size={13} />
        </button>
        {menu ? <Menu request={menu} onClose={closeMenu} /> : null}
      </div>
    );
  }

  return (
    <div className="open-in">
      <button
        type="button"
        className="btn btn-ghost btn-sm open-in-main"
        aria-label={`Open in ${primary.name}`}
        data-tooltip={`Open in ${primary.name}`}
        onClick={() => open(primary)}
      >
        <AppMark app={primary} />
      </button>
      <button
        type="button"
        className="btn btn-ghost btn-sm open-in-more"
        aria-label="Open in another app"
        aria-haspopup="menu"
        aria-expanded={!!menu}
        data-tooltip={menu ? undefined : "Open in another app"}
        onClick={(event) => {
          if (menu) {
            closeMenu();
            return;
          }
          refresh();
          const anchor = event.currentTarget;
          const rect = anchor.getBoundingClientRect();
          setMenu({
            x: rect.right,
            y: rect.bottom + GAP,
            align: "end",
            anchor,
            label: "Open in",
            items: openInMenuItems(apps, open),
          });
        }}
      >
        <Icon name="chevronDown" size={12} />
      </button>
      {menu ? <Menu request={menu} onClose={closeMenu} /> : null}
    </div>
  );
}
