import { MANAGED_REMOTE_LAUNCHER, remoteMachineIdFor, type SshDiscoveredHost } from "@zli-v2/contracts";
import { type FormEvent, useEffect, useRef, useState } from "react";

import type { MachineBridge } from "../runtime/bridge.js";
import { Button } from "../ui/Button.js";
import { type ChoiceOption, ChoiceSegmented } from "../ui/Choice.js";
import { Dialog } from "../ui/Dialog.js";
import { Field } from "../ui/Field.js";
import { Switch } from "../ui/Switch.js";
import { CloudPane } from "./CloudProviderPane.js";
import { JoinPeerPane } from "./JoinPeerPane.js";

export type AddMachineMode = "peer" | "ssh" | "cloud";

export function AddMachineDialog({
  machine,
  initialMode = "ssh",
  onClose,
  onAdded,
  onOpened,
}: {
  machine: MachineBridge;
  initialMode?: AddMachineMode;
  onClose(): void;
  onAdded(machineId: string, alreadyConnected?: boolean): void;
  /** A cloud sandbox is connected and ready to show. */
  onOpened(machineId: string): void;
}) {
  const modeOptions: ChoiceOption<AddMachineMode>[] = [
    ...(machine.peer ? [{ value: "peer" as const, label: "ZLI desktop", icon: "monitor" as const }] : []),
    { value: "ssh", label: "SSH server", icon: "terminal" },
    ...(machine.cloud ? [{ value: "cloud" as const, label: "Cloud", icon: "globe" as const }] : []),
  ];
  const [mode, setMode] = useState<AddMachineMode>(() =>
    modeOptions.some((opt) => opt.value === initialMode) ? initialMode : (modeOptions[0]?.value ?? "ssh"),
  );
  const [host, setHost] = useState("");
  const [label, setLabel] = useState("");
  const [selfInstalled, setSelfInstalled] = useState(false);
  const [launcher, setLauncher] = useState("zli-remote");
  const [discovered, setDiscovered] = useState<SshDiscoveredHost[]>([]);
  const [problem, setProblem] = useState<string>();
  const [saving, setSaving] = useState(false);
  const hostRef = useRef<HTMLInputElement>(null);
  /** Opened for sandboxes, so it is about those alone. */
  const sandboxesOnly = initialMode === "cloud" && machine.cloud !== undefined;
  const title = sandboxesOnly ? "Cloud machines" : "Add a remote machine";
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
      label={title}
      title={title}
      subtitle={
        mode === "peer"
          ? "Connect to another computer running ZLI (such as a Mac mini) with a one-time invitation and host approval."
          : mode === "ssh"
            ? "Connect an existing Linux or macOS host over SSH. ZLI never stores its password."
            : "Open or create one, and ZLI starts it, sets it up, and connects."
      }
      size="md"
      stacked
      {...(mode === "ssh" ? { initialFocusRef: hostRef } : {})}
      onClose={onClose}
    >
      {modeOptions.length > 1 && !sandboxesOnly ? (
        <div className="machine-mode-bar">
          <ChoiceSegmented
            name="add-machine-mode"
            label="Machine type"
            options={modeOptions}
            value={mode}
            onChange={(next) => setMode(next as AddMachineMode)}
          />
        </div>
      ) : null}

      {mode === "peer" ? (
        <JoinPeerPane machine={machine} onClose={onClose} onConnected={onAdded} />
      ) : mode === "ssh" ? (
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
                  installs its runtime in <code>~/.zli</code> on Linux or macOS with Node.js 24, then lets you pick a
                  project folder and agents. For a Mac running ZLI, you can also use the ZLI desktop tab above.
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
        <CloudPane machine={machine} onClose={onClose} onOpened={onOpened} />
      )}
    </Dialog>
  );
}
