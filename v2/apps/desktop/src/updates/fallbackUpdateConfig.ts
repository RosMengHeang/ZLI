import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FALLBACK_APP_UPDATE_YML = [
  "provider: github",
  "owner: RosMengHeang",
  "repo: ZLI",
  "releaseType: draft",
  "updaterCacheDirName: zli-updater",
  "",
].join("\n");

/**
 * Packaged builds ship app-update.yml inside the app bundle. When that file is missing (for
 * example, an unpacked build or a moved/damaged macOS bundle), electron-updater fails with ENOENT
 * on checkForUpdates and downloadUpdate. Writing a fallback copy in userData lets checks and
 * downloads proceed without touching the app bundle.
 */
export function ensureUpdateConfigPath(options: {
  resourcesPath: string;
  fallbackDir: string;
  isPackaged: boolean;
}): string | undefined {
  if (!options.isPackaged) return undefined;
  const bundledPath = join(options.resourcesPath, "app-update.yml");
  if (existsSync(bundledPath)) return undefined;
  mkdirSync(options.fallbackDir, { recursive: true });
  const fallbackPath = join(options.fallbackDir, "app-update.yml");
  writeFileSync(fallbackPath, FALLBACK_APP_UPDATE_YML, "utf8");
  return fallbackPath;
}
