import { CLOUD_PROVIDER_PLANS, type MachineSummary } from "@zli-v2/contracts";
import { useState } from "react";

import { useRuntime } from "../runtime/RuntimeProvider.js";
import { requestSettings } from "../settings/openSettings.js";
import { SettingsGroup, SettingsPageHeader } from "../settings/SettingsLayout.js";
import { useMobileAccess } from "../settings/useMobileAccess.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { MenuButton, type MenuItem } from "../ui/Menu.js";
import { HostAgents } from "./HostAgents.js";
import { requestHostFolder, useMachineControls } from "./MachineSwitcher.js";
import { canShow, machineStatus } from "./machineStatus.js";
import "../forges/forges.css";
import "../settings/providers.css";

/** Settings -> Machines: this computer, SSH hosts, cloud sandboxes, guided setup, and approved device pairing. */
export function MachinesSection() {
  const { bridge } = useRuntime();
  const [error, setError] = useState<string>();
  const controls = useMachineControls(bridge?.machine, setError);
  const mobileAccess = useMobileAccess();
  const { view, identity, remotes, canAddMore, busy } = controls;
  const machine = bridge?.machine;
  const activeRemote = view?.machines.find((entry) => entry.kind === "ssh" && entry.machineId === identity?.machineId);
  const guidedTarget =
    activeRemote ?? remotes.find((entry) => entry.link !== "connected" || entry.problem !== undefined);
  const pairedCount = mobileAccess.state.status === "ready" ? mobileAccess.state.value.devices.length : undefined;

  return (
    <>
      <SettingsPageHeader title="Machines">
        Where agents run. This computer is always here. Add an SSH server or a cloud sandbox (InstaBox or Boat.dev) to
        run agents remotely and switch to it from any project card or New agent.
      </SettingsPageHeader>
      <SettingsGroup title="Machines" bare>
        {error ? (
          <p className="inline-error" role="alert">
            <Icon name="alert" size={13} />
            {error}
          </p>
        ) : null}
        {!machine ? (
          <p className="settings-empty">Machines are available in the desktop app.</p>
        ) : !view ? (
          <p className="loading-line">
            <span className="spinner" aria-hidden="true" />
            Checking machines
          </p>
        ) : (
          <ul className="forge-list machine-list" aria-label="Machines">
            {view.machines.map((entry) => (
              <MachineSettingsRow
                key={entry.machineId}
                entry={entry}
                current={entry.machineId === identity?.machineId}
                busy={busy}
                actions={controls.hostActions(entry)}
                onShow={() => controls.switchTo(entry)}
              />
            ))}
          </ul>
        )}
        {machine && view && canAddMore ? (
          <div className="account-add machine-add">
            <button type="button" disabled={busy} onClick={() => controls.openAdd()}>
              <Icon name="plus" size={18} />
              <span className="account-add-label">Add a remote machine</span>
              <span className="account-add-hint">SSH server, InstaBox free cloud, or Boat.dev VM</span>
            </button>
          </div>
        ) : null}
      </SettingsGroup>
      <p className="forge-footnote">
        ZLI keeps up to 10 remote machines (SSH servers and cloud sandboxes). It asks before connecting, installing its
        runtime, or provisioning cloud compute.
      </p>

      {machine && guidedTarget ? (
        <SettingsGroup title={`Setup status: ${guidedTarget.label}`} bare>
          <GuidedSetupChecklist
            entry={guidedTarget}
            isShown={guidedTarget.machineId === identity?.machineId}
            busy={busy}
            onCheckHostKey={() => controls.setDialog({ kind: "host-key", machine: guidedTarget })}
            onSignIn={() => controls.setDialog({ kind: "sign-in", machine: guidedTarget })}
            onConnect={() => controls.connectGuided(guidedTarget.machineId)}
            onStart={() => controls.run(() => machine.start(guidedTarget.machineId))}
            onShow={() => controls.switchTo(guidedTarget)}
            onOpenFolder={requestHostFolder}
          />
        </SettingsGroup>
      ) : null}

      {identity?.kind === "ssh" &&
      view?.machines.some((entry) => entry.machineId === identity.machineId && entry.link === "connected") ? (
        <HostAgents label={identity.label} />
      ) : null}

      {identity?.kind !== "ssh" && bridge?.mobileAccess ? (
        <SettingsGroup title="Approved device pairing" bare>
          <ul className="forge-list" aria-label="Approved device pairing">
            <li className="forge-row">
              <Icon name="smartphone" size={18} className="machine-settings-icon" />
              <div className="forge-copy">
                <div className="forge-title">
                  <span className="forge-name">Phone access (LAN pairing)</span>
                </div>
                <p className="forge-detail">
                  {pairedCount === undefined
                    ? "Pair a phone with a QR code and explicit desktop approval on your local network."
                    : pairedCount === 0
                      ? "No paired devices yet. Off-LAN relay requires a deployed ZLI_RELAY_URL worker."
                      : `${pairedCount} paired ${pairedCount === 1 ? "device" : "devices"}. Off-LAN relay requires a deployed ZLI_RELAY_URL worker.`}
                </p>
              </div>
              <div className="forge-side">
                <Button size="sm" onClick={() => requestSettings("phoneAccess")}>
                  Manage pairing
                </Button>
              </div>
            </li>
          </ul>
        </SettingsGroup>
      ) : null}

      {controls.dialogs}
    </>
  );
}

function GuidedSetupChecklist({
  entry,
  isShown,
  busy,
  onCheckHostKey,
  onSignIn,
  onConnect,
  onStart,
  onShow,
  onOpenFolder,
}: {
  entry: MachineSummary;
  isShown: boolean;
  busy: boolean;
  onCheckHostKey(): void;
  onSignIn(): void;
  onConnect(): void;
  onStart(): void;
  onShow(): void;
  onOpenFolder(): void;
}) {
  const hostKeyOk = entry.problem?.code !== "host-unknown" && entry.problem?.code !== "host-key-changed";
  const authOk = hostKeyOk && entry.problem?.code !== "auth-failed";
  const runtimeOk = entry.link === "connected" && entry.runtime === "running";

  return (
    <div className="machine-guide-card">
      <ol className="machine-guide-steps">
        <li className={`machine-guide-step${hostKeyOk ? " is-done" : ""}`}>
          <span className="machine-guide-step-copy">
            <Icon name={hostKeyOk ? "check" : "shieldCheck"} size={14} />
            <span>1. Verify host key</span>
          </span>
          {entry.problem?.code === "host-unknown" ? (
            <Button size="xs" variant="primary" disabled={busy} onClick={onCheckHostKey}>
              Check host key
            </Button>
          ) : null}
        </li>
        <li className={`machine-guide-step${authOk && entry.link !== "idle" ? " is-done" : ""}`}>
          <span className="machine-guide-step-copy">
            <Icon name={authOk && entry.link !== "idle" ? "check" : "lock"} size={14} />
            <span>2. Authenticate over SSH</span>
          </span>
          {entry.problem?.code === "auth-failed" && entry.address ? (
            <Button size="xs" variant="primary" disabled={busy} onClick={onSignIn}>
              Sign in with password
            </Button>
          ) : null}
        </li>
        <li className={`machine-guide-step${runtimeOk ? " is-done" : ""}`}>
          <span className="machine-guide-step-copy">
            <Icon name={runtimeOk ? "check" : "terminal"} size={14} />
            <span>3. Reuse or install ZLI runtime (~/.zli)</span>
          </span>
          {!runtimeOk && hostKeyOk && authOk ? (
            entry.runtime === "stopped" ? (
              <Button size="xs" variant="primary" disabled={busy} onClick={onStart}>
                Start runtime
              </Button>
            ) : (
              <Button size="xs" variant="primary" disabled={busy} onClick={onConnect}>
                {entry.link === "disconnected" ? "Reconnect" : "Connect"}
              </Button>
            )
          ) : null}
        </li>
        <li className={`machine-guide-step${isShown && runtimeOk ? " is-done" : ""}`}>
          <span className="machine-guide-step-copy">
            <Icon name={isShown && runtimeOk ? "check" : "folderPlus"} size={14} />
            <span>4. Switch to host, pick a project folder, and verify agents</span>
          </span>
          {runtimeOk && !isShown ? (
            <Button size="xs" variant="primary" disabled={busy} onClick={onShow}>
              Show machine
            </Button>
          ) : runtimeOk && isShown ? (
            <Button size="xs" disabled={busy} onClick={onOpenFolder}>
              Open folder
            </Button>
          ) : null}
        </li>
      </ol>
    </div>
  );
}

function MachineSettingsRow({
  entry,
  current,
  busy,
  actions,
  onShow,
}: {
  entry: MachineSummary;
  current: boolean;
  busy: boolean;
  actions: MenuItem[];
  onShow(): void;
}) {
  const status = machineStatus(entry);
  const local = entry.kind === "local";
  const cloudLabel = entry.cloud ? CLOUD_PROVIDER_PLANS[entry.cloud.provider].displayName : undefined;
  return (
    <li className={`forge-row machine-settings-row${local ? "" : " is-remote"}`}>
      <Icon name={local ? "monitor" : entry.cloud ? "globe" : "terminal"} size={18} className="machine-settings-icon" />
      <div className="forge-copy">
        <div className="forge-title">
          <span className="forge-name">{entry.label}</span>
          {cloudLabel ? <Badge tone="quiet">{cloudLabel}</Badge> : null}
        </div>
        <p className="forge-detail" {...(status.detail ? { title: status.detail } : {})}>
          {local
            ? "Agents and folders on this computer"
            : (status.detail ?? (entry.cloud ? `${cloudLabel} · ${entry.cloud.remoteId}` : entry.host))}
        </p>
      </div>
      <div className="forge-side">
        <Badge tone={status.tone} dot={!status.busy} spinner={status.busy === true}>
          {status.text}
        </Badge>
        {current ? null : (
          <Button size="sm" disabled={busy || !canShow(entry)} onClick={onShow}>
            Show
          </Button>
        )}
        {actions.length > 0 ? (
          <MenuButton
            label={`Actions for ${entry.label}`}
            size="sm"
            variant="ghost"
            disabled={busy}
            items={() => actions}
          />
        ) : null}
      </div>
    </li>
  );
}
