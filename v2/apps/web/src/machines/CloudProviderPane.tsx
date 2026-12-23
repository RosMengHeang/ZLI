import {
  CLOUD_PROVIDER_PLANS,
  type CloudProviderId,
  type CloudProviderStatus,
  type CloudSandboxInfo,
} from "@zli-v2/contracts";
import { type FormEvent, useCallback, useEffect, useState } from "react";

import type { MachineBridge } from "../runtime/bridge.js";
import { SettingsSkeleton } from "../settings/SettingsLayout.js";
import { Badge, type BadgeTone } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Field } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";

/**
 * Direct cloud sandbox setup (InstaBox or Boat.dev) inside the Add Machine dialog.
 * Shows documented plan/free limits, lets the user connect their API key (sealed in the OS keychain),
 * resume/open/pause/stop/delete existing sandboxes, or create a new one after explicit provisioning consent.
 */
export function CloudProviderPane({
  machine,
  provider,
  onClose,
  onConnected,
}: {
  machine: MachineBridge;
  provider: CloudProviderId;
  onClose(): void;
  onConnected(machineId: string, alreadyConnected?: boolean): void;
}) {
  const cloud = machine.cloud;
  const plan = CLOUD_PROVIDER_PLANS[provider];
  const [status, setStatus] = useState<CloudProviderStatus>();
  const [sandboxes, setSandboxes] = useState<CloudSandboxInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [name, setName] = useState("");
  const [consent, setConsent] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [note, setNote] = useState<string>();

  const refresh = useCallback(async () => {
    if (!cloud) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setProblem(undefined);
    try {
      const nextStatus = await cloud.status(provider);
      setStatus(nextStatus);
      if (nextStatus.configured && !nextStatus.error) {
        const list = await cloud.list(provider);
        setSandboxes(list);
      } else {
        setSandboxes([]);
      }
      if (nextStatus.error) setProblem(nextStatus.error);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [cloud, provider]);

  useEffect(() => {
    setConsent(false);
    setNote(undefined);
    setApiKey("");
    void refresh();
  }, [refresh]);

  if (!cloud) {
    return (
      <div className="dialog-body">
        <p className="machine-note">Cloud providers require the ZLI desktop app.</p>
      </div>
    );
  }

  const saveKey = async (event: FormEvent) => {
    event.preventDefault();
    if (!apiKey.trim()) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const saved = await cloud.saveKey(provider, apiKey.trim());
      setApiKey("");
      setStatus(saved);
      const list = await cloud.list(provider);
      setSandboxes(list);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const clearKey = async () => {
    setBusy(true);
    setProblem(undefined);
    setNote(undefined);
    try {
      const cleared = await cloud.clearKey(provider);
      setStatus(cleared);
      setSandboxes([]);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const createSandbox = async (event: FormEvent) => {
    event.preventDefault();
    if (!consent) return;
    setBusy(true);
    setProblem(undefined);
    setNote(undefined);
    try {
      const result = await cloud.create({
        provider,
        ...(name.trim() ? { name: name.trim() } : {}),
        consentConfirmed: true,
      });
      const added = result.view.machines.find(
        (entry) => entry.cloud?.provider === provider && entry.cloud.remoteId === result.sandbox.remoteId,
      );
      if (added) {
        const isConnected = result.connected === true || added.link === "connected";
        const needsGuidedStep = added.problem?.code === "host-unknown" || added.problem?.code === "auth-failed";
        if (isConnected) {
          onConnected(added.machineId, true);
          return;
        }
        if (needsGuidedStep || result.connected === undefined) {
          onConnected(added.machineId, false);
          return;
        }
        onClose();
        return;
      }
      if (result.note) {
        setNote(result.note);
      }
      await refresh();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const resumeSandbox = async (box: CloudSandboxInfo) => {
    setBusy(true);
    setProblem(undefined);
    setNote(undefined);
    try {
      const result = await cloud.resume({ provider, remoteId: box.remoteId, label: box.name });
      const added = result.view.machines.find(
        (entry) => entry.cloud?.provider === provider && entry.cloud.remoteId === result.sandbox.remoteId,
      );
      if (added) {
        const isConnected = result.connected === true || added.link === "connected";
        const needsGuidedStep = added.problem?.code === "host-unknown" || added.problem?.code === "auth-failed";
        if (isConnected) {
          onConnected(added.machineId, true);
          return;
        }
        if (needsGuidedStep || result.connected === undefined) {
          onConnected(added.machineId, false);
          return;
        }
        onClose();
        return;
      }
      if (result.note) {
        setNote(result.note);
      }
      await refresh();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const runLifecycle = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setProblem(undefined);
    try {
      await action();
      await refresh();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const atLimit = status?.usage?.limit !== undefined && status.usage.machines >= status.usage.limit;

  return (
    <div className="dialog-body cloud-pane">
      <div className="cloud-plan-box">
        <div className="cloud-plan-head">
          <span className="cloud-plan-name">{plan.displayName}</span>
          <Badge tone={provider === "instabox" ? "success" : "neutral"}>{plan.priceSummary}</Badge>
        </div>
        <p className="cloud-plan-specs">{plan.specsSummary}</p>
        <p className="machine-note">{plan.limitsSummary}.</p>
        <p className="machine-note">{plan.autoPauseSummary}</p>
      </div>

      {loading ? (
        <SettingsSkeleton label={`Checking ${plan.displayName} account`} variant="lines" count={2} />
      ) : !status?.configured ? (
        <form className="cloud-key-form" onSubmit={(event) => void saveKey(event)}>
          <Field
            label={`${plan.displayName} API key`}
            hint={`Starts with ${plan.keyPrefixHint}. Sealed in your OS keychain and never written to project files or logs.`}
          >
            <input
              className="input is-mono"
              type="password"
              value={apiKey}
              placeholder={plan.keyPrefixHint}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setApiKey(event.currentTarget.value)}
            />
          </Field>
          <div className="cloud-inline-actions">
            <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!apiKey.trim()}>
              Connect {plan.displayName}
            </Button>
          </div>
        </form>
      ) : (
        <>
          <div className="cloud-account-bar">
            <div className="cloud-account-meta">
              <Badge tone="success" dot>
                Connected
              </Badge>
              {status.keyHint ? <code className="cloud-key-hint">{status.keyHint}</code> : null}
              {status.usage ? (
                <span className="cloud-usage-count">
                  {status.usage.machines}
                  {status.usage.limit ? ` / ${status.usage.limit}` : ""} sandboxes
                </span>
              ) : null}
            </div>
            <div className="cloud-account-actions">
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => void refresh()}>
                Refresh
              </Button>
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => void clearKey()}>
                Disconnect
              </Button>
            </div>
          </div>

          <div className="cloud-section">
            <div className="cloud-section-title">Existing sandboxes</div>
            {sandboxes.length === 0 ? (
              <p className="machine-note">No sandboxes on this account yet. Create one below.</p>
            ) : (
              <ul className="cloud-sandbox-list" aria-label={`${plan.displayName} sandboxes`}>
                {sandboxes.map((box) => (
                  <li key={box.remoteId} className="cloud-sandbox-row">
                    <div className="cloud-sandbox-copy">
                      <span className="cloud-sandbox-name">{box.name}</span>
                      <span className="cloud-sandbox-meta">
                        <code>{box.remoteId}</code>
                        {formatSpecs(box) ? ` · ${formatSpecs(box)}` : ""}
                      </span>
                    </div>
                    <div className="cloud-sandbox-actions">
                      <Badge tone={cloudStateTone(box.state)} dot>
                        {cloudStateLabel(box.state)}
                      </Badge>
                      <Button
                        size="xs"
                        variant="primary"
                        disabled={busy || box.state === "deleting"}
                        onClick={() => void resumeSandbox(box)}
                      >
                        {box.state === "running" ? "Open" : "Resume and open"}
                      </Button>
                      {provider === "instabox" && box.state === "running" ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void runLifecycle(() => cloud.pause({ provider, remoteId: box.remoteId, label: box.name }))
                          }
                        >
                          Pause
                        </Button>
                      ) : null}
                      {box.state === "running" ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void runLifecycle(() => cloud.stop({ provider, remoteId: box.remoteId, label: box.name }))
                          }
                        >
                          Stop
                        </Button>
                      ) : null}
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        onClick={() =>
                          void runLifecycle(() => cloud.delete({ provider, remoteId: box.remoteId, label: box.name }))
                        }
                      >
                        Delete
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <form className="cloud-create-form" onSubmit={(event) => void createSandbox(event)}>
            <div className="cloud-section-title">Create new cloud machine</div>
            <Field label="Machine name" hint="Optional. Letters, numbers, dots, underscores, or dashes.">
              <input
                className="input is-mono"
                value={name}
                maxLength={60}
                placeholder="devbox"
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </Field>
            <label className="cloud-consent">
              <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.currentTarget.checked)} />
              <span>
                I confirm provisioning a new {plan.displayName} machine. {plan.billingNote}
              </span>
            </label>
            {atLimit ? (
              <p className="machine-note">
                Your plan limit ({status.usage?.machines} / {status.usage?.limit}) is currently full. Resume or delete
                an existing sandbox above first.
              </p>
            ) : null}
            <div className="dialog-footer cloud-footer">
              <Button onClick={onClose}>Cancel</Button>
              <Button type="submit" variant="primary" loading={busy} disabled={!consent || atLimit}>
                Create and connect
              </Button>
            </div>
          </form>
        </>
      )}

      {note ? (
        <p className="machine-note cloud-notice" role="status">
          <Icon name="info" size={13} />
          <span>{note}</span>
        </p>
      ) : null}
      {problem ? (
        <p className="inline-error" role="alert">
          <Icon name="alert" size={13} />
          {problem}
        </p>
      ) : null}
      {!status?.configured ? (
        <div className="dialog-footer cloud-footer">
          <Button onClick={onClose}>Close</Button>
        </div>
      ) : null}
    </div>
  );
}

function formatSpecs(box: CloudSandboxInfo): string {
  const parts: string[] = [];
  if (box.specs?.vcpus) parts.push(`${box.specs.vcpus} vCPU`);
  if (box.specs?.memGiB) parts.push(`${box.specs.memGiB} GiB RAM`);
  if (box.specs?.diskGiB) parts.push(`${box.specs.diskGiB} GiB disk`);
  return parts.join(", ");
}

function cloudStateTone(state: CloudSandboxInfo["state"]): BadgeTone {
  switch (state) {
    case "running":
      return "success";
    case "paused":
      return "warning";
    case "creating":
      return "working";
    case "error":
      return "danger";
    default:
      return "neutral";
  }
}

function cloudStateLabel(state: CloudSandboxInfo["state"]): string {
  switch (state) {
    case "running":
      return "Running";
    case "paused":
      return "Paused";
    case "stopped":
      return "Stopped";
    case "creating":
      return "Starting";
    case "deleting":
      return "Deleting";
    case "error":
      return "Error";
    default:
      return "Unknown";
  }
}
