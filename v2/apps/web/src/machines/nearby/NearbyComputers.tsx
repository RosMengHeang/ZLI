import type { NearbyComputer, PeerHostPlatform } from "@zli-v2/contracts";
import { useEffect, useState } from "react";

import { requestSettings } from "../../settings/openSettings.js";
import { SettingsGroup } from "../../settings/SettingsLayout.js";
import { Button, IconButton } from "../../ui/Button.js";
import { Icon } from "../../ui/Icon.js";
import { AskComputerDialog } from "./AskComputerDialog.js";
import { type AskApi, type PeerApi, useNearby } from "./nearby.js";

export const platformName = (platform: PeerHostPlatform) =>
  platform === "macos" ? "macOS" : platform === "windows" ? "Windows" : "Linux";

/** Settings > Machines: other computers on this network, each one click from asking to connect. */
export function NearbyComputers({ peer }: { peer: AskApi }) {
  const { found, look } = useNearby(peer, true);
  const [asking, setAsking] = useState<NearbyComputer>();
  const unknown = found?.filter((computer) => !computer.machineId);
  return (
    <SettingsGroup title="On this network" bare>
      {!unknown ? (
        <p className="settings-empty" role="status">
          Looking for computers that run ZLI
        </p>
      ) : unknown.length === 0 ? (
        <p className="settings-empty">
          {found?.length
            ? "Every computer found here is already in your list."
            : "No other computer found. On the other one, open Settings, Machines, and turn on Share this computer."}
        </p>
      ) : (
        <ul className="forge-list machine-list" aria-label="Computers on this network">
          {unknown.map((computer) => (
            <li className="forge-row" key={computer.key}>
              <Icon name="monitor" size={18} className="machine-settings-icon" />
              <div className="forge-copy">
                <span className="forge-name">{computer.name}</span>
                <p className="forge-detail">
                  {platformName(computer.platform)}, {computer.hosts[0]}
                </p>
              </div>
              <div className="forge-side">
                <Button size="sm" onClick={() => setAsking(computer)}>
                  Connect
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {asking ? (
        <AskComputerDialog
          peer={peer}
          computer={asking}
          onConnected={() => {
            setAsking(undefined);
            look();
          }}
          onClose={() => setAsking(undefined)}
        />
      ) : null}
    </SettingsGroup>
  );
}

/** Says that another computer asks to connect, wherever the person is in the app. */
export function JoinRequestNotice({ peer }: { peer: PeerApi }) {
  const [pending, setPending] = useState<{ requestId: string; peerName: string; code?: string | undefined }[]>([]);
  const [hidden, setHidden] = useState<readonly string[]>([]);
  useEffect(() => {
    let live = true;
    const off = peer.onHostStatus((status) => setPending(status.pending));
    void peer.hostStatus().then(
      (status) => {
        if (live) setPending(status.pending);
      },
      () => undefined,
    );
    return () => {
      live = false;
      off();
    };
  }, [peer]);
  const first = pending.find((request) => !hidden.includes(request.requestId));
  if (!first) return null;
  const hide = () => setHidden((before) => [...before, first.requestId]);
  return (
    <div className="banner banner-info" role="status">
      <Icon name="monitor" size={14} />
      <span className="banner-message">
        {first.peerName} asks to connect to this computer
        {first.code ? `. Its code is ${first.code.slice(0, 3)} ${first.code.slice(3)}` : ""}.
      </span>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          requestSettings("machines");
          hide();
        }}
      >
        Review
      </Button>
      <IconButton label="Hide this request" icon="x" size="sm" onClick={hide} />
    </div>
  );
}
