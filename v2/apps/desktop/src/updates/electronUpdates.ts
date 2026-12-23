import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { UpdateAutoInstallInput } from "@zli-v2/contracts";
import { app, type BrowserWindow, ipcMain, Menu } from "electron";

import { macAppMenu } from "../app/appMenu.js";
import { ensureUpdateConfigPath } from "./fallbackUpdateConfig.js";
import { type UpdaterLike, UpdateService } from "./UpdateService.js";
import { UpdateSettingsStore } from "./UpdateSettingsStore.js";
import {
  canReplaceMacBundle,
  macAppBundle,
  readUnsignedMacInstallError,
  startUnsignedMacInstall,
  unsignedMacInstallPaths,
} from "./unsignedMacInstall.js";

/**
 * scripts/build.mjs sets this to true when ZLI_MAC_SIGNED=1. Signed builds install through Squirrel.Mac.
 * Unsigned builds replace ZLI.app from the downloaded zip instead.
 */
declare const __ZLI_MAC_SIGNED__: boolean | undefined;

/** Checks now and shows the answer in Settings > Updates, for "Check for Updates…" in the menus. */
export type ShowUpdates = () => void;

/**
 * Starts the update checks and wires the renderer's update controls. Call once the main window
 * exists and before the renderer loads.
 */
export async function registerUpdates(options: {
  window: BrowserWindow;
  settingsPath: string;
  openExternal(url: string): Promise<unknown>;
  prepareToInstall(): Promise<void>;
  showWindow(): void;
  log(level: "info" | "warn" | "error", message: string): void;
}): Promise<ShowUpdates> {
  const { window } = options;
  const settings = new UpdateSettingsStore(options.settingsPath);
  await settings.load();
  const signedMac = typeof __ZLI_MAC_SIGNED__ === "boolean" && __ZLI_MAC_SIGNED__;
  const bundle = process.platform === "darwin" ? macAppBundle(process.execPath) : undefined;
  const replaceBundle = bundle !== undefined && !signedMac && canReplaceMacBundle(bundle);
  const installPaths = unsignedMacInstallPaths(options.settingsPath);
  // A swap that failed after the previous process exited is the message this launch shows.
  const installError = await readUnsignedMacInstallError(installPaths.errorPath);
  if (installError) await settings.update({ installError });
  const service = new UpdateService({
    loadUpdater: async () => {
      const updater = (await import("electron-updater")).default.autoUpdater;
      try {
        const fallbackConfig = ensureUpdateConfigPath({
          resourcesPath: process.resourcesPath,
          fallbackDir: dirname(options.settingsPath),
          isPackaged: app.isPackaged,
        });
        if (fallbackConfig) {
          updater.updateConfigPath = fallbackConfig;
          options.log("warn", `app-update.yml was missing from resources; using fallback config at ${fallbackConfig}`);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        options.log("warn", `could not prepare fallback app-update.yml: ${detail}`);
      }
      return updater as unknown as UpdaterLike;
    },
    platform: process.platform,
    isPackaged: app.isPackaged,
    env: process.env,
    currentVersion: app.getVersion(),
    macCanAutoInstall: signedMac,
    ...(replaceBundle && bundle
      ? {
          isBundleAvailable: () => existsSync(bundle),
          installUnsignedMac: (zipPath: string, { reopen }: { reopen: boolean }) =>
            startUnsignedMacInstall({
              zipPath,
              bundlePath: bundle,
              pid: process.pid,
              logPath: installPaths.logPath,
              errorPath: installPaths.errorPath,
              reopen,
            }),
        }
      : {}),
    // app.exit skips before-quit, which would shut the daemon down a second time. The helper waits for this pid.
    exit: () => app.exit(0),
    settings,
    openExternal: options.openExternal,
    prepareToInstall: options.prepareToInstall,
    // The app's processes are already stopped, so skip before-quit and start fresh.
    relaunch: () => {
      app.relaunch();
      app.exit(0);
    },
    log: options.log,
  });
  service.subscribe((status) => {
    if (!window.isDestroyed()) window.webContents.send("zli:updates:status", status);
  });

  ipcMain.handle("zli:updates:get-status", () => service.status());
  ipcMain.handle("zli:updates:check", () => service.check());
  ipcMain.handle("zli:updates:download", () => service.download());
  ipcMain.handle("zli:updates:install", () => service.quitAndInstall());
  ipcMain.handle("zli:updates:open-release", () => service.openReleasePage());
  ipcMain.handle("zli:updates:set-auto-install", (_event, input: unknown) =>
    service.setAutoInstall(UpdateAutoInstallInput.parse(input).autoInstall),
  );
  ipcMain.handle("zli:updates:whats-new", () => service.whatsNew() ?? null);
  ipcMain.handle("zli:updates:dismiss-whats-new", () => service.dismissWhatsNew());
  app.on("will-quit", () => {
    service.installDownloadedOnQuit();
    service.stop();
  });

  const showUpdates = () => {
    options.showWindow();
    if (!window.isDestroyed()) window.webContents.send("zli:updates:show");
    void service.check();
  };
  if (process.platform === "darwin") Menu.setApplicationMenu(Menu.buildFromTemplate(macAppMenu(showUpdates)));

  service.start();
  return showUpdates;
}
