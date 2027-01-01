import { randomBytes } from "node:crypto";

import {
  DEFAULT_REMOTE_LAUNCHER,
  type MachineView,
  type NearbyComputer,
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
  type PeerInviteCode,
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
  onJoinState?: (event: PeerJoinState) => void;
}

export type PeerJoinState = {
  state: "connecting" | "code" | "pending" | "approved" | "failed";
  message: string;
  /** The digits the other computer shows too. */
  code?: string;
};

/** Where a computer is, from its invitation or from its answer on this network. */
type Known = Pick<PeerInviteCode, "key"> & Partial<Pick<PeerInviteCode, "hosts" | "port" | "relayUrl" | "relayRoom">>;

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

  #asking: { stop: AbortController; answer(same: boolean): void } | undefined;

  /**
   * Asks a computer on this network to let this one in. Both show the same digits when nobody sits in between, so the
   * person has to say they match here, and allow it there, before anything is saved.
   */
  async ask(computer: NearbyComputer): Promise<{ machineId: RemoteMachineId; view: MachineView }> {
    this.#asking?.stop.abort();
    const stop = new AbortController();
    let answer: (same: boolean) => void = () => undefined;
    const matches = new Promise<boolean>((resolve) => {
      answer = resolve;
    });
    const asking = { stop, answer };
    this.#asking = asking;
    const report = (state: PeerJoinState) => {
      if (this.#asking === asking) this.#options.onJoinState?.(state);
    };
    const { name, hosts, port, key } = computer;
    report({ state: "connecting", message: `Connecting to ${name}` });
    try {
      let session: PeerSession | undefined;
      let failure: unknown = new Error(`Could not reach ${name}.`);
      let shown = false;
      for (const host of hosts) {
        try {
          session = await openPeerSession({
            endpoint: { kind: "lan", url: peerLanUrl(host, port) },
            serverPublicKey: fromBase64Url(key),
            clientStatic: await this.#options.secrets.keyPair(),
            target: {
              mode: "ask",
              peerName: this.#peerName().slice(0, 60),
              peerPlatform: this.#peerPlatform,
              onCode: (code) => {
                shown = true;
                report({ state: "code", code, message: `Check that ${name} shows the same code` });
              },
            },
            random: this.#options.random ?? ((length) => new Uint8Array(randomBytes(length))),
            createSocket: this.#options.createSocket ?? defaultCreateWebSocket,
            timeoutMs: this.#options.lanTimeoutMs ?? 3_500,
            approvalTimeoutMs: this.#options.approvalTimeoutMs ?? 125_000,
            signal: stop.signal,
          });
          break;
        } catch (error) {
          failure = error;
          // Once a code was on screen the other computer answered, so another address is not the way in.
          if (shown || stop.signal.aborted) break;
        }
      }
      if (!session?.paired) throw failure;
      const stopped = new Promise<boolean>((resolve) => {
        if (stop.signal.aborted) resolve(false);
        stop.signal.addEventListener("abort", () => resolve(false), { once: true });
      });
      if (!(await Promise.race([matches, stopped]))) {
        // The other side has let someone in by now, so it is told to forget that.
        session.transport.send({ type: "peer.unpair" });
        session.transport.close();
        throw new Error("Asking to connect was cancelled.");
      }
      const result = await this.#save(session, { key, hosts, port });
      report({ state: "approved", message: `Connected to ${name}` });
      return result;
    } catch (error) {
      report({ state: "failed", message: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      if (this.#asking === asking) this.#asking = undefined;
    }
  }

  /** The person compared the digits. Different ones end the asking at once. */
  answerCode(same: boolean): void {
    if (same) this.#asking?.answer(true);
    else this.#asking?.stop.abort();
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

    const result = await this.#save(session, invite, input.label);
    this.#options.onJoinState?.({
      state: "approved",
      message: `Connected to ${input.label?.trim() || session.ready.hostName}.`,
    });
    return result;
  }

  async #save(
    session: PeerSession,
    known: Known,
    wantedLabel?: string,
  ): Promise<{ machineId: RemoteMachineId; view: MachineView }> {
    if (!session.paired) throw new Error("The other computer did not let this one in.");
    const { peerId, credential, grant } = session.paired;
    await this.#options.secrets.setCredential(peerId, credential);

    const machineId = peerMachineId(peerId);
    const alias = SshHostAlias.parse(`peer-${peerId.replace(/[^A-Za-z0-9._-]/gu, "").slice(0, 60)}`);
    const label = wantedLabel?.trim() || session.ready.hostName.slice(0, 60);
    const config = RemoteMachineConfig.parse({
      machineId,
      host: alias,
      label,
      launcher: DEFAULT_REMOTE_LAUNCHER,
      peer: {
        peerId,
        hostName: session.ready.hostName,
        hostPlatform: session.ready.hostPlatform,
        serverPublicKey: known.key,
        fingerprint: keyFingerprint(known.key),
        hosts: session.ready.hosts.length > 0 ? session.ready.hosts : (known.hosts ?? []),
        ...(session.ready.port ? { port: session.ready.port } : known.port ? { port: known.port } : {}),
        ...(session.ready.relayUrl
          ? { relayUrl: session.ready.relayUrl }
          : known.relayUrl
            ? { relayUrl: known.relayUrl }
            : {}),
        ...(session.ready.relayRoom
          ? { relayRoom: session.ready.relayRoom }
          : known.relayRoom
            ? { relayRoom: known.relayRoom }
            : {}),
        grant,
        lastTransport: session.via,
      },
    });

    const view = await this.#options.switcher.upsertPeerMachine(config, session);
    return { machineId, view };
  }
}
