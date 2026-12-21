import type { PeerInvitePreview } from "@zli-v2/contracts";
import { type FormEvent, useEffect, useRef, useState } from "react";

import type { MachineBridge } from "../runtime/bridge.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Field } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";

export function JoinPeerPane({
  machine,
  onClose,
  onConnected,
}: {
  machine: MachineBridge;
  onClose(): void;
  onConnected(machineId: string, alreadyConnected?: boolean): void;
}) {
  const peerApi = machine.peer;
  const [inviteCode, setInviteCode] = useState("");
  const [label, setLabel] = useState("");
  const [preview, setPreview] = useState<PeerInvitePreview>();
  const [previewError, setPreviewError] = useState<string>();
  const [joinStatus, setJoinStatus] = useState<string>();
  const [joining, setJoining] = useState(false);
  const [problem, setProblem] = useState<string>();
  const codeRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    codeRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!peerApi) return;
    const off = peerApi.onJoinState((event) => {
      if (event.state === "connecting" || event.state === "pending") {
        setJoinStatus(event.message);
      }
    });
    return off;
  }, [peerApi]);

  useEffect(() => {
    const trimmed = inviteCode.trim();
    if (!trimmed || !peerApi) {
      setPreview(undefined);
      setPreviewError(undefined);
      return;
    }
    let live = true;
    void peerApi.previewInvite(trimmed).then(
      (parsed) => {
        if (!live) return;
        setPreview(parsed);
        setPreviewError(
          parsed.expired ? "This invitation has expired. Create a new one on the host computer." : undefined,
        );
      },
      (cause: unknown) => {
        if (!live) return;
        setPreview(undefined);
        setPreviewError(cause instanceof Error ? cause.message : String(cause));
      },
    );
    return () => {
      live = false;
    };
  }, [inviteCode, peerApi]);

  if (!peerApi) {
    return (
      <div className="dialog-body">
        <p className="machine-note">Desktop-to-desktop sharing is not available in this build.</p>
      </div>
    );
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!preview || preview.expired) return;
    setJoining(true);
    setProblem(undefined);
    setJoinStatus(`Connecting to ${preview.hostName}...`);
    try {
      const result = await peerApi.join({
        inviteCode: inviteCode.trim(),
        ...(label.trim() ? { label: label.trim() } : {}),
      });
      onConnected(result.machineId, true);
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : String(cause));
      setJoinStatus(undefined);
    } finally {
      setJoining(false);
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)}>
      <div className="dialog-body">
        <Field
          label="One-time invitation code"
          hint="On the host computer (for example your Mac mini), open Settings > Machines > Share this computer and click Create invitation."
        >
          <textarea
            ref={codeRef}
            className="input is-mono peer-invite-input"
            rows={3}
            value={inviteCode}
            placeholder="zli-peer:..."
            spellCheck={false}
            autoComplete="off"
            disabled={joining}
            onChange={(event) => setInviteCode(event.currentTarget.value)}
          />
        </Field>

        {preview ? (
          <div className="cloud-plan-box">
            <div className="cloud-plan-head">
              <span className="cloud-plan-name">{preview.hostName}</span>
              <Badge tone={preview.expired ? "danger" : "quiet"}>
                {preview.hostPlatform === "macos" ? "macOS" : preview.hostPlatform === "windows" ? "Windows" : "Linux"}
              </Badge>
            </div>
            <p className="cloud-plan-specs">Key fingerprint: {preview.fingerprint}</p>
            <p className="machine-note">
              {[
                preview.port && preview.hosts.length > 0 ? `LAN (${preview.hosts[0]}:${preview.port})` : "",
                preview.relayUrl ? `E2E Relay (${preview.relayUrl})` : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
        ) : null}

        <Field label="Name in ZLI" hint="Optional. Shown in Machines and New agent.">
          <input
            className="input"
            value={label}
            maxLength={60}
            placeholder={preview?.hostName ?? "Mac mini"}
            disabled={joining}
            onChange={(event) => setLabel(event.currentTarget.value)}
          />
        </Field>

        {joinStatus && joining ? (
          <p className="loading-line" role="status">
            <span className="spinner" aria-hidden="true" />
            {joinStatus}
          </p>
        ) : null}

        {previewError || problem ? (
          <p className="inline-error" role="alert">
            <Icon name="alert" size={13} />
            {problem ?? previewError}
          </p>
        ) : null}
      </div>
      <div className="dialog-footer">
        <Button onClick={onClose} disabled={joining}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={joining} disabled={!preview || preview.expired}>
          Request access
        </Button>
      </div>
    </form>
  );
}
