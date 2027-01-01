import type { MachineSummary, NearbyComputer, RemoteMachineConfig } from "@zli-v2/contracts";

const EVERY_MS = 45_000;

export type PeerReconnectorDeps = {
  peers(): readonly { config: RemoteMachineConfig; link: MachineSummary["link"]; revoked: boolean }[];
  find(): Promise<NearbyComputer[]>;
  /** Saves where the computer is now, since a home router gives out new addresses. */
  moved(config: RemoteMachineConfig): Promise<unknown>;
  connect(machineId: string): Promise<unknown>;
  everyMs?: number;
};

/**
 * Connects paired computers again by itself: at the start, and whenever one that was away is seen on this network. One
 * that cannot be seen is tried through its relay, when it has one. One the person disconnected stays that way.
 */
export class PeerReconnector {
  readonly #left = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #running = false;

  constructor(private readonly deps: PeerReconnectorDeps) {}

  start(): void {
    this.#timer ??= setInterval(() => void this.check(), this.deps.everyMs ?? EVERY_MS);
    this.#timer.unref?.();
    void this.check();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** The person connected or disconnected it. */
  wanted(machineId: string, wanted: boolean): void {
    if (wanted) this.#left.delete(machineId);
    else this.#left.add(machineId);
  }

  async check(): Promise<void> {
    if (this.#running) return;
    const away = this.deps
      .peers()
      .filter(
        ({ config, link, revoked }) =>
          !revoked && !this.#left.has(config.machineId) && ["idle", "disconnected", "failed"].includes(link),
      );
    if (away.length === 0) return;
    this.#running = true;
    try {
      const found = await this.deps.find();
      await Promise.all(away.map(({ config }) => this.#bring(config, found).catch(() => undefined)));
    } finally {
      this.#running = false;
    }
  }

  async #bring(config: RemoteMachineConfig, found: readonly NearbyComputer[]): Promise<void> {
    const { peer } = config;
    if (!peer) return;
    const seen = found.find((computer) => computer.key === peer.serverPublicKey);
    if (!seen && !peer.relayUrl) return;
    // It may have been disconnected by the person while this looked for it.
    if (this.#left.has(config.machineId)) return;
    const moved = seen && (seen.port !== peer.port || !seen.hosts.some((host) => peer.hosts.includes(host)));
    if (moved) await this.deps.moved({ ...config, peer: { ...peer, hosts: seen.hosts, port: seen.port } });
    try {
      await this.deps.connect(config.machineId);
    } catch (error) {
      // Anyone on the network could have answered with this key, so an address that did not work is not kept.
      if (moved) await this.deps.moved(config);
      throw error;
    }
  }
}
