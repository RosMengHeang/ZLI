import type { MobileDevice, MobilePopOut, MobileSetupStatus } from "@zli-v2/contracts";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import type { MobileBridge } from "../runtime/bridge.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { EmptyState, LoadingState, PaneHeader } from "../ui/Pane.js";
import { Switch } from "../ui/Switch.js";
import { DeviceScreen } from "./DeviceScreen.js";
import { DeviceSettingsDrawer } from "./dev/conditions/DeviceSettingsDrawer.js";
import type { MobileDevContext } from "./dev/context.js";
import { MobileDevBanners } from "./dev/MobileDevBanners.js";
import { MobileProjectView } from "./dev/MobileProjectView.js";
import { useWorkspace } from "./dev/workspace/useWorkspace.js";
import { ExpoBanner } from "./ExpoBanner.js";
import { LeaseBanner } from "./LeaseBanner.js";
import { MobileControls } from "./MobileControls.js";
import { MobileLogsDrawer } from "./MobileLogsDrawer.js";
import { MobileSetup } from "./MobileSetup.js";
import { MobileToolbar } from "./MobileToolbar.js";
import {
  accelerationProblem,
  androidNeedsInstall,
  androidSituation,
  type DevServerHint,
  deviceKindLabel,
  errorText,
  expoServer,
  formatElapsed,
  leaseNotice,
  phoneStateHint,
  pickDevice,
  type ScreenMode,
  SLOW_BOOT_MS,
  slowBootNote,
} from "./mobile.js";
import { PhoneConnections } from "./PhoneConnections.js";
import { copyScreenshot, saveScreenshot } from "./screenshots.js";
import { useClock } from "./useClock.js";
import { useDeviceFrame } from "./useDeviceFrame.js";
import { useDeviceZoom } from "./useDeviceZoom.js";
import { useMobileSettings } from "./useMobileSettings.js";
import { useNotice } from "./useNotice.js";
import { VirtualDevices } from "./VirtualDevices.js";
import "./mobile.css";

/** A device an agent booted or drove, which the pane should show once it is in the list. */
export type MobileReveal = { deviceId: string; key: number };

const SELECTED_KEY = "zli.mobile.device.v1";
const DEVICE_SETTINGS_KEY = "zli.mobile.device-settings.v1";
/** How often the agent lease banner rechecks its countdown. */
const LEASE_TICK_MS = 15_000;

type Busy = "boot" | "shutdown" | "lease" | "screenshot" | "popout" | "disconnect";

export function MobilePane({
  reveal,
  devServers = [],
  worktreeId,
  worktreeName,
  popOutRequest,
  onPopOutRequestDone,
  onOpenTerminal,
}: {
  reveal?: MobileReveal | undefined;
  /** The worktree the current agent works in, for its proposals and the project check. */
  worktreeId?: string | undefined;
  /** That worktree's branch, so the project check can name what it looks at. */
  worktreeName?: string | undefined;
  /** The current worktree's dev servers, newest first, so the pane can offer to open Expo on a device. */
  devServers?: readonly DevServerHint[] | undefined;
  /** Set to pop the selected device out into its own window once the device list is in. */
  popOutRequest?: number | undefined;
  onPopOutRequestDone?: (() => void) | undefined;
  /** Opens the terminal drawer, where commands the person runs from a proposal appear. */
  onOpenTerminal?: (() => void) | undefined;
}) {
  const { bridge } = useRuntime();
  const mobile = bridge?.mobile;
  if (!mobile)
    return (
      <div className="tool-pane mobile-pane">
        <PaneHeader icon="smartphone" title="Mobile" />
        <EmptyState
          icon="smartphone"
          title="Devices need the desktop app"
          detail="Emulators and simulators run on your computer. Open this workspace in the ZLI desktop app to boot and drive them."
        />
      </div>
    );
  return (
    <MobilePaneBody
      mobile={mobile}
      reveal={reveal}
      devServers={devServers}
      worktreeId={worktreeId}
      worktreeName={worktreeName}
      popOutRequest={popOutRequest}
      onPopOutRequestDone={onPopOutRequestDone}
      onOpenTerminal={onOpenTerminal}
    />
  );
}

function MobilePaneBody({
  mobile,
  reveal,
  devServers,
  worktreeId,
  worktreeName,
  popOutRequest,
  onPopOutRequestDone,
  onOpenTerminal,
}: {
  mobile: MobileBridge;
  reveal: MobileReveal | undefined;
  devServers: readonly DevServerHint[];
  worktreeId: string | undefined;
  worktreeName: string | undefined;
  popOutRequest: number | undefined;
  onPopOutRequestDone: (() => void) | undefined;
  onOpenTerminal: (() => void) | undefined;
}) {
  const [devices, setDevices] = useState<MobileDevice[]>();
  const [devicesError, setDevicesError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [status, setStatus] = useState<MobileSetupStatus>();
  const [statusError, setStatusError] = useState<string>();
  const { settings, error: settingsError, setAgentTools } = useMobileSettings(mobile);
  const [selectedId, setSelectedIdState] = useState<string | undefined>(() => readSelected());
  /** A view over the device: setup from the wrench, to add a virtual device or a phone, or the project check. */
  const [setupFor, setSetupFor] = useState<"setup" | "new-device" | "connect-phone" | "project">();
  const showSetup = setupFor !== undefined;
  const showProject = setupFor === "project";
  /** Actions still running. A set, because cancelling a boot overlaps the boot it stops. */
  const [busy, setBusy] = useState<ReadonlySet<Busy>>(() => new Set());
  const [actionError, setActionError] = useState<string>();
  const [notice, showNotice] = useNotice();
  const takeOverRef = useRef<HTMLButtonElement>(null);
  const [screenMode, setScreenMode] = useState<ScreenMode>();
  /** The worktree's own Metro port, so the Expo banner prefers its server over another worktree's. */
  const { workspace } = useWorkspace(mobile.dev?.workspace, worktreeId);
  /** When each device was first seen booting, so the elapsed time survives re-renders and device switches. */
  const bootStartsRef = useRef(new Map<string, number>());
  /** Devices the person cancelled, whose boot call then fails on purpose. */
  const cancelledRef = useRef(new Set<string>());

  const setSelectedId = useCallback((deviceId: string) => {
    setSelectedIdState(deviceId);
    setActionError(undefined);
    try {
      window.localStorage.setItem(SELECTED_KEY, deviceId);
    } catch {
      // Without storage the pane falls back to a running device next time.
    }
  }, []);

  const refreshDevices = useCallback(async () => {
    setRefreshing(true);
    try {
      setDevices(await mobile.devices());
      setDevicesError(undefined);
    } catch (cause) {
      setDevicesError(errorText(cause, "The device list could not be read."));
    } finally {
      setRefreshing(false);
    }
  }, [mobile]);

  const refreshStatus = useCallback(
    async (options?: { recheckAcceleration?: boolean }) => {
      try {
        setStatus(await mobile.status(options));
        setStatusError(undefined);
      } catch (cause) {
        setStatusError(errorText(cause, "ZLI could not check what is installed."));
      }
    },
    [mobile],
  );

  useEffect(() => {
    const unsubscribe = mobile.onDevices((next) => {
      setDevices(next);
      setDevicesError(undefined);
    });
    void refreshDevices();
    void refreshStatus();
    return unsubscribe;
  }, [mobile, refreshDevices, refreshStatus]);

  const revealKey = reveal?.key;
  const revealId = reveal?.deviceId;
  // biome-ignore lint/correctness/useExhaustiveDependencies: each reveal key selects its device once.
  useEffect(() => {
    if (revealId) {
      setSelectedId(revealId);
      setSetupFor(undefined);
    }
  }, [revealKey]);

  useEffect(() => {
    const booting = new Set(
      devices?.filter((candidate) => candidate.state === "booting").map(({ deviceId }) => deviceId),
    );
    for (const deviceId of bootStartsRef.current.keys())
      if (!booting.has(deviceId)) bootStartsRef.current.delete(deviceId);
  }, [devices]);

  const device = devices ? pickDevice(devices, selectedId) : undefined;
  const agentLeaseEnds = device?.lease?.kind === "agent" && device.lease.expiresAt !== undefined;
  const now = useClock(device?.state === "booting" ? 1_000 : agentLeaseEnds ? LEASE_TICK_MS : undefined);
  let bootElapsed: number | undefined;
  if (device?.state === "booting") {
    const starts = bootStartsRef.current;
    if (!starts.has(device.deviceId)) starts.set(device.deviceId, Date.now());
    bootElapsed = Math.max(0, now - (starts.get(device.deviceId) ?? now));
  }
  const lease = device ? leaseNotice(device, { now }) : undefined;
  const agentHolds = lease?.kind === "agent";
  const needsAndroid = status ? androidNeedsInstall(status.android) : false;
  const acceleration = status ? accelerationProblem(status.android) : undefined;

  const [zoom, setZoom] = useDeviceZoom(device?.deviceId);
  const [showFrame, setShowFrame] = useDeviceFrame();
  const [deviceSettingsOpen, setDeviceSettingsOpenState] = useState(readDeviceSettingsOpen);
  const setDeviceSettingsOpen = (open: boolean) => {
    setDeviceSettingsOpenState(open);
    try {
      window.sessionStorage.setItem(DEVICE_SETTINGS_KEY, open ? "open" : "closed");
    } catch {
      // Without storage the drawer starts closed next time.
    }
  };
  /** Devices shown in their own desktop window, which this pane then does not stream. */
  const [popOuts, setPopOuts] = useState<readonly MobilePopOut[]>([]);
  useEffect(() => {
    const unsubscribe = mobile.onPopOuts?.(setPopOuts);
    mobile.popOuts?.().then(setPopOuts, () => undefined);
    return unsubscribe;
  }, [mobile]);
  const poppedOut = device ? popOuts.some((entry) => entry.deviceId === device.deviceId) : false;

  const run = async (kind: Busy, operation: () => Promise<unknown>, fallback: string) => {
    setBusy((current) => new Set(current).add(kind));
    setActionError(undefined);
    try {
      await operation();
    } catch (cause) {
      setActionError(errorText(cause, fallback));
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(kind);
        return next;
      });
    }
  };

  const nudgeTakeOver = useCallback(() => takeOverRef.current?.focus(), []);

  const popOut = (target: MobileDevice) => {
    const open = mobile.popOut;
    if (!open) return;
    void run(
      "popout",
      async () => setPopOuts(await open(target.deviceId)),
      `${target.name} could not open in its own window.`,
    );
  };
  const bringBack = (target: MobileDevice) => {
    const close = mobile.closePopOut;
    if (!close) return;
    void run("popout", async () => setPopOuts(await close(target.deviceId)), "ZLI could not close the window.");
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: each request pops out once the device list is in.
  useEffect(() => {
    if (popOutRequest === undefined || !devices) return;
    onPopOutRequestDone?.();
    if (!device) return;
    if (device.state === "online") popOut(device);
    else setActionError(`${device.name} needs to be running to open in its own window.`);
  }, [popOutRequest, devices !== undefined]);

  const bootDevice = (target: MobileDevice) =>
    void run(
      "boot",
      async () => {
        cancelledRef.current.delete(target.deviceId);
        try {
          await mobile.boot(target.deviceId);
        } catch (cause) {
          if (!cancelledRef.current.has(target.deviceId)) throw cause;
        } finally {
          cancelledRef.current.delete(target.deviceId);
        }
      },
      `${target.name} did not boot.`,
    );

  const cancelBoot = (target: MobileDevice) => {
    cancelledRef.current.add(target.deviceId);
    void run(
      "shutdown",
      async () => {
        try {
          await mobile.shutdown(target.deviceId);
        } catch (cause) {
          cancelledRef.current.delete(target.deviceId);
          throw cause;
        }
      },
      `${target.name} could not be stopped.`,
    );
  };

  const saveShot = (target: MobileDevice) =>
    run(
      "screenshot",
      async () => showNotice(`Saved ${await saveScreenshot(mobile, target)}`),
      "The screenshot could not be taken.",
    );

  const copyShot = (target: MobileDevice) =>
    run(
      "screenshot",
      async () => {
        await copyScreenshot(mobile, target);
        showNotice("Copied the screenshot.");
      },
      "The screenshot could not be copied.",
    );

  const setupView = (
    <div className="mobile-scroll">
      {statusError ? (
        <EmptyState icon="alert" tone="danger" title="Setup could not be checked" detail={statusError}>
          <Button size="sm" icon="reload" onClick={() => void refreshStatus()}>
            Try again
          </Button>
        </EmptyState>
      ) : status ? (
        <MobileSetup
          mobile={mobile}
          status={status}
          noDevices={devices?.length === 0}
          devices={devices ?? []}
          startOn={setupFor === "connect-phone" ? "phone" : "emulator"}
          virtualDevices={
            // Until the first device exists, the setup card above creates it along with anything it needs. Devices that
            // cannot start here are still listed, so they can be deleted.
            !needsAndroid || (androidSituation(status.android) === "create" && devices?.some(isAndroidVirtual)) ? (
              <VirtualDevices
                // Setup adds a device, so the list is read again once Android is ready.
                key={needsAndroid ? "setup" : "ready"}
                mobile={mobile}
                devices={devices ?? []}
                focusCreate={setupFor === "new-device"}
                booting={busy.has("boot")}
                onBoot={(target) => {
                  setSelectedId(target.deviceId);
                  setSetupFor(undefined);
                  bootDevice(target);
                }}
                onChanged={() => {
                  void refreshDevices();
                  void refreshStatus();
                }}
              />
            ) : undefined
          }
          phones={
            mobile.pairWifi ? (
              <PhoneConnections
                mobile={mobile}
                devices={devices ?? []}
                adbFound={status.android.adb.found}
                focusConnect={setupFor === "connect-phone"}
                onConnected={(result) => {
                  setSelectedId(result.deviceId);
                  setSetupFor(undefined);
                  showNotice(result.message);
                  void refreshDevices();
                }}
                onChanged={() => void refreshDevices()}
              />
            ) : undefined
          }
          onRecheck={refreshStatus}
        />
      ) : (
        <LoadingState label="Checking what is installed" />
      )}
    </div>
  );

  const devContext: MobileDevContext = {
    mobile,
    worktreeId,
    worktreeName,
    device,
    online: device?.state === "online",
    agentHolds,
    devServers,
    onError: setActionError,
    onNotice: showNotice,
    ...(onOpenTerminal ? { onOpenTerminal } : {}),
  };

  let body: ReactNode;
  // The key remounts the view on a worktree switch, so nothing one worktree asked for can land in another.
  if (showProject)
    body = <MobileProjectView key={worktreeId ?? "none"} context={devContext} onClose={() => setSetupFor(undefined)} />;
  else if (!devices && devicesError)
    body = (
      <EmptyState icon="alert" tone="danger" title="Devices could not be listed" detail={devicesError}>
        <Button size="sm" icon="reload" loading={refreshing} onClick={() => void refreshDevices()}>
          Try again
        </Button>
      </EmptyState>
    );
  else if (!devices) body = <LoadingState label="Looking for devices" />;
  else if (showSetup) body = setupView;
  else if (!device)
    body =
      status && !needsAndroid ? (
        <EmptyState
          icon="smartphone"
          title="No devices found"
          detail={
            <>
              The Android SDK and its virtual devices are installed, but none are listed. Refresh to look again, or
              connect an Android phone with USB debugging turned on.
              <span className="mobile-empty-note">
                {status.android.sdkRoot ? `ZLI uses the SDK in ${status.android.sdkRoot}. ` : null}To use another SDK,
                set ANDROID_HOME and restart ZLI.
              </span>
            </>
          }
        >
          <Button size="sm" icon="reload" loading={refreshing} onClick={() => void refreshDevices()}>
            Refresh
          </Button>
        </EmptyState>
      ) : (
        setupView
      );
  else body = deviceBody(device);

  function deviceBody(shown: MobileDevice): ReactNode {
    if (shown.state === "online" && poppedOut)
      return (
        <EmptyState icon="externalLink" title={`${shown.name} is open in its own window.`}>
          <Button size="sm" loading={busy.has("popout")} onClick={() => bringBack(shown)}>
            Bring it back
          </Button>
          <Button size="sm" variant="ghost" onClick={() => popOut(shown)}>
            Show the window
          </Button>
        </EmptyState>
      );
    if (shown.state === "online")
      return (
        <DeviceScreen
          key={shown.deviceId}
          mobile={mobile}
          device={shown}
          inputBlocked={agentHolds}
          onBlockedInput={nudgeTakeOver}
          onModeChange={setScreenMode}
          zoom={zoom}
          showFrame={showFrame}
        />
      );
    if (shown.state === "booting")
      return (
        <EmptyState
          media={<span className="spinner" aria-hidden="true" />}
          title={`Booting ${shown.name}${bootElapsed === undefined ? "" : `, ${formatElapsed(bootElapsed)}`}`}
          detail={
            shown.kind === "physical" ? undefined : (
              <>
                The first boot of a new virtual device can take a few minutes.
                {bootElapsed !== undefined && bootElapsed >= SLOW_BOOT_MS ? (
                  <span className="mobile-empty-note">{slowBootNote(shown)}</span>
                ) : null}
              </>
            )
          }
        />
      );
    if (shown.state === "shutdown")
      return (
        <EmptyState
          icon="smartphone"
          title={`${shown.name} is off`}
          detail={
            shown.kind === "physical"
              ? "Turn the phone on and unlock it."
              : "Boot it to show its screen here. Agents can boot it too."
          }
        >
          {shown.kind === "physical" ? null : (
            <Button
              variant="primary"
              size="sm"
              icon="play"
              loading={busy.has("boot")}
              onClick={() => bootDevice(shown)}
            >
              Boot
            </Button>
          )}
        </EmptyState>
      );
    if (shown.state === "unauthorized")
      return (
        <EmptyState
          icon="shield"
          title={`${shown.name} is waiting for approval`}
          detail={`${phoneStateHint(shown) ?? "Unlock the phone and accept the prompt to trust this computer."} The phone appears here once it is allowed.`}
        >
          <Button size="sm" icon="reload" loading={refreshing} onClick={() => void refreshDevices()}>
            Refresh
          </Button>
        </EmptyState>
      );
    return (
      <EmptyState
        icon="alert"
        title={`${shown.name} is not responding`}
        detail={
          shown.kind === "physical"
            ? `adb lists it as offline. ${phoneStateHint(shown) ?? "Reconnect it, then refresh."}`
            : "adb lists it as offline. Restart the emulator, then refresh."
        }
      >
        <Button size="sm" icon="reload" loading={refreshing} onClick={() => void refreshDevices()}>
          Refresh
        </Button>
        {shown.connection === "wifi" && mobile.pairWifi ? (
          <Button size="sm" variant="ghost" onClick={() => setSetupFor("connect-phone")}>
            Connect again
          </Button>
        ) : null}
      </EmptyState>
    );
  }

  const android = device?.platform === "android";
  const virtual = device ? device.kind !== "physical" : false;
  const online = device?.state === "online";
  const expo = expoServer(devServers, workspace?.metroPort);

  return (
    <div className="tool-pane mobile-pane">
      <PaneHeader icon="smartphone" title="Mobile" detail={device && !showSetup ? deviceKindLabel(device) : undefined}>
        {mobile.popOut && device && !showSetup ? (
          <IconButton
            icon="externalLink"
            size="sm"
            iconSize={14}
            label="Pop out"
            tooltip={
              !online
                ? `${device.name} needs to be running to open in its own window`
                : poppedOut
                  ? "Show its window"
                  : "Open this device in its own window"
            }
            disabled={!online || busy.has("popout")}
            onClick={() => popOut(device)}
          />
        ) : null}
        <IconButton
          icon="reload"
          size="sm"
          iconSize={14}
          label="Refresh devices"
          disabled={refreshing}
          onClick={() => {
            void refreshDevices();
            void refreshStatus();
          }}
        />
        <IconButton
          icon="gauge"
          size="sm"
          iconSize={14}
          label="Project check"
          tooltip={showProject ? "Back to the device" : "Check this project's mobile setup"}
          pressed={showProject}
          onClick={() => setSetupFor((current) => (current === "project" ? undefined : "project"))}
        />
        <IconButton
          icon="wrench"
          size="sm"
          iconSize={14}
          label="Setup"
          tooltip={showSetup && !showProject ? "Back to the device" : "Android and iOS setup"}
          pressed={showSetup && !showProject}
          disabled={!devices}
          onClick={() => setSetupFor((current) => (current && current !== "project" ? undefined : "setup"))}
        />
      </PaneHeader>
      {devices && !showSetup ? (
        <MobileToolbar
          devices={devices}
          device={device}
          bootElapsedMs={bootElapsed}
          screenMode={screenMode}
          zoom={zoom}
          onZoom={setZoom}
          booting={busy.has("boot")}
          stopping={busy.has("shutdown")}
          onSelect={setSelectedId}
          onNewDevice={() => setSetupFor("new-device")}
          onConnectPhone={mobile.pairWifi ? () => setSetupFor("connect-phone") : undefined}
          disconnecting={busy.has("disconnect")}
          onDisconnect={
            mobile.disconnectWifi && device
              ? () =>
                  void run(
                    "disconnect",
                    async () => {
                      await mobile.disconnectWifi?.(device.deviceId);
                      showNotice(`Disconnected ${device.name}.`);
                    },
                    `${device.name} could not be disconnected.`,
                  )
              : undefined
          }
          onBoot={() => device && bootDevice(device)}
          onShutdown={() =>
            device && void run("shutdown", () => mobile.shutdown(device.deviceId), `${device.name} did not shut down.`)
          }
          onCancel={() => device && cancelBoot(device)}
        />
      ) : null}
      {!showSetup && devices && devices.length > 0 && needsAndroid && !devices.some(isAndroidVirtual) ? (
        <div className="banner banner-info">
          <Icon name="smartphone" size={14} />
          <span className="banner-message">The Android emulator is not set up on this computer.</span>
          <div className="banner-actions">
            <Button size="xs" onClick={() => setSetupFor("setup")}>
              Set it up
            </Button>
          </div>
        </div>
      ) : null}
      {!showSetup && device && android && virtual && acceleration ? (
        <div className="banner banner-warning">
          <Icon name="alert" size={14} />
          <span className="banner-message">{acceleration}</span>
        </div>
      ) : null}
      {!showSetup && device && lease ? (
        <LeaseBanner
          lease={lease}
          busy={busy.has("lease")}
          takeOverRef={takeOverRef}
          onTakeOver={() =>
            void run("lease", () => mobile.takeOver(device.deviceId), "ZLI could not give you control.")
          }
          onRelease={() =>
            void run("lease", () => mobile.release(device.deviceId), "ZLI could not hand the device back.")
          }
        />
      ) : null}
      {device && online && expo && !showSetup ? (
        <ExpoBanner
          mobile={mobile}
          worktreeId={worktreeId}
          device={device}
          server={expo}
          inputBlocked={agentHolds}
          onBlockedInput={nudgeTakeOver}
          onError={setActionError}
          onNotice={showNotice}
        />
      ) : null}
      {!showSetup || showProject ? <MobileDevBanners context={devContext} /> : null}
      {actionError && (!showSetup || showProject) ? (
        <div className="banner banner-danger" role="alert">
          <Icon name="alert" size={14} />
          <span className="banner-message">{actionError}</span>
        </div>
      ) : null}
      <div className="mobile-notice" role="status">
        {notice && (!showSetup || showProject) ? (
          <div key={notice.key} className="banner banner-info">
            <Icon name="check" size={14} />
            <span className="banner-message">{notice.text}</span>
          </div>
        ) : null}
      </div>
      {devicesError && devices ? (
        <div className="banner banner-danger" role="alert">
          <Icon name="alert" size={14} />
          <span className="banner-message">{devicesError}</span>
        </div>
      ) : null}
      <div className="mobile-body">{body}</div>
      {device && online && !showSetup && !poppedOut ? (
        <MobileControls
          key={device.deviceId}
          mobile={mobile}
          device={device}
          inputBlocked={agentHolds}
          onBlockedInput={nudgeTakeOver}
          onError={setActionError}
          onNotice={showNotice}
          screenshotBusy={busy.has("screenshot")}
          onScreenshot={() => void saveShot(device)}
          onCopyScreenshot={() => void copyShot(device)}
          canRotate={android || status?.host.os === "macos"}
          showFrame={showFrame}
          onShowFrame={setShowFrame}
          {...(mobile.dev?.conditions
            ? { deviceSettingsOpen, onDeviceSettings: () => setDeviceSettingsOpen(!deviceSettingsOpen) }
            : {})}
        />
      ) : null}
      {device && online && !showSetup && !poppedOut && deviceSettingsOpen && mobile.dev?.conditions ? (
        <DeviceSettingsDrawer
          key={`settings-${device.deviceId}`}
          conditions={mobile.dev.conditions}
          doctor={mobile.dev.doctor}
          worktreeId={worktreeId}
          device={device}
          inputBlocked={agentHolds}
          onBlockedInput={nudgeTakeOver}
          onClose={() => setDeviceSettingsOpen(false)}
        />
      ) : null}
      {device && online && !showSetup ? (
        <MobileLogsDrawer
          key={`logs-${device.deviceId}`}
          mobile={mobile}
          device={device}
          inputBlocked={agentHolds}
          onBlockedInput={nudgeTakeOver}
          onNotice={showNotice}
        />
      ) : null}
      <div className="mobile-footer">
        <Switch
          label="Let agents use devices"
          {...(settingsError ? { hint: settingsError } : {})}
          checked={settings?.agentTools ?? false}
          disabled={!settings}
          onChange={setAgentTools}
        />
      </div>
    </div>
  );
}

function isAndroidVirtual(device: MobileDevice): boolean {
  return device.platform === "android" && device.kind === "emulator";
}

function readDeviceSettingsOpen(): boolean {
  try {
    return window.sessionStorage.getItem(DEVICE_SETTINGS_KEY) === "open";
  } catch {
    return false;
  }
}

function readSelected(): string | undefined {
  try {
    return window.localStorage.getItem(SELECTED_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}
