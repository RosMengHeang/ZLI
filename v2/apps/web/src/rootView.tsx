import { lazy, type ReactElement, Suspense } from "react";

import { getBridge, type ZliBridge } from "./runtime/bridge.js";
import { CrashReportDialog } from "./ui/CrashReportDialog.js";
import { ErrorBoundary } from "./ui/ErrorBoundary.js";
import { TooltipLayer } from "./ui/Tooltip.js";

const LazyAppShell = lazy(() => import("./shell/AppShell.js").then((module) => ({ default: module.AppShell })));
const LazyMobileDeviceWindow = lazy(() =>
  import("./mobile/MobileDeviceWindow.js").then((module) => ({ default: module.MobileDeviceWindow })),
);

/**
 * What the renderer shows. The desktop app loads the same page for a pop-out device window, with
 * ?view=mobile-device&deviceId=... in place of the whole app.
 */
export function rootView(search: string, bridge: ZliBridge | undefined = getBridge()): ReactElement {
  const params = new URLSearchParams(search);
  const deviceId = params.get("deviceId");
  if (params.get("view") === "mobile-device" && deviceId)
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
