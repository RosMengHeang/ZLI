import { MANAGED_REMOTE_LAUNCHER, type SshDiscoveredHost, remoteMachineIdFor } from "@zli-v2/contracts";
import { type FormEvent, useEffect, useRef, useState } from "react";

import type { MachineBridge } from "../runtime/bridge.js";
import { Button } from "../ui/Button.js";
import { ChoiceSegmented, type ChoiceOption } from "../ui/Choice.js";
import { Dialog } from "../ui/Dialog.js";
import { Field } from "../ui/Field.js";
import { Switch } from "../ui/Switch.js";
import { CloudProviderPane } from "./CloudProviderPane.js";

export type AddMachineMode = "ssh" | "instabox" | "boat";

const MODE_OPTIONS: readonly ChoiceOption<AddMachineMode>[] = [
  { value: "ssh", label: "SSH server", icon: "terminal" },
  { value: "instabox", label: "InstaBox cloud", icon: "globe" },
  { value: "boat", label: "Boat.dev", icon: "globe" },
];

export function AddMachineDialog({
  machine,
  initialMode = "ssh",
  onClose,
  onAdded,
}: {
  machine: MachineBridge;
  initialMode?: AddMachineMode;
  onClose(): void;
  onAdded(machineId: string, alreadyConnected?: boolean): void;
}) {
  const [mode, setMode] = useState<AddMachineMode>(initialMode);
  const [host, setHost] = useState("");
  const [label, setLabel] = useState("");
  const [selfInstalled, setSelfInstalled] = useState(false);
  const [launcher, setLauncher] = useState("zli-remote");
  const [discovered, setDiscovered] = useState<SshDiscoveredHost[]>([]);
  const [problem, setProblem] = useState<string>();
  const [saving, setSaving] = useState(false);
  const hostRef = useRef<HTMLInputElement>(null);
  const ownLauncher = launcher.trim() || "zli-remote";

  useEffect(() => {
    if (mode !== "ssh" || !machine.discoverSshHosts) return;
    let live = true;
    void machine.discoverSshHosts().then(
      (hosts) => {
        if (live) setDiscovered(hosts);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [machine, mode]);

  const submitSsh = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setProblem(undefined);
    try {
      const trimmed = host.trim();
      await machine.add({
        host: trimmed,
        ...(label.trim() ? { label: label.trim() } : {}),
        launcher: selfInstalled ? ownLauncher : MANAGED_REMOTE_LAUNCHER,
      });
      onAdded(remoteMachineIdFor(trimmed));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      label="Add a remote machine"
      title="Add a remote machine"
      subtitle={
        mode === "ssh"
          ? "Connect an existing Linux host over SSH. ZLI never stores its password."
          : mode === "instabox"
            ? "Create or resume a cloud Linux sandbox on InstaBox."
            : "Create or resume a persistent Ubuntu VM on Boat.dev."
      }
      size="md"
      stacked
      {...(mode === "ssh" ? { initialFocusRef: hostRef } : {})}
      onClose={onClose}
    >
      {machine.cloud ? (
        <div className="machine-mode-bar">
          <ChoiceSegmented
            name="add-machine-mode"
            label="Machine type"
            options={MODE_OPTIONS}
            value={mode}
            onChange={(next) => setMode(next as AddMachineMode)}
          />
        </div>
      ) : null}

      {mode === "ssh" ? (
        <form onSubmit={(event) => void submitSsh(event)}>
          <div className="dialog-body">
            {discovered.length > 0 ? (
              <div className="ssh-discovered">
                <span className="ssh-discovered-label">From ~/.ssh/config</span>
                <div className="ssh-discovered-chips">
                  {discovered.slice(0, 8).map((entry) => (
                    <button
                      key={entry.alias}
                      type="button"
                      className={`ssh-chip${host.trim() === entry.alias ? " is-selected" : ""}`}
                      title={[
                        entry.user && entry.hostName ? `${entry.user}@${entry.hostName}` : entry.hostName,
                        entry.port && entry.port !== 22 ? `port ${entry.port}` : "",
                      ]
                        .filter(Boolean)
                        .join(", ")}
                      onClick={() => setHost(entry.alias)}
                    >
                      {entry.alias}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            <Field
              label="Server"
              hint="user@address, such as me@192.168.1.50 or me@devbox.example.com:2222. A Host name from ~/.ssh/config, such as devbox, works too."
            >
              <input
                ref={hostRef}
                className="input is-mono"
                value={host}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setHost(event.currentTarget.value)}
              />
            </Field>
            <Field label="Name in ZLI" hint="Optional. Shown in place of the host name.">
              <input
                className="input"
                value={label}
                maxLength={60}
                onChange={(event) => setLabel(event.currentTarget.value)}
              />
            </Field>
            <Switch
              label="I set up ZLI on the host myself"
              hint="Use a launcher you installed. ZLI then never installs or updates files there."
              checked={selfInstalled}
              onChange={setSelfInstalled}
            />
            {selfInstalled ? (
              <Field
                label="Launcher on the host"
                hint="The zli-remote command, or its full path when it is not on PATH."
              >
                <input
                  className="input is-mono"
                  value={launcher}
                  spellCheck={false}
                  onChange={(event) => setLauncher(event.currentTarget.value)}
                />
              </Field>
            ) : null}
            <p className="machine-note">
              {selfInstalled ? (
                <>
                  Connecting runs only <code>{ownLauncher} status</code> and <code>connect</code> on the host, with
                  agent and port forwarding off. ZLI asks before each connection and before it starts anything.
                </>
              ) : (
                <>
                  Guided setup: ZLI checks the host key, signs in (with your SSH key or a one-time password), reuses or
                  installs its runtime in <code>~/.zli</code> on Linux with Node.js 24, then lets you pick a project
                  folder and agents. Nothing runs as root.
                </>
              )}
            </p>
            {problem ? (
              <p className="inline-error" role="alert">
                {problem}
              </p>
            ) : null}
          </div>
          <div className="dialog-footer">
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" loading={saving} disabled={!host.trim()}>
              Add and connect
            </Button>
          </div>
        </form>
      ) : (
        <CloudProviderPane machine={machine} provider={mode} onClose={onClose} onConnected={onAdded} />
      )}
    </Dialog>
  );
}
