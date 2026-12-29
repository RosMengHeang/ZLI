import type { ProjectionChange } from "@zli-v2/client-runtime";
import type { RpcResponse, RuntimeProjection } from "@zli-v2/contracts";
import type { PhoneMachine } from "@zli-v2/remote-protocol";

import { MachineUpstream } from "./MachineUpstream.js";
import { type ListedMachine, phoneMachineId, phoneMachineList, phoneMachineNames } from "./phoneMachineList.js";

/** The machines the desktop is connected to. `MachineSwitcher` is one. */
export interface PhoneMachineSource {
  remotes(): readonly (ListedMachine & {
    subscribe(listener: (projection: RuntimeProjection, change: ProjectionChange) => void): () => void;
  })[];
  /** Tells when a machine was added, removed, connected or lost. */
  onView(listener: () => void): () => void;
  /** Tells when anything changed on any machine. */
  onMachineProjection(listener: () => void): () => void;
  frameDispatch(machineId: string, request: unknown): Promise<RpcResponse>;
}

export type OpenedMachine = {
  upstream: MachineUpstream;
  projection(): RuntimeProjection | undefined;
};

/** A machine's whole projection, under the id and name phones know it by. */
export type WatchedMachine = { id: string; name: string; projection: RuntimeProjection | undefined };

const LIST_INTERVAL_MS = 1_000;
export const MACHINES_OFF = "Chats from other computers are turned off on the desktop.";
const MACHINE_GONE = "That computer is no longer in ZLI on the desktop.";

/** Shows paired phones the chats on the desktop's other machines, while the person allows it. */
export class PhoneMachines {
  readonly #source: PhoneMachineSource;
  readonly #enabled: () => boolean;
  readonly #followers = new Set<(machines: PhoneMachine[]) => void>();
  readonly #watchers = new Set<(machines: WatchedMachine[]) => void>();
  /** Open connections, each with a check that ends it once it may not go on. */
  readonly #open = new Set<() => void>();
  #sent = "";
  #sentAt = Number.NEGATIVE_INFINITY;
  #timer: NodeJS.Timeout | undefined;
  readonly #stops: (() => void)[];

  constructor(source: PhoneMachineSource, enabled: () => boolean) {
    this.#source = source;
    this.#enabled = enabled;
    this.#stops = [
      source.onView(() => {
        this.#check();
        this.#changed();
        this.#watched();
      }),
      source.onMachineProjection(() => {
        this.#changed();
        this.#watched();
      }),
    ];
  }

  get enabled(): boolean {
    return this.#enabled();
  }

  list(): PhoneMachine[] {
    return this.#enabled() ? phoneMachineList(this.#source.remotes()) : [];
  }

  /** Sends the list now and, at most once a second, whenever it changed. */
  follow(listener: (machines: PhoneMachine[]) => void): () => void {
    const list = this.list();
    if (this.#followers.size === 0) {
      this.#sent = JSON.stringify(list);
      this.#sentAt = Date.now();
    }
    this.#followers.add(listener);
    listener(list);
    return () => this.#followers.delete(listener);
  }

  /** Gives every machine now and on each change, or none while the setting is off. */
  watch(listener: (machines: WatchedMachine[]) => void): () => void {
    this.#watchers.add(listener);
    listener(this.#machines());
    return () => this.#watchers.delete(listener);
  }

  /** Call after the setting changed. Turned off, every open machine chat ends and the lists empty. */
  settingChanged(): void {
    this.#check();
    this.#publish();
    this.#watched();
  }

  /** A connection to one machine, or why there is none. `lost` is called once if it ends by itself. */
  open(
    id: string,
    listener: { receive(message: unknown): void; lost(message: string): void },
  ): OpenedMachine | { error: string } {
    if (!this.#enabled()) return { error: MACHINES_OFF };
    const machines = this.#source.remotes();
    const machine = machines.find((entry) => phoneMachineId(entry.config.machineId) === id);
    if (!machine) return { error: MACHINE_GONE };
    const { machineId } = machine.config;
    const name = phoneMachineNames(machines.map((entry) => entry.config)).get(machineId) ?? "That computer";
    if (machine.summary().link !== "connected") {
      return { error: `The desktop is not connected to ${name}. Connect to it in ZLI on the desktop.` };
    }
    const check = () => {
      const message = !this.#enabled()
        ? MACHINES_OFF
        : // A machine that was added again is a new object with a link of its own.
          !this.#source.remotes().includes(machine)
          ? MACHINE_GONE
          : machine.summary().link !== "connected"
            ? `The desktop lost its connection to ${name}.`
            : undefined;
      if (!message) return;
      upstream.close();
      listener.lost(message);
    };
    const upstream = new MachineUpstream({
      name,
      projection: () => machine.projection(),
      subscribe: (change) => machine.subscribe(change),
      dispatch: (request) => this.#source.frameDispatch(machineId, request),
      receive: (message) => listener.receive(message),
      onClose: () => this.#open.delete(check),
    });
    this.#open.add(check);
    return { upstream, projection: () => machine.projection() };
  }

  dispose(): void {
    for (const stop of this.#stops) stop();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#followers.clear();
    this.#watchers.clear();
  }

  #check(): void {
    for (const check of [...this.#open]) check();
  }

  #machines(): WatchedMachine[] {
    if (!this.#enabled()) return [];
    const machines = this.#source.remotes();
    const names = phoneMachineNames(machines.map((machine) => machine.config));
    return machines.map((machine) => ({
      id: phoneMachineId(machine.config.machineId),
      name: names.get(machine.config.machineId) ?? "Remote computer",
      projection: machine.projection(),
    }));
  }

  #watched(): void {
    if (this.#watchers.size === 0) return;
    const machines = this.#machines();
    for (const watcher of [...this.#watchers]) watcher(machines);
  }

  #changed(): void {
    if (this.#followers.size === 0 || this.#timer || !this.#enabled()) return;
    const wait = Math.max(0, this.#sentAt + LIST_INTERVAL_MS - Date.now());
    this.#timer = setTimeout(() => this.#publish(), wait);
    this.#timer.unref?.();
  }

  #publish(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#followers.size === 0) return;
    const list = this.list();
    // Counted even when nothing changed, since making the list is the work being held back.
    this.#sentAt = Date.now();
    const sent = JSON.stringify(list);
    if (sent === this.#sent) return;
    this.#sent = sent;
    for (const follower of [...this.#followers]) follower(list);
  }
}
