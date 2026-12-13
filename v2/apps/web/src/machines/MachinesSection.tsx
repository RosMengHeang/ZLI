import type { MachineSummary } from "@zli-v2/contracts";
import { useState } from "react";

import { useRuntime } from "../runtime/RuntimeProvider.js";
import { SettingsGroup, SettingsPageHeader } from "../settings/SettingsLayout.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { MenuButton, type MenuItem } from "../ui/Menu.js";
import { HostAgents } from "./HostAgents.js";
import { useMachineControls } from "./MachineSwitcher.js";
import { canShow, machineStatus } from "./machineStatus.js";
import "../forges/forges.css";
import "../settings/providers.css";

/** Settings → Machines: this computer and the remote host, what each is doing, and the actions on the host. */
export function MachinesSection() {
  const { bridge } = useRuntime();
  const [error, setError] = useState<string>();
  const controls = useMachineControls(bridge?.machine, setError);
  const { view, identity, remote, busy } = controls;
  const machine = bridge?.machine;

  return (
    <>
      <SettingsPageHeader title="Machines">
        Where agents run. This computer is always here. Add a Linux host you reach with SSH to run agents there and
        switch to it from a project card.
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
        {machine && view && !remote ? (
          <div className="account-add machine-add">
            <button type="button" disabled={busy} onClick={controls.openAdd}>
              <Icon name="plus" size={18} />
              <span className="account-add-label">Add a remote machine</span>
              <span className="account-add-hint">A Linux host you reach with SSH</span>
            </button>
          </div>
        ) : null}
      </SettingsGroup>
      <p className="forge-footnote">
        ZLI supports one remote machine for now, added by address or by a Host name from your SSH config. It asks before
        it connects or installs anything.
      </p>
      {identity?.kind === "ssh" &&
      view?.machines.some((entry) => entry.machineId === identity.machineId && entry.link === "connected") ? (
        <HostAgents label={identity.label} />
      ) : null}
      {controls.dialogs}
    </>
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
  return (
    <li className={`forge-row machine-settings-row${local ? "" : " is-remote"}`}>
      <Icon name={local ? "monitor" : "terminal"} size={18} className="machine-settings-icon" />
      <div className="forge-copy">
        <div className="forge-title">
          <span className="forge-name">{entry.label}</span>
        </div>
        <p className="forge-detail" {...(status.detail ? { title: status.detail } : {})}>
          {local ? "Agents and folders on this computer" : (status.detail ?? entry.host)}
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
