import { CLOUD_PROVIDER_PLANS, MAX_REMOTE_MACHINES, type MachineSummary } from "@zli-v2/contracts";
import { useState } from "react";

import { useRuntime, useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { requestSettings } from "../settings/openSettings.js";
import { SettingsGroup, SettingsPageHeader, SettingsSkeleton } from "../settings/SettingsLayout.js";
import { useMobileAccess } from "../settings/useMobileAccess.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { MenuButton, type MenuItem } from "../ui/Menu.js";
import { StateText } from "../ui/StateText.js";
import { CloudLogo } from "./CloudLogo.js";
import { HostAgents } from "./HostAgents.js";
import { requestHostFolder, useMachineControls } from "./MachineSwitcher.js";
import { canShow, machineStatus } from "./machineStatus.js";
import { NearbyComputers } from "./nearby/NearbyComputers.js";
import { askApi } from "./nearby/nearby.js";
import { NewSandboxSettings } from "./newSandbox/NewSandboxSettings.js";
import { formatPeerGrant, PeerSharePanel } from "./PeerSharePanel.js";
import "../forges/forges.css";
import "../settings/providers.css";

/** Settings -> Machines: this computer, paired ZLI desktops, SSH hosts, cloud sandboxes, and host sharing. */
export function MachinesSection() {
  const { bridge } = useRuntime();
  const projects = useRuntimeSelector((current) => current?.projects) ?? [];
  const [error, setError] = useState<string>();
  const controls = useMachineControls(bridge?.machine, setError);
  const mobileAccess = useMobileAccess();
  const { view, identity, remotes, canAddMore, busy } = controls;
  const machine = bridge?.machine;
  const nearby = askApi(machine?.peer);
  const sshRemotes = remotes.filter((entry) => entry.kind === "ssh" && !entry.cloud);
  const activeSsh = view?.machines.find(
    (entry) => entry.kind === "ssh" && !entry.cloud && entry.machineId === identity?.machineId,
  );
  const guidedTarget =
    activeSsh ?? sshRemotes.find((entry) => entry.link !== "connected" || entry.problem !== undefined);
  const pairedCount = mobileAccess.state.status === "ready" ? mobileAccess.state.value.devices.length : undefined;

  return (
    <>
      <SettingsPageHeader title="Machines">
        Where agents run. This computer is always here. Open a sandbox or server, pair another ZLI desktop, or connect
        an SSH server. Its chats show in the sidebar, and you can pick it for a new chat.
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
          <SettingsSkeleton label="Checking machines" surface="list" count={2} icon />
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
                onOpen={() => controls.openSandbox(entry)}
              />
            ))}
          </ul>
        )}
        {machine?.cloud && view ? (
          <div className="account-add machine-add">
            <button type="button" disabled={busy} onClick={() => controls.openAdd("cloud")}>
              <Icon name="globe" size={18} />
              <span className="account-add-label">Cloud machines</span>
              <span className="account-add-hint">Create, open, or delete machines, and add API keys</span>
            </button>
          </div>
        ) : null}
        {machine && view && canAddMore ? (
          <div className="account-add machine-add">
            <button type="button" disabled={busy} onClick={() => controls.openAdd()}>
              <Icon name="plus" size={18} />
              <span className="account-add-label">Add a remote machine</span>
              <span className="account-add-hint">Another ZLI desktop, or your own server over SSH</span>
            </button>
          </div>
        ) : null}
      </SettingsGroup>
      <p className="forge-footnote">
        ZLI remembers up to {MAX_REMOTE_MACHINES} remote machines. A new computer needs your approval once, on that
        computer.
      </p>

      {identity?.kind === "local" && nearby ? <NearbyComputers peer={nearby} /> : null}

      {identity?.kind === "local" && machine?.sandbox && machine.cloud ? (
        <NewSandboxSettings sandbox={machine.sandbox} cloud={machine.cloud} />
      ) : null}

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

      {identity &&
      identity.kind !== "local" &&
      view?.machines.some((entry) => entry.machineId === identity.machineId && entry.link === "connected") ? (
        <HostAgents label={identity.label} />
      ) : null}

      {identity?.kind === "local" && machine?.peer ? <PeerSharePanel machine={machine} projects={projects} /> : null}

      {identity?.kind === "local" && bridge?.mobileAccess ? (
        <SettingsGroup title="Phone access" bare>
          <ul className="forge-list" aria-label="Phone access">
            <li className="forge-row">
              <Icon name="smartphone" size={18} className="machine-settings-icon" />
              <div className="forge-copy">
                <div className="forge-title">
                  <span className="forge-name">Phone access (LAN pairing)</span>
                </div>
                <p className="forge-detail">
                  {pairedCount === undefined
                    ? "Pair a phone with a QR code on your local network."
                    : pairedCount === 0
                      ? "No paired phones yet."
                      : `${pairedCount} paired ${pairedCount === 1 ? "phone" : "phones"}.`}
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
            <span>4. Open the host, pick a project folder, and verify agents</span>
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
  onOpen,
}: {
  entry: MachineSummary;
  current: boolean;
  busy: boolean;
  actions: MenuItem[];
  onShow(): void;
  onOpen(): void;
}) {
  const status = machineStatus(entry);
  const local = entry.kind === "local";
  const peer = entry.peer;
  const cloudLabel = entry.cloud ? CLOUD_PROVIDER_PLANS[entry.cloud.provider].displayName : undefined;
  const peerPlatform = peer
    ? peer.hostPlatform === "macos"
      ? "macOS"
      : peer.hostPlatform === "windows"
        ? "Windows"
        : "Linux"
    : undefined;
  const peerDetail = peer
    ? [
        formatPeerGrant(peer.grant),
        peer.lastTransport ? `via ${peer.lastTransport === "relay" ? "Relay" : "LAN"}` : undefined,
        peer.fingerprint,
      ]
        .filter(Boolean)
        .join(" · ")
    : undefined;

  return (
    <li
      className={`forge-row machine-settings-row${local ? "" : " is-remote"}${entry.cloud && entry.link === "failed" ? " is-error" : ""}`}
    >
      {entry.cloud ? (
        <CloudLogo provider={entry.cloud.provider} />
      ) : (
        <Icon name={local || peer ? "monitor" : "terminal"} size={18} className="machine-settings-icon" />
      )}
      <div className="forge-copy">
        <div className="forge-title">
          <span className="forge-name">{entry.label}</span>
          {cloudLabel ? <Badge tone="quiet">{cloudLabel}</Badge> : null}
          {peerPlatform ? <Badge tone="quiet">{peerPlatform}</Badge> : null}
          {peer ? (
            <Badge tone={peer.grant.mode === "full" ? "warning" : "quiet"}>{formatPeerGrant(peer.grant)}</Badge>
          ) : null}
        </div>
        <p className="forge-detail" {...(status.detail ? { title: status.detail } : {})}>
          {local
            ? "Agents and folders on this computer"
            : (status.detail ??
              peerDetail ??
              (entry.cloud
                ? `Agents and folders on this ${CLOUD_PROVIDER_PLANS[entry.cloud.provider].kind}`
                : entry.host))}
        </p>
      </div>
      <div className="forge-side">
        <StateText tone={status.tone} busy={status.busy === true}>
          {status.text}
        </StateText>
        {entry.cloud && entry.link !== "connected" ? (
          <Button size="sm" disabled={busy || status.busy === true} onClick={onOpen}>
            Open
          </Button>
        ) : current ? null : (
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
