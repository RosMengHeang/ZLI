import { type ReactElement, Suspense } from "react";

import { getBridge, type ZliBridge } from "./runtime/bridge.js";
import { CrashReportDialog } from "./ui/CrashReportDialog.js";
import { ErrorBoundary } from "./ui/ErrorBoundary.js";
import { lazyPane } from "./ui/lazyPane.js";
import { TooltipLayer } from "./ui/Tooltip.js";

const LazyAppShell = lazyPane(() => import("./shell/AppShell.js").then((module) => module.AppShell));
const LazyMobileDeviceWindow = lazyPane(() =>
  import("./mobile/MobileDeviceWindow.js").then((module) => module.MobileDeviceWindow),
);

/** The device a pop-out window shows, or undefined in the app's own window. */
function popOutDevice(search: string): string | undefined {
  const params = new URLSearchParams(search);
  return (params.get("view") === "mobile-device" && params.get("deviceId")) || undefined;
}

/**
 * Loads the code rootView is about to show. Rendering before it is here would show the empty fallback first, and
 * React then keeps the window blank for 300 ms more. A failed load is left for rootView, which reports it.
 */
export async function loadRootView(search: string): Promise<void> {
  const view = popOutDevice(search) ? LazyMobileDeviceWindow : LazyAppShell;
  await view.preload().catch(() => undefined);
}

/**
 * What the renderer shows. The desktop app loads the same page for a pop-out device window, with
 * ?view=mobile-device&deviceId=... in place of the whole app.
 */
export function rootView(search: string, bridge: ZliBridge | undefined = getBridge()): ReactElement {
  const deviceId = popOutDevice(search);
  if (deviceId)
    return (
      <ErrorBoundary label="Device window">
        <Suspense fallback={null}>
          <LazyMobileDeviceWindow mobile={bridge?.mobile} deviceId={deviceId} />
          <TooltipLayer />
        </Suspense>
        <CrashReportDialog />
      </ErrorBoundary>
    );
  return (
    <ErrorBoundary label="Workspace">
      <Suspense fallback={null}>
        <LazyAppShell />
      </Suspense>
      {/* Outside Suspense so errors are caught while the lazy shell is still loading. */}
      <CrashReportDialog />
    </ErrorBoundary>
  );
}
