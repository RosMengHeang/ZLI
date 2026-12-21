import { buildGitHubIssueUrl, extractErrorDetails } from "@zli-v2/contracts";
import { useEffect, useRef, useState } from "react";

import { openExternalLink } from "../review/links.js";
import { getBridge } from "../runtime/bridge.js";
import { Button } from "./Button.js";
import { Dialog } from "./Dialog.js";

const IGNORED_MESSAGES = [/ResizeObserver loop/iu, /^Script error\.?$/iu];
const DEDUPE_WINDOW_MS = 60_000;

type ActiveCrash = {
  source: string;
  error: unknown;
  message: string;
  stack?: string | undefined;
};

export function shouldIgnoreRendererError(message: string, stack?: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return true;
  if (IGNORED_MESSAGES.some((pattern) => pattern.test(trimmed)) && !stack) return true;
  return /ResizeObserver loop/iu.test(trimmed);
}

export async function openGitHubBugReport(source: string, error: unknown): Promise<void> {
  const bridge = getBridge();
  const version = await bridge?.app
    .getVersion()
    .then((v) => v || undefined)
    .catch(() => undefined);
  const platform = typeof navigator !== "undefined" ? navigator.platform || navigator.userAgent : undefined;
  const url = buildGitHubIssueUrl({ source, error, version, platform });
  if (bridge?.app.openExternal) {
    await openExternalLink(bridge, url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * Listens for uncaught renderer errors and unhandled promise rejections and offers a one-click
 * prefilled GitHub bug report dialog.
 */
export function CrashReportDialog() {
  const [crash, setCrash] = useState<ActiveCrash | undefined>(undefined);
  const recentRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const capture = (source: string, error: unknown) => {
      const details = extractErrorDetails(error);
      if (shouldIgnoreRendererError(details.message, details.stack)) return;
      const key = `${source}:${details.message}`;
      const now = Date.now();
      const previous = recentRef.current.get(key);
      if (previous !== undefined && now - previous < DEDUPE_WINDOW_MS) return;
      recentRef.current.set(key, now);
      setCrash((current) => current ?? { source, error, message: details.message, stack: details.stack });
    };

    const onError = (event: ErrorEvent) => {
      capture("Renderer", event.error ?? event.message);
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      capture("Unhandled promise", event.reason);
    };

    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  if (!crash) return null;

  return (
    <Dialog
      label="Unexpected error"
      title="Something went wrong"
      subtitle="ZLI ran into an unexpected error. Send it as a GitHub issue so we can fix it."
      size="sm"
      stacked
      scrimLabel="Dismiss error dialog"
      onClose={() => setCrash(undefined)}
    >
      <div className="dialog-body">
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the message scrolls, and keyboard users need to reach it. */}
        <pre className="dialog-error-detail" tabIndex={0}>
          {crash.message}
        </pre>
      </div>
      <div className="dialog-footer">
        <Button size="sm" onClick={() => setCrash(undefined)}>
          Dismiss
        </Button>
        <Button size="sm" icon="reload" onClick={() => window.location.reload()}>
          Reload window
        </Button>
        <Button
          size="sm"
          variant="primary"
          icon="externalLink"
          onClick={() => {
            void openGitHubBugReport(crash.source, crash.error);
          }}
        >
          Report on GitHub
        </Button>
      </div>
    </Dialog>
  );
}
