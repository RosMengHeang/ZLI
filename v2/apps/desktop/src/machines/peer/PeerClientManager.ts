import { randomBytes } from "node:crypto";

import {
  DEFAULT_REMOTE_LAUNCHER,
  type MachineView,
  type PeerHostPlatform,
  PeerInvitePreview,
  type PeerJoinInput,
  peerMachineId,
  RemoteMachineConfig,
  type RemoteMachineId,
  SshHostAlias,
} from "@zli-v2/contracts";
import {
  type CreateWebSocket,
  decodePeerInvite,
  fromBase64Url,
  keyFingerprint,
  openPeerSession,
  PeerConnectError,
  type PeerConnectEndpoint,
  type PeerSession,
  peerLanUrl,
  type RandomBytes,
} from "@zli-v2/remote-protocol";

import { currentPeerPlatform, defaultHostName } from "./PeerHostManager.js";
import { defaultCreateWebSocket } from "./PeerMachine.js";
import type { PeerSecretStore } from "./PeerSecretStore.js";

export type PeerClientSwitcher = {
  upsertPeerMachine(config: RemoteMachineConfig, initialSession?: PeerSession): Promise<MachineView>;
};

export interface PeerClientManagerOptions {
  secrets: PeerSecretStore;
  switcher: PeerClientSwitcher;
  peerName?: () => string;
  peerPlatform?: PeerHostPlatform;
  lanTimeoutMs?: number;
  approvalTimeoutMs?: number;
  random?: RandomBytes;
  now?: () => number;
  createSocket?: CreateWebSocket;
  onJoinState?: (event: { state: "connecting" | "pending" | "approved" | "failed"; message: string }) => void;
}

/**
 * Client-side orchestrator for previewing a host's one-time invitation code, requesting access
 * over LAN or blind E2E relay, saving the approved credential into PeerSecretStore, and registering
 * the paired machine in MachineSwitcher.
 */
export class PeerClientManager {
  readonly #options: PeerClientManagerOptions;
  readonly #peerName: () => string;
  readonly #peerPlatform: PeerHostPlatform;

  constructor(options: PeerClientManagerOptions) {
    this.#options = options;
    this.#peerName = options.peerName ?? defaultHostName;
    this.#peerPlatform = options.peerPlatform ?? currentPeerPlatform();
  }

  previewInvite(inviteCode: string): PeerInvitePreview {
    const invite = decodePeerInvite(inviteCode);
    const now = this.#options.now?.() ?? Date.now();
    return PeerInvitePreview.parse({
      hostName: invite.hostName,
      hostPlatform: invite.hostPlatform,
      fingerprint: keyFingerprint(invite.key),
      hosts: invite.hosts,
      ...(invite.port ? { port: invite.port } : {}),
      ...(invite.relayUrl ? { relayUrl: invite.relayUrl } : {}),
      expiresAt: new Date(invite.expiresAt).toISOString(),
      expired: invite.expiresAt <= now,
    });
  }

  async join(input: PeerJoinInput): Promise<{ machineId: RemoteMachineId; view: MachineView }> {
    const invite = decodePeerInvite(input.inviteCode);
    const now = this.#options.now?.() ?? Date.now();
    if (invite.expiresAt <= now) {
      throw new Error("That invitation code has expired. Create a new invitation on the host computer.");
    }

    const endpoints: PeerConnectEndpoint[] = [];
    if (invite.port) {
      for (const host of invite.hosts) {
        endpoints.push({ kind: "lan", url: peerLanUrl(host, invite.port) });
      }
    }
    if (invite.relayUrl && invite.relayRoom) {
      endpoints.push({ kind: "relay", url: invite.relayUrl, roomId: invite.relayRoom });
    }
    if (endpoints.length === 0) {
      throw new Error("The invitation code does not include a reachable LAN address or relay.");
    }

    const clientStatic = await this.#options.secrets.keyPair();
    const serverPublicKey = fromBase64Url(invite.key);
    const inviteSecret = fromBase64Url(invite.secret);
    const random = this.#options.random ?? ((len: number) => new Uint8Array(randomBytes(len)));
    const createSocket = this.#options.createSocket ?? defaultCreateWebSocket;

    this.#options.onJoinState?.({
      state: "connecting",
      message: `Connecting to ${invite.hostName}...`,
    });

    let session: PeerSession | undefined;
    let lastError: unknown;
    for (const endpoint of endpoints) {
      try {
        session = await openPeerSession({
          endpoint,
          serverPublicKey,
          clientStatic,
          target: {
            mode: "pair",
            inviteId: invite.inviteId,
            inviteSecret,
            peerName: this.#peerName().slice(0, 60),
            peerPlatform: this.#peerPlatform,
            onPending: (message) => {
              this.#options.onJoinState?.({ state: "pending", message });
            },
          },
          random,
          createSocket,
          timeoutMs: endpoint.kind === "lan" ? (this.#options.lanTimeoutMs ?? 3_500) : 12_000,
          approvalTimeoutMs: this.#options.approvalTimeoutMs ?? 125_000,
        });
        break;
      } catch (error) {
        lastError = error;
        if (
          error instanceof PeerConnectError &&
          (error.failure === "rejected" ||
            error.failure === "invite-invalid" ||
            error.failure === "handshake" ||
            error.failure === "rate-limited")
        ) {
          this.#options.onJoinState?.({ state: "failed", message: error.message });
          throw error;
        }
      }
    }

    if (!session?.paired) {
      const err = lastError instanceof Error ? lastError : new Error("Could not reach the host computer.");
      this.#options.onJoinState?.({ state: "failed", message: err.message });
      throw err;
    }

    const { peerId, credential, grant } = session.paired;
    await this.#options.secrets.setCredential(peerId, credential);

    const machineId = peerMachineId(peerId);
    const alias = SshHostAlias.parse(`peer-${peerId.replace(/[^A-Za-z0-9._-]/gu, "").slice(0, 60)}`);
    const label = input.label?.trim() || session.ready.hostName.slice(0, 60);
    const config = RemoteMachineConfig.parse({
      machineId,
      host: alias,
      label,
      launcher: DEFAULT_REMOTE_LAUNCHER,
      peer: {
        peerId,
        hostName: session.ready.hostName,
        hostPlatform: session.ready.hostPlatform,
        serverPublicKey: invite.key,
        fingerprint: keyFingerprint(invite.key),
        hosts: session.ready.hosts.length > 0 ? session.ready.hosts : invite.hosts,
        ...(session.ready.port ? { port: session.ready.port } : invite.port ? { port: invite.port } : {}),
        ...(session.ready.relayUrl
          ? { relayUrl: session.ready.relayUrl }
          : invite.relayUrl
            ? { relayUrl: invite.relayUrl }
            : {}),
        ...(session.ready.relayRoom
          ? { relayRoom: session.ready.relayRoom }
          : invite.relayRoom
            ? { relayRoom: invite.relayRoom }
            : {}),
        grant,
        lastTransport: session.via,
      },
    });

    const view = await this.#options.switcher.upsertPeerMachine(config, session);
    this.#options.onJoinState?.({ state: "approved", message: `Connected to ${label}.` });
    return { machineId, view };
  }
}
