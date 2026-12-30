import {
  CLOUD_PROVIDER_PLANS,
  type HostKeyScan,
  MAX_REMOTE_MACHINES,
  type MachineSummary,
  PASSWORD_REJECTED,
} from "@zli-v2/contracts";
import { type FormEvent, Suspense, useEffect, useRef, useState } from "react";

import type { MachineBridge } from "../runtime/bridge.js";
import { requestSettings } from "../settings/openSettings.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { ErrorBoundary } from "../ui/ErrorBoundary.js";
import { Field } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { lazyPane } from "../ui/lazyPane.js";
import { MenuButton, type MenuItem } from "../ui/Menu.js";
import { StateText } from "../ui/StateText.js";
import type { AddMachineMode } from "./AddMachineDialog.js";
import { CloudLogo } from "./CloudLogo.js";
import { canShow, isAsleep, machineStatus } from "./machineStatus.js";
import { useMachineView, wasCancelled } from "./useMachineView.js";
import "./machines.css";

const AddMachineDialog = lazyPane(() => import("./AddMachineDialog.js").then((module) => module.AddMachineDialog));

type DialogState =
  | { kind: "add"; initialMode?: AddMachineMode }
  | { kind: "host-key"; machine: MachineSummary }
  | { kind: "sign-in"; machine: MachineSummary };

const FOLDER_EVENT = "zli:open-host-folder";

/** Asks the shell's folder prompt to open a folder on the host the window shows. */
export function requestHostFolder(): void {
  window.dispatchEvent(new Event(FOLDER_EVENT));
}

/**
 * Shows a machine in this window: framed beside this computer's chats, or as the whole window on an older
 * shell, which reloads it.
 */
export async function showMachine(machine: MachineBridge | undefined, machineId: string): Promise<void> {
  if (machine?.frames) await machine.frames.show(machineId);
  else await machine?.switchTo(machineId);
}

/**
 * What every place that shows machines shares: the list, the machine the window shows, the actions on a host,
 * and the dialogs they open. Every action on the host goes through the main process, which asks in a system
 * dialog first.
 */
export function useMachineControls(
  machine: MachineBridge | undefined,
  onError: (message: string | undefined) => void,
  /** Whether opening a sandbox also shows it. Showing one takes the window, which a half-filled form must avoid. */
  { showOpened = true }: { showOpened?: boolean } = {},
) {
  const view = useMachineView(machine);
  const [dialog, setDialog] = useState<DialogState>();
  const [busy, setBusy] = useState(false);
  const identity = machine?.current();
  const shown = view?.machines.find((entry) => entry.machineId === identity?.machineId);
  const remotes = view?.machines.filter((entry) => entry.kind !== "local") ?? [];
  const remote = remotes[0];
  const canAddMore = remotes.length < MAX_REMOTE_MACHINES;

  const fail = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (!wasCancelled(message)) onError(message);
  };

  const run = (action: () => Promise<unknown>) => {
    setBusy(true);
    onError(undefined);
    void action()
      .catch(fail)
      .finally(() => setBusy(false));
  };

  const showSandbox = async (machineId: string) => {
    if (showOpened && machineId !== identity?.machineId) await showMachine(machine, machineId);
  };

  /** Wakes a cloud sandbox, sets ZLI up on it when needed, connects, and shows it. */
  const openSandbox = (entry: MachineSummary) =>
    run(async () => {
      if (!machine?.cloud || !entry.cloud) return;
      const { provider, remoteId } = entry.cloud;
      const result = await machine.cloud.resume({ provider, remoteId, label: entry.label });
      if (result.connected) await showSandbox(entry.machineId);
    });

  /**
   * Connects, and when the host needs a step from the person first, opens it: checking an unknown host's key, or
   * the password that adds ZLI's key to a host added by address.
   */
  const connectGuided = (machineId: string): Promise<void> => {
    if (!machine) return Promise.resolve();
    setBusy(true);
    return machine
      .connect(machineId)
      .then(() => undefined)
      .catch(async (error: unknown) => {
        const latest = (await machine.view().catch(() => undefined))?.machines.find(
          (entry) => entry.machineId === machineId,
        );
        if (latest?.problem?.code === "host-unknown") setDialog({ kind: "host-key", machine: latest });
        else if (latest?.problem?.code === "auth-failed" && latest.address && !latest.cloud)
          setDialog({ kind: "sign-in", machine: latest });
        else fail(error);
      })
      .finally(() => setBusy(false));
  };

  /** The actions on one host, in the order people reach for them. */
  const hostActions = (entry: MachineSummary): MenuItem[] => {
    if (!machine || entry.kind === "local") return [];
    if (entry.kind === "peer") {
      const peerList: MenuItem[] = [];
      if (entry.link !== "connected" && entry.problem?.code !== "revoked") {
        peerList.push({
          label: entry.link === "disconnected" ? "Reconnect" : "Connect",
          icon: "reload",
          run: () => connectGuided(entry.machineId),
        });
      }
      if (entry.machineId === identity?.machineId && entry.link === "connected" && entry.peer?.grant.mode === "full") {
        peerList.push({ label: "Open a folder on the host…", icon: "folderPlus", run: requestHostFolder });
      }
      if (entry.link === "connected") {
        peerList.push({
          label: "Disconnect",
          icon: "power",
          title: "Closes the peer link. Agents on the host keep running.",
          run: () => run(() => machine.disconnect(entry.machineId)),
        });
      }
      if (entry.machineId !== identity?.machineId) {
        peerList.push({
          label: "Remove machine",
          icon: "trash",
          tone: "danger",
          title: "Forgets the saved pairing on this computer.",
          run: () => run(() => machine.remove(entry.machineId)),
        });
      }
      return peerList;
    }
    if (entry.cloud) return sandboxActions(entry);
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

  const sandboxActions = (entry: MachineSummary): MenuItem[] => {
    const cloud = machine?.cloud;
    if (!machine || !cloud || !entry.cloud) return [];
    const { provider, remoteId, state } = entry.cloud;
    const { kind } = CLOUD_PROVIDER_PLANS[provider];
    const input = { provider, remoteId, label: entry.label };
    const connected = entry.link === "connected";
    const current = entry.machineId === identity?.machineId;
    const list: MenuItem[] = [];
    if (!connected) list.push({ label: `Open ${kind}`, icon: "play", run: () => openSandbox(entry) });
    if (connected && machine.setup) {
      list.push({
        label: `Set up ${kind}…`,
        icon: "settings",
        title: "GitHub, the project, and agents",
        run: () =>
          run(async () => {
            await machine.setup?.want(entry.machineId, true);
            if (!current) await showMachine(machine, entry.machineId);
          }),
      });
    }
    if (connected && current) {
      list.push({ label: `Open a folder on the ${kind}…`, icon: "folderPlus", run: requestHostFolder });
    }
    if (connected) {
      list.push({
        label: "Disconnect",
        icon: "power",
        title:
          kind === "server"
            ? "Closes the link. Agents on the server keep running."
            : "Closes the link. Agents on the sandbox keep running until it goes to sleep.",
        run: () => run(() => machine.disconnect(entry.machineId)),
      });
    }
    if (connected && entry.runtime === "running") {
      list.push({
        label: `Stop ZLI on ${kind}…`,
        icon: "stop",
        title: `Stops every agent and terminal there. Opening the ${kind} starts ZLI again, updated if needed.`,
        run: () => run(() => machine.stop(entry.machineId)),
      });
    }
    if (state === "running" && CLOUD_PROVIDER_PLANS[provider].canPause) {
      list.push({
        label: "Pause sandbox",
        icon: "pause",
        title: "Keeps its files and memory.",
        run: () => run(() => cloud.pause(input)),
      });
    }
    if (state === "running" && CLOUD_PROVIDER_PLANS[provider].canStop) {
      list.push({
        label: "Stop sandbox…",
        icon: "stop",
        title: "Ends everything running on it and keeps its disk.",
        run: () => run(() => cloud.stop(input)),
      });
    }
    // A server may be one ZLI did not make; the full list knows which ones it may delete.
    if (kind === "sandbox") {
      list.push({
        label: "Delete sandbox…",
        icon: "trash",
        tone: "danger",
        title: `Permanently deletes it and its disk at ${CLOUD_PROVIDER_PLANS[provider].displayName}.`,
        run: () => run(() => cloud.delete(input)),
      });
    }
    if (!current) {
      list.push({
        label: "Remove from ZLI",
        icon: "x",
        title: `Hides it here. It stays in your ${CLOUD_PROVIDER_PLANS[provider].displayName} account and may still cost money.`,
        run: () => run(() => machine.remove(entry.machineId)),
      });
    }
    return list;
  };

  const switchTo = (entry: MachineSummary) => {
    if (machine && entry.machineId !== identity?.machineId) run(() => showMachine(machine, entry.machineId));
  };

  const dialogs = !machine ? null : dialog?.kind === "add" ? (
    <ErrorBoundary label="Add a machine">
      <Suspense fallback={null}>
        <AddMachineDialog
          machine={machine}
          {...(dialog.initialMode ? { initialMode: dialog.initialMode } : {})}
          onClose={() => setDialog(undefined)}
          onAdded={(machineId, alreadyConnected) => {
            setDialog(undefined);
            if (alreadyConnected) return;
            // Adding a host means wanting to use it: connect now, which asks first and installs ZLI when needed.
            void connectGuided(machineId);
          }}
          onOpened={(machineId) => {
            setDialog(undefined);
            run(() => showSandbox(machineId));
          }}
        />
      </Suspense>
    </ErrorBoundary>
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
    remotes,
    canAddMore,
    busy,
    run,
    connectGuided,
    openSandbox,
    hostActions,
    switchTo,
    dialog,
    setDialog,
    openAdd: (initialMode?: AddMachineMode) => setDialog({ kind: "add", ...(initialMode ? { initialMode } : {}) }),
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
      <StateText tone={status.tone} busy={status.busy === true} title={status.detail}>
        {status.text}
      </StateText>
      {entry.link === "connected" || status.busy ? null : entry.kind === "ssh" &&
        !entry.cloud &&
        entry.runtime === "stopped" ? (
        <Button size="xs" variant="secondary" disabled={busy} onClick={onStart}>
          Start on host
        </Button>
      ) : entry.problem?.code === "host-key-changed" || entry.problem?.code === "revoked" ? null : (
        <Button size="xs" variant="secondary" disabled={busy} onClick={onConnect}>
          {entry.cloud && isAsleep(entry) ? "Open" : "Reconnect"}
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
  onError(message: string | undefined): void;
}) {
  const controls = useMachineControls(machine, onError);
  const { view, identity, shown, busy } = controls;
  if (!machine || !identity || !view) return null;
  const remoteShown = identity.kind !== "local";

  const items = (): MenuItem[] => {
    const list: MenuItem[] = [];
    if (view.machines.length > 1) {
      list.push({ heading: "Show" });
      for (const entry of view.machines) {
        list.push({
          id: `show-${entry.machineId}`,
          label: entry.label,
          icon: entry.kind === "local" ? "monitor" : "terminal",
          ...(entry.cloud ? { media: <CloudLogo provider={entry.cloud.provider} size={16} /> } : {}),
          checked: entry.machineId === identity.machineId,
          disabled: entry.machineId !== identity.machineId && !canShow(entry) && !entry.cloud,
          title:
            entry.kind === "local"
              ? "Agents and folders on this computer"
              : `${entry.cloud ? CLOUD_PROVIDER_PLANS[entry.cloud.provider].displayName : entry.host}: ${machineStatus(entry).text}`,
          run: () => (entry.cloud && !canShow(entry) ? controls.openSandbox(entry) : controls.switchTo(entry)),
        });
      }
    }
    for (const entry of controls.remotes) {
      const actions = controls.hostActions(entry);
      if (actions.length > 0) list.push({ heading: entry.label }, ...actions);
    }
    if (machine?.cloud) {
      list.push({ label: "Cloud machines…", icon: "globe", run: () => controls.openAdd("cloud") });
    }
    if (controls.canAddMore) {
      list.push({ label: "Add a remote machine…", icon: "plus", run: () => controls.openAdd() });
    }
    list.push(
      { separator: true },
      { label: "Machine settings", icon: "settings", run: () => requestSettings("machines") },
    );
    return list;
  };

  return (
    <div
      className={`env-where machine-row${remoteShown ? " is-remote" : ""}`}
      title={remoteShown ? (shown?.host ?? identity.label) : "This computer"}
    >
      {shown?.cloud ? (
        <CloudLogo provider={shown.cloud.provider} size={16} />
      ) : (
        <Icon name={remoteShown ? "terminal" : "monitor"} size={15} className="env-where-icon" />
      )}
      <span className="machine-row-name">{identity.label}</span>
      {remoteShown && shown ? (
        <HostStatus
          entry={shown}
          busy={busy}
          onStart={() => controls.run(() => machine.start(shown.machineId))}
          onConnect={() => controls.run(() => machine.connect(shown.machineId))}
        />
      ) : (
        <span className="env-card-kind">Local</span>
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
  const canOpenHostFolder = shown?.kind === "ssh" || (shown?.kind === "peer" && shown.peer?.grant.mode === "full");
  useEffect(() => {
    if (folderRequest === handled.current) return;
    handled.current = folderRequest;
    if (canOpenHostFolder && shown) setSummary(shown);
  }, [folderRequest, canOpenHostFolder, shown]);
  useEffect(() => {
    const open = () => {
      if (canOpenHostFolder && shown) setSummary(shown);
    };
    window.addEventListener(FOLDER_EVENT, open);
    return () => window.removeEventListener(FOLDER_EVENT, open);
  }, [canOpenHostFolder, shown]);
  return summary ? (
    <RemoteFolderDialog summary={summary} onClose={() => setSummary(undefined)} onOpen={onOpenFolder} />
  ) : null;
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
