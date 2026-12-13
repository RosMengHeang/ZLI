import {
  type HostKeyScan,
  MANAGED_REMOTE_LAUNCHER,
  type MachineSummary,
  type MachineView,
  PASSWORD_REJECTED,
  remoteMachineIdFor,
} from "@zli-v2/contracts";
import { type FormEvent, useEffect, useRef, useState } from "react";

import type { MachineBridge } from "../runtime/bridge.js";
import { requestSettings } from "../settings/openSettings.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Field } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { MenuButton, type MenuItem } from "../ui/Menu.js";
import { Switch } from "../ui/Switch.js";
import { canShow, machineStatus } from "./machineStatus.js";
import "./machines.css";

/** The machines and their states, kept current by the main process. */
export function useMachineView(machine: MachineBridge | undefined): MachineView | undefined {
  const [view, setView] = useState<MachineView>();
  useEffect(() => {
    if (!machine) return;
    let live = true;
    void machine.view().then(
      (next) => {
        if (live) setView(next);
      },
      () => undefined,
    );
    const off = machine.onView((next) => setView(next));
    return () => {
      live = false;
      off();
    };
  }, [machine]);
  return view;
}

type DialogState =
  | { kind: "add" }
  | { kind: "host-key"; machine: MachineSummary }
  | { kind: "sign-in"; machine: MachineSummary };

const FOLDER_EVENT = "zli:open-host-folder";

/** Asks the shell's folder prompt to open a folder on the host the window shows. */
function requestHostFolder(): void {
  window.dispatchEvent(new Event(FOLDER_EVENT));
}

/**
 * What every place that shows machines shares: the list, the machine the window shows, the actions on a host,
 * and the dialogs they open. Every action on the host goes through the main process, which asks in a system
 * dialog first.
 */
export function useMachineControls(machine: MachineBridge | undefined, onError: (message: string) => void) {
  const view = useMachineView(machine);
  const [dialog, setDialog] = useState<DialogState>();
  const [busy, setBusy] = useState(false);
  const identity = machine?.current();
  const shown = view?.machines.find((entry) => entry.machineId === identity?.machineId);
  const remote = view?.machines.find((entry) => entry.kind === "ssh");

  const run = (action: () => Promise<unknown>) => {
    setBusy(true);
    void action()
      .catch((error: unknown) => onError(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false));
  };

  /**
   * Connects, and when the host needs a step from the person first, opens it: checking an unknown host's key, or
   * the password that adds ZLI's key to a host added by address.
   */
  const connectGuided = (machineId: string) => {
    if (!machine) return;
    setBusy(true);
    void machine
      .connect(machineId)
      .catch(async (error: unknown) => {
        const latest = (await machine.view().catch(() => undefined))?.machines.find(
          (entry) => entry.machineId === machineId,
        );
        if (latest?.problem?.code === "host-unknown") setDialog({ kind: "host-key", machine: latest });
        else if (latest?.problem?.code === "auth-failed" && latest.address)
          setDialog({ kind: "sign-in", machine: latest });
        else onError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setBusy(false));
  };

  /** The actions on one host, in the order people reach for them. */
  const hostActions = (entry: MachineSummary): MenuItem[] => {
    if (!machine || entry.kind !== "ssh") return [];
    const list: MenuItem[] = [];
    if (entry.problem?.code === "host-unknown") {
      list.push({
        label: "Check host key…",
        icon: "shieldCheck",
        run: () => setDialog({ kind: "host-key", machine: entry }),
      });
    }
    if (entry.problem?.code === "auth-failed" && entry.address) {
      list.push({
        label: "Sign in with password…",
        icon: "lock",
        run: () => setDialog({ kind: "sign-in", machine: entry }),
      });
    }
    if (entry.runtime === "stopped") {
      list.push({ label: "Start ZLI on host…", icon: "play", run: () => run(() => machine.start(entry.machineId)) });
    } else if (entry.link !== "connected" && entry.problem?.code !== "host-key-changed") {
      list.push({
        label: entry.link === "disconnected" ? "Reconnect" : "Connect…",
        icon: "reload",
        run: () => connectGuided(entry.machineId),
      });
    }
    if (entry.machineId === identity?.machineId && entry.link === "connected") {
      list.push({ label: "Open a folder on the host…", icon: "folderPlus", run: requestHostFolder });
    }
    if (entry.link === "connected") {
      list.push({
        label: "Disconnect",
        icon: "power",
        title: "Closes the link. Agents on the host keep running.",
        run: () => run(() => machine.disconnect(entry.machineId)),
      });
    }
    if (entry.runtime === "running") {
      list.push({
        label: "Stop ZLI on host…",
        icon: "stop",
        tone: "danger",
        title: "Stops every agent and terminal on the host.",
        run: () => run(() => machine.stop(entry.machineId)),
      });
    }
    if (entry.machineId !== identity?.machineId) {
      list.push({
        label: "Remove machine",
        icon: "trash",
        tone: "danger",
        title: "Forgets the host here. Nothing on the host changes.",
        run: () => run(() => machine.remove(entry.machineId)),
      });
    }
    return list;
  };

  const switchTo = (entry: MachineSummary) => {
    if (machine && entry.machineId !== identity?.machineId) run(() => machine.switchTo(entry.machineId));
  };

  const dialogs = !machine ? null : dialog?.kind === "add" ? (
    <AddMachineDialog
      machine={machine}
      onClose={() => setDialog(undefined)}
      onAdded={(machineId) => {
        setDialog(undefined);
        // Adding a host means wanting to use it: connect now, which asks first and installs ZLI when needed.
        connectGuided(machineId);
      }}
    />
  ) : dialog?.kind === "host-key" ? (
    <HostKeyDialog
      machine={machine}
      summary={dialog.machine}
      onClose={() => setDialog(undefined)}
      onTrusted={() => {
        setDialog(undefined);
        connectGuided(dialog.machine.machineId);
      }}
    />
  ) : dialog?.kind === "sign-in" ? (
    <SignInDialog machine={machine} summary={dialog.machine} onClose={() => setDialog(undefined)} />
  ) : null;

  return {
    view,
    identity,
    shown,
    remote,
    busy,
    run,
    hostActions,
    switchTo,
    dialog,
    setDialog,
    openAdd: () => setDialog({ kind: "add" }),
    dialogs,
  };
}

/** The short status and the one fix a host needs most, beside its name. */
function HostStatus({
  entry,
  busy,
  onStart,
  onConnect,
}: {
  entry: MachineSummary;
  busy: boolean;
  onStart(): void;
  onConnect(): void;
}) {
  const status = machineStatus(entry);
  return (
    <>
      <Badge
        tone={status.tone}
        dot={!status.busy}
        spinner={status.busy === true}
        {...(status.detail ? { title: status.detail } : {})}
      >
        {status.text}
      </Badge>
      {entry.link === "connected" || status.busy ? null : entry.runtime === "stopped" ? (
        <Button size="xs" variant="secondary" disabled={busy} onClick={onStart}>
          Start on host
        </Button>
      ) : entry.problem?.code === "host-key-changed" ? null : (
        <Button size="xs" variant="secondary" disabled={busy} onClick={onConnect}>
          Reconnect
        </Button>
      )}
    </>
  );
}

/**
 * The machine a project card runs on, under its folder: this computer, or the host the window shows. Its menu
 * switches machines, acts on the host, and adds one.
 */
export function MachineRow({
  machine,
  onError,
}: {
  machine: MachineBridge | undefined;
  onError(message: string): void;
}) {
  const controls = useMachineControls(machine, onError);
  const { view, identity, shown, remote, busy } = controls;
  if (!machine || !identity || !view) return null;
  const remoteShown = identity.kind === "ssh";

  const items = (): MenuItem[] => {
    const list: MenuItem[] = [];
    if (view.machines.length > 1) {
      list.push({ heading: "Show" });
      for (const entry of view.machines) {
        list.push({
          id: `show-${entry.machineId}`,
          label: entry.label,
          icon: entry.kind === "local" ? "monitor" : "terminal",
          checked: entry.machineId === identity.machineId,
          disabled: entry.machineId !== identity.machineId && !canShow(entry),
          title:
            entry.kind === "local"
              ? "Agents and folders on this computer"
              : `${entry.host}: ${machineStatus(entry).text}`,
          run: () => controls.switchTo(entry),
        });
      }
    }
    if (remote) {
      const actions = controls.hostActions(remote);
      if (actions.length > 0) list.push({ heading: remote.label }, ...actions);
    } else {
      list.push({ label: "Add a remote machine…", icon: "plus", run: controls.openAdd });
    }
    list.push(
      { separator: true },
      { label: "Machine settings", icon: "settings", run: () => requestSettings("machines") },
    );
    return list;
  };

  return (
    <div
      className={`zli-block env-block env-where machine-row${remoteShown ? " is-remote" : ""}`}
      title={remoteShown ? (shown?.host ?? identity.label) : "This computer"}
    >
      <Icon name={remoteShown ? "terminal" : "monitor"} size={15} className="env-where-icon" />
      <span className="machine-row-name">{identity.label}</span>
      {remoteShown && shown ? (
        <HostStatus
          entry={shown}
          busy={busy}
          onStart={() => controls.run(() => machine.start(shown.machineId))}
          onConnect={() => controls.run(() => machine.connect(shown.machineId))}
        />
      ) : (
        <span className="zli-pill env-card-kind is-local">Local</span>
      )}
      <MenuButton
        label="Machine"
        tooltip={remoteShown ? `Showing ${identity.label}. Switch machine` : "Switch machine"}
        icon="chevronDown"
        variant="ghost"
        size="xs"
        className="machine-row-menu"
        disabled={busy}
        items={items}
      />
      {controls.dialogs}
    </div>
  );
}

/** Asks for a folder on the host when the shell wants to add a project while a host is shown. Draws nothing else. */
export function MachineFolderPrompt({
  machine,
  folderRequest,
  onOpenFolder,
}: {
  machine: MachineBridge | undefined;
  /** Bumped by the shell when the person asks to add a project while a host is shown. */
  folderRequest: number;
  onOpenFolder(path: string): Promise<void>;
}) {
  const view = useMachineView(machine);
  const [summary, setSummary] = useState<MachineSummary>();
  const identity = machine?.current();
  const shown = view?.machines.find((entry) => entry.machineId === identity?.machineId);
  // Each request opens the dialog once, not again whenever the host's state changes.
  const handled = useRef(folderRequest);
  useEffect(() => {
    if (folderRequest === handled.current) return;
    handled.current = folderRequest;
    if (shown?.kind === "ssh") setSummary(shown);
  }, [folderRequest, shown]);
  useEffect(() => {
    const open = () => {
      if (shown?.kind === "ssh") setSummary(shown);
    };
    window.addEventListener(FOLDER_EVENT, open);
    return () => window.removeEventListener(FOLDER_EVENT, open);
  }, [shown]);
  return summary ? (
    <RemoteFolderDialog summary={summary} onClose={() => setSummary(undefined)} onOpen={onOpenFolder} />
  ) : null;
}

function AddMachineDialog({
  machine,
  onClose,
  onAdded,
}: {
  machine: MachineBridge;
  onClose(): void;
  onAdded(machineId: string): void;
}) {
  const [host, setHost] = useState("");
  const [label, setLabel] = useState("");
  const [selfInstalled, setSelfInstalled] = useState(false);
  const [launcher, setLauncher] = useState("zli-remote");
  const [problem, setProblem] = useState<string>();
  const [saving, setSaving] = useState(false);
  const hostRef = useRef<HTMLInputElement>(null);
  const ownLauncher = launcher.trim() || "zli-remote";
  const submit = async (event: FormEvent) => {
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
      subtitle="A Linux computer you can reach with SSH. ZLI never stores its password."
      size="sm"
      stacked
      initialFocusRef={hostRef}
      onClose={onClose}
    >
      <form onSubmit={(event) => void submit(event)}>
        <div className="dialog-body">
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
            <Field label="Launcher on the host" hint="The zli-remote command, or its full path when it is not on PATH.">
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
                Connecting runs only <code>{ownLauncher} status</code> and <code>connect</code> on the host, with agent
                and port forwarding off. ZLI asks before each connection and before it starts anything.
              </>
            ) : (
              <>
                The host needs Linux and Node.js 24. When you connect, ZLI asks first, then copies its files to{" "}
                <code>~/.zli</code> on the host and checks them there. It installs as your user, never as root, and
                updates them when ZLI updates.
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
    </Dialog>
  );
}

function HostKeyDialog({
  machine,
  summary,
  onClose,
  onTrusted,
}: {
  machine: MachineBridge;
  summary: MachineSummary;
  onClose(): void;
  onTrusted(): void;
}) {
  const host = summary.host ?? "";
  const [scan, setScan] = useState<HostKeyScan>();
  const [fingerprint, setFingerprint] = useState("");
  const [problem, setProblem] = useState<string>();
  const [working, setWorking] = useState(false);
  useEffect(() => {
    let live = true;
    void machine.scanHostKey(host).then(
      (result) => {
        if (live) setScan(result);
      },
      (error: unknown) => {
        if (live) setProblem(error instanceof Error ? error.message : String(error));
      },
    );
    return () => {
      live = false;
    };
  }, [machine, host]);
  const trust = async (event: FormEvent) => {
    event.preventDefault();
    setWorking(true);
    setProblem(undefined);
    try {
      await machine.trustHostKey(host, fingerprint);
      onTrusted();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  };
  return (
    <Dialog
      label={`Check the host key of ${summary.label}`}
      title={`Check the host key of ${summary.label}`}
      subtitle="ZLI connects only to hosts whose key you checked. Compare the fingerprint on the host itself, not over this connection."
      size="sm"
      stacked
      onClose={onClose}
    >
      <form onSubmit={(event) => void trust(event)}>
        <div className="dialog-body">
          <p className="machine-note">
            On the host, run <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> from a console you trust,
            then paste its SHA256 fingerprint below.
          </p>
          {scan ? (
            <div className="machine-keys">
              <span className="machine-keys-title">
                {scan.hostName}:{scan.port} offers
              </span>
              {scan.keys.map((key) => (
                <span key={key.fingerprint} className="machine-key">
                  <span className="machine-key-type">{key.type}</span>
                  <code>{key.fingerprint}</code>
                </span>
              ))}
            </div>
          ) : problem ? null : (
            <p className="machine-note">Asking the host for its keys…</p>
          )}
          <Field label="Fingerprint you checked on the host">
            <input
              className="input is-mono"
              value={fingerprint}
              placeholder="SHA256:…"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setFingerprint(event.currentTarget.value)}
            />
          </Field>
          {problem ? (
            <p className="inline-error" role="alert">
              {problem}
            </p>
          ) : null}
        </div>
        <div className="dialog-footer">
          <span className="dialog-footer-note">Saved to ZLI's own known_hosts file. Yours stays untouched.</span>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={working} disabled={!fingerprint.trim() || !scan}>
            Trust and connect
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function RemoteFolderDialog({
  summary,
  onClose,
  onOpen,
}: {
  summary: MachineSummary;
  onClose(): void;
  onOpen(path: string): Promise<void>;
}) {
  const [path, setPath] = useState("");
  const [working, setWorking] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const valid = path.trim().startsWith("/");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setWorking(true);
    try {
      await onOpen(path.trim());
      onClose();
    } finally {
      setWorking(false);
    }
  };
  return (
    <Dialog
      label={`Open a folder on ${summary.label}`}
      title={`Open a folder on ${summary.label}`}
      subtitle="A repository already on the host. Nothing is copied from this computer."
      size="sm"
      stacked
      initialFocusRef={inputRef}
      onClose={onClose}
    >
      <form onSubmit={(event) => void submit(event)}>
        <div className="dialog-body">
          <Field label="Folder on the host" hint="An absolute path, such as /home/dev/app.">
            <input
              ref={inputRef}
              className="input is-mono"
              value={path}
              placeholder="/home/you/project"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setPath(event.currentTarget.value)}
            />
          </Field>
        </div>
        <div className="dialog-footer">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={working} disabled={!valid}>
            Open folder
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * The password for a host added by address, asked once. ZLI uses it for one SSH sign-in that adds ZLI's own key to
 * the host's authorized_keys, then forgets it; the main process sends it only to a host whose key ZLI trusts.
 */
function SignInDialog({
  machine,
  summary,
  onClose,
}: {
  machine: MachineBridge;
  summary: MachineSummary;
  onClose(): void;
}) {
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string>();
  const [working, setWorking] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setWorking(true);
    setProblem(undefined);
    try {
      await machine.signIn(summary.machineId, password);
      setPassword("");
      onClose();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  };
  return (
    <Dialog
      label={`Sign in to ${summary.label}`}
      title={`Sign in to ${summary.address ?? summary.label}`}
      subtitle="Type the password once. ZLI uses it to add its own key to the server, then forgets it. After that, ZLI signs in with the key."
      size="sm"
      stacked
      initialFocusRef={passwordRef}
      onClose={onClose}
    >
      <form onSubmit={(event) => void submit(event)}>
        <div className="dialog-body">
          <Field label="Password">
            <input
              ref={passwordRef}
              className="input"
              type="password"
              value={password}
              autoComplete="off"
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
          </Field>
          <p className="machine-note">
            The password is sent only to the server whose key you checked, and is never saved. ZLI adds one line to{" "}
            <code>~/.ssh/authorized_keys</code> on the server; remove that line to take ZLI's access away.
          </p>
          {problem ? (
            <p className="inline-error" role="alert">
              {problem.includes(PASSWORD_REJECTED) ? PASSWORD_REJECTED : problem}
            </p>
          ) : null}
          {problem?.includes(PASSWORD_REJECTED) ? <PasswordRejectedTip /> : null}
        </div>
        <div className="dialog-footer">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={working} disabled={!password}>
            Sign in and connect
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function PasswordRejectedTip() {
  return (
    <div className="machine-note">
      <p>
        If the password is right, the server may have password sign-in turned off. Many cloud providers do this when you
        add an SSH key while creating the server. To turn it back on:
      </p>
      <ol>
        <li>Open the web console on your provider's page for this server.</li>
        <li>
          Run{" "}
          <code>
            sudo grep -rnE "PasswordAuthentication|PermitRootLogin" /etc/ssh/sshd_config /etc/ssh/sshd_config.d
          </code>
          . Set <code>PasswordAuthentication</code> to <code>yes</code> in each file it lists. If you sign in as{" "}
          <code>root</code>, also set <code>PermitRootLogin</code> to <code>yes</code>.
        </li>
        <li>
          Run <code>sudo systemctl restart ssh</code> (on some servers it is <code>sshd</code>), then sign in here
          again.
        </li>
      </ol>
      <p>After ZLI adds its key, you can turn password sign-in off again.</p>
    </div>
  );
}
