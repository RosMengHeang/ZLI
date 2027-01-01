import type {
  PeerGrant,
  PeerHostPlatform,
  PeerHostStatus,
  PendingPeerApproval,
  ProjectProjection,
} from "@zli-v2/contracts";
import { type FormEvent, useEffect, useState } from "react";

import type { MachineBridge } from "../runtime/bridge.js";
import { SettingsGroup } from "../settings/SettingsLayout.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { ChoiceSegmented } from "../ui/Choice.js";
import { Field } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { StateText } from "../ui/StateText.js";
import { Switch } from "../ui/Switch.js";
import { PairCode } from "./nearby/AskComputerDialog.js";

function platformLabel(platform: PeerHostPlatform): string {
  if (platform === "macos") return "macOS";
  if (platform === "windows") return "Windows";
  return "Linux";
}

export function formatPeerGrant(grant: PeerGrant, projects?: readonly ProjectProjection[]): string {
  if (grant.mode === "full") return "Trusted full control";
  const verb = grant.permission === "read" ? "Read-only" : "Collaborate";
  if (projects && grant.projectIds.length === 1) {
    const found = projects.find((project) => project.projectId === grant.projectIds[0]);
    if (found) return `${verb} · ${found.name}`;
  }
  const count = grant.projectIds.length;
  return `${verb} · ${count} ${count === 1 ? "project" : "projects"}`;
}

/**
 * Settings > Machines section for sharing this computer with other ZLI desktops over LAN or a
 * configurable end-to-end encrypted relay, with one-time invitations, explicit host approval,
 * project-scoped permissions, and live revocation.
 */
export function PeerSharePanel({
  machine,
  projects,
}: {
  machine: MachineBridge;
  projects: readonly ProjectProjection[];
}) {
  const peerApi = machine.peer;
  const [status, setStatus] = useState<PeerHostStatus>();
  const [relayInput, setRelayInput] = useState("");
  const [relayDirty, setRelayDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!peerApi) return;
    let live = true;
    void peerApi.hostStatus().then(
      (next) => {
        if (!live) return;
        setStatus(next);
        setRelayInput(next.relayUrl ?? "");
      },
      (cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : String(cause));
      },
    );
    const off = peerApi.onHostStatus((next) => {
      setStatus(next);
      if (!relayDirty) setRelayInput(next.relayUrl ?? "");
    });
    return () => {
      live = false;
      off();
    };
  }, [peerApi, relayDirty]);

  if (!peerApi) return null;

  const run = async (action: () => Promise<PeerHostStatus>) => {
    setBusy(true);
    setError(undefined);
    try {
      const next = await action();
      setStatus(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const saveRelay = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = relayInput.trim();
    await run(() => peerApi.setRelayUrl(trimmed || null));
    setRelayDirty(false);
  };

  const copyInvite = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_800);
    } catch {
      setError("Could not copy to the clipboard. Select the code and copy it manually.");
    }
  };

  const relayState =
    status?.relayState === "connected"
      ? { text: "Relay connected", tone: "success" as const }
      : status?.relayState === "connecting"
        ? { text: "Connecting relay", tone: "working" as const, busy: true }
        : status?.relayState === "error"
          ? { text: "Relay offline", tone: "warning" as const }
          : undefined;

  return (
    <SettingsGroup title="Share this computer (ZLI-to-ZLI)" bare>
      <div className="peer-share-card">
        <div className="peer-share-head">
          <Switch
            label={`Allow paired ZLI desktops to connect to ${status?.hostName ?? "this computer"}`}
            hint="End-to-end encrypted over LAN or a relay you choose. Computers on your network can then see this one and ask to connect. Each needs your approval once."
            checked={status?.enabled === true}
            disabled={busy || !status}
            onChange={(checked) => void run(() => peerApi.setEnabled(checked))}
          />
          {status ? (
            <div className="peer-share-badges">
              <StateText
                tone={
                  status.state === "listening"
                    ? "success"
                    : status.state === "starting"
                      ? "working"
                      : status.state === "error"
                        ? "danger"
                        : "quiet"
                }
                busy={status.state === "starting"}
              >
                {status.state === "listening"
                  ? "Sharing on"
                  : status.state === "starting"
                    ? "Starting"
                    : status.state === "error"
                      ? "Error"
                      : "Off"}
              </StateText>
              {relayState ? (
                <StateText tone={relayState.tone} busy={relayState.busy === true}>
                  {relayState.text}
                </StateText>
              ) : null}
            </div>
          ) : null}
        </div>

        {error || status?.errorMessage ? (
          <p className="inline-error" role="alert">
            <Icon name="alert" size={13} />
            {error ?? status?.errorMessage}
          </p>
        ) : null}

        {status?.enabled ? (
          <>
            <div className="peer-meta-grid">
              {status.fingerprint ? (
                <div className="peer-meta-row">
                  <span className="peer-meta-label">Host fingerprint</span>
                  <code className="peer-meta-value">{status.fingerprint}</code>
                </div>
              ) : null}
              {status.port && status.hosts.length > 0 ? (
                <div className="peer-meta-row">
                  <span className="peer-meta-label">LAN endpoint</span>
                  <code className="peer-meta-value">
                    {status.hosts[0]}:{status.port}
                  </code>
                </div>
              ) : null}
            </div>

            <form className="peer-relay-form" onSubmit={(event) => void saveRelay(event)}>
              <Field
                label="Internet relay (optional, E2E encrypted)"
                hint="For connecting outside your LAN. The relay routes only ciphertext and never sees keys, projects, or messages. Run your own with node apps/desktop/dist/zli-relay.js."
              >
                <div className="peer-relay-row">
                  <input
                    className="input is-mono"
                    value={relayInput}
                    placeholder="wss://relay.example.com/relay or ws://127.0.0.1:47325/relay"
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(event) => {
                      setRelayInput(event.currentTarget.value);
                      setRelayDirty(true);
                    }}
                  />
                  <Button type="submit" size="sm" disabled={busy || !relayDirty}>
                    Save
                  </Button>
                  {status.relayUrl ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        setRelayInput("");
                        setRelayDirty(false);
                        void run(() => peerApi.setRelayUrl(null));
                      }}
                    >
                      Clear
                    </Button>
                  ) : null}
                </div>
              </Field>
              {status.relayError ? (
                <p className="machine-note" role="status">
                  {status.relayError}
                </p>
              ) : null}
            </form>

            <div className="peer-invite-box">
              <div className="peer-section-head">
                <span className="cloud-section-title">One-time invitation</span>
                {status.invite ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void run(() => peerApi.cancelInvite())}
                  >
                    Cancel invitation
                  </Button>
                ) : (
                  <Button
                    size="xs"
                    variant="primary"
                    disabled={busy}
                    onClick={() => void run(() => peerApi.createInvite())}
                  >
                    Create invitation
                  </Button>
                )}
              </div>
              {status.invite ? (
                <>
                  <code className="peer-invite-code" data-testid="peer-invite-code">
                    {status.invite.code}
                  </code>
                  <div className="peer-invite-actions">
                    <Button
                      size="xs"
                      variant="primary"
                      onClick={() => {
                        if (status.invite) void copyInvite(status.invite.code);
                      }}
                    >
                      {copied ? "Copied" : "Copy invitation code"}
                    </Button>
                    <span className="machine-note">
                      Single-use. Expires at {new Date(status.invite.expiresAt).toLocaleTimeString()}.
                    </span>
                  </div>
                </>
              ) : (
                <p className="machine-note">
                  Paste the invitation into Add a remote machine &gt; ZLI desktop on the other computer, then approve it
                  here with the projects and permissions you choose.
                </p>
              )}
            </div>

            {status.pending.length > 0 ? (
              <div className="peer-section">
                <span className="cloud-section-title">Pending approval ({status.pending.length})</span>
                {status.pending.map((request) => (
                  <PendingApprovalCard
                    key={request.requestId}
                    request={request}
                    projects={projects}
                    busy={busy}
                    onApprove={(grant) => void run(() => peerApi.approve({ requestId: request.requestId, grant }))}
                    onReject={() => void run(() => peerApi.reject(request.requestId))}
                  />
                ))}
              </div>
            ) : null}
          </>
        ) : null}

        {status && status.peers.length > 0 ? (
          <div className="peer-section">
            <span className="cloud-section-title">Paired computers ({status.peers.length})</span>
            <ul className="cloud-sandbox-list" aria-label="Paired computers">
              {status.peers.map((peer) => (
                <li key={peer.peerId} className="cloud-sandbox-row">
                  <div className="cloud-sandbox-copy">
                    <div className="peer-row-title">
                      <span className="cloud-sandbox-name">{peer.name}</span>
                      <Badge tone="quiet">{platformLabel(peer.platform)}</Badge>
                      <Badge tone={peer.grant.mode === "full" ? "warning" : "quiet"}>
                        {formatPeerGrant(peer.grant, projects)}
                      </Badge>
                    </div>
                    <span className="cloud-sandbox-meta">
                      {peer.fingerprint}
                      {peer.connected ? ` · Connected via ${peer.via === "relay" ? "Relay" : "LAN"}` : " · Offline"}
                    </span>
                  </div>
                  <div className="cloud-sandbox-actions">
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void run(() => peerApi.revoke(peer.peerId))}
                    >
                      Revoke
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </SettingsGroup>
  );
}

function PendingApprovalCard({
  request,
  projects,
  busy,
  onApprove,
  onReject,
}: {
  request: PendingPeerApproval;
  projects: readonly ProjectProjection[];
  busy: boolean;
  onApprove(grant: PeerGrant): void;
  onReject(): void;
}) {
  const [mode, setMode] = useState<"projects" | "full">(projects.length > 0 ? "projects" : "full");
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    const first = projects[0];
    return projects.length === 1 && first ? [first.projectId] : [];
  });
  const [permission, setPermission] = useState<"read" | "collaborate">("collaborate");

  const toggleProject = (projectId: string) => {
    setSelectedIds((prev) => (prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId]));
  };

  const canApprove = mode === "full" || selectedIds.length > 0;

  return (
    <div className="peer-approval-card">
      <div className="peer-approval-head">
        <div>
          <div className="peer-row-title">
            <span className="cloud-sandbox-name">{request.peerName}</span>
            <Badge tone="quiet">{platformLabel(request.peerPlatform)}</Badge>
            <StateText tone="quiet">Via {request.via === "relay" ? "Relay" : "LAN"}</StateText>
          </div>
          <span className="cloud-sandbox-meta">Key fingerprint: {request.fingerprint}</span>
        </div>
      </div>
      {request.code ? (
        <>
          <PairCode code={request.code} />
          <p className="machine-note">Allow this only when {request.peerName} shows the same code.</p>
        </>
      ) : null}

      <ChoiceSegmented
        name={`peer-grant-${request.requestId}`}
        label="Access scope"
        value={mode}
        options={[
          { value: "projects", label: "Selected projects", icon: "folder" },
          { value: "full", label: "Trusted full control", icon: "lock" },
        ]}
        onChange={(next) => setMode(next as "projects" | "full")}
      />

      {mode === "projects" ? (
        <div className="peer-approval-scope">
          {projects.length === 0 ? (
            <p className="machine-note">
              No projects are open on this computer yet. Add a project first, or choose Trusted full control for a
              computer you own.
            </p>
          ) : (
            <div className="peer-project-picks">
              {projects.map((project) => (
                <label key={project.projectId} className="cloud-consent">
                  <input
                    type="checkbox"
                    checked={selectedIds.includes(project.projectId)}
                    onChange={() => toggleProject(project.projectId)}
                  />
                  <span>
                    <strong>{project.name}</strong> <code className="cloud-sandbox-meta">{project.path}</code>
                  </span>
                </label>
              ))}
            </div>
          )}
          <ChoiceSegmented
            name={`peer-perm-${request.requestId}`}
            label="Project permission"
            value={permission}
            options={[
              { value: "read", label: "Read only" },
              { value: "collaborate", label: "Collaborate" },
            ]}
            onChange={(next) => setPermission(next as "read" | "collaborate")}
          />
          <p className="machine-note">
            {permission === "read"
              ? "View files, branches, diffs, and agent chats in the selected projects only. No edits, no agent messages, no terminals."
              : "Run supervised agents, create worktrees, and edit files in the selected projects only. No terminals, no full-access mode, and no other folders."}
          </p>
        </div>
      ) : (
        <p className="machine-note">
          Grants access to all projects, terminals, and remote runtime actions on this computer. Use only for your own
          trusted devices.
        </p>
      )}

      <div className="cloud-inline-actions">
        <Button
          size="sm"
          variant="primary"
          disabled={busy || !canApprove}
          onClick={() =>
            onApprove(mode === "full" ? { mode: "full" } : { mode: "projects", projectIds: selectedIds, permission })
          }
        >
          Approve access
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onReject}>
          Decline
        </Button>
      </div>
    </div>
  );
}
