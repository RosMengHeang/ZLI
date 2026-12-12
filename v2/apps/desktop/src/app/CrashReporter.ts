import { buildGitHubIssueUrl, extractErrorDetails } from "@zli-v2/contracts";

export type CrashDialogOptions = {
  type: "error";
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink: true;
};

export type CrashReporterDeps = {
  showMessageBox(options: CrashDialogOptions): Promise<{ response: number }>;
  openExternal(url: string): Promise<unknown>;
  getVersion(): string;
  platform: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /** Skips native dialogs in automated tests so modal prompts never hang a run. */
  isTest?: boolean;
  now?: () => number;
};

export type CrashReportOptions = {
  source: string;
  error: unknown;
  fatal?: boolean;
  onReload?: () => void;
  onQuit?: () => void;
};

const DEDUPE_WINDOW_MS = 30_000;

/**
 * Surfaces unexpected desktop errors in a native dialog with a one-click "Report on GitHub"
 * action. Re-entrancy and deduplication guards keep crash loops from stacking OS dialogs.
 */
export class CrashReporter {
  private showing = false;
  private readonly recent = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly deps: CrashReporterDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  async report(options: CrashReportOptions): Promise<void> {
    const details = extractErrorDetails(options.error);
    this.deps.log?.("error", `[${options.source}] ${details.message}`);
    if (this.deps.isTest) {
      if (options.fatal) options.onQuit?.();
      return;
    }

    const key = `${options.source}:${details.message}`;
    const now = this.now();
    for (const [seenKey, seenAt] of this.recent) {
      if (now - seenAt >= DEDUPE_WINDOW_MS) this.recent.delete(seenKey);
    }
    const lastSeen = this.recent.get(key);
    if (!options.fatal && lastSeen !== undefined && now - lastSeen < DEDUPE_WINDOW_MS) {
      return;
    }
    this.recent.set(key, now);

    if (this.showing) {
      if (options.fatal) options.onQuit?.();
      return;
    }

    this.showing = true;
    try {
      const buttons = options.onReload
        ? ["Report on GitHub", "Reload window", "Dismiss"]
        : options.fatal
          ? ["Report on GitHub", "Quit"]
          : ["Report on GitHub", "Dismiss"];
      const cancelId = buttons.length - 1;
      const heading = options.fatal ? "ZLI could not continue" : "ZLI ran into an unexpected error";
      const response = await this.deps
        .showMessageBox({
          type: "error",
          message: heading,
          detail: `${details.message}\n\nYou can send this error as a prefilled issue on GitHub.`,
          buttons,
          defaultId: 0,
          cancelId,
          noLink: true,
        })
        .then(
          (result) => result.response,
          (error: unknown) => {
            this.deps.log?.("warn", `could not show the error dialog: ${extractErrorDetails(error).message}`);
            return cancelId;
          },
        );

      if (response === 0) {
        // report() runs from the unhandledRejection hook, so it must never reject itself.
        try {
          const url = buildGitHubIssueUrl({
            source: options.source,
            error: options.error,
            version: this.deps.getVersion(),
            platform: this.deps.platform,
          });
          await this.deps.openExternal(url);
        } catch (error) {
          this.deps.log?.("warn", `could not open the GitHub issue: ${extractErrorDetails(error).message}`);
        }
      } else if (options.onReload && response === 1) {
        // A reload that crashes again right away must be able to ask again instead of leaving a dead window.
        this.recent.delete(key);
        options.onReload();
        return;
      }
    } finally {
      this.showing = false;
      if (options.fatal) options.onQuit?.();
    }
  }
}
