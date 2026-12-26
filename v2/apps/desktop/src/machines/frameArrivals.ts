import type { MoveArrival } from "@zli-v2/contracts";

type Waiting = { pending: MoveArrival[]; taken: MoveArrival[] };

const isDraft = ({ show }: MoveArrival) => "draft" in show;

/**
 * What each framed machine was opened to show. A draft holds the only copy of what the person typed, so it is kept
 * until the machine's page says it is in a message box; a page that closes before that leaves it for the next one.
 */
export class FrameArrivals {
  readonly #machines = new Map<string, Waiting>();

  add(machineId: string, arrival: MoveArrival): void {
    const { pending, taken } = this.#of(machineId);
    // Of chats and settings only the last one asked for matters.
    const kept = isDraft(arrival) ? pending : pending.filter(isDraft);
    this.#machines.set(machineId, { pending: [...kept, arrival], taken });
  }

  /** The next thing to show. */
  take(machineId: string): MoveArrival | undefined {
    const { pending, taken } = this.#of(machineId);
    const [next, ...rest] = pending;
    if (next) this.#machines.set(machineId, { pending: rest, taken: isDraft(next) ? [...taken, next] : taken });
    return next;
  }

  arrived(machineId: string, show: MoveArrival["show"]): void {
    const { pending, taken } = this.#of(machineId);
    const at = taken.findIndex((arrival) => same(arrival.show, show));
    if (at >= 0) this.#machines.set(machineId, { pending, taken: taken.filter((_arrival, index) => index !== at) });
  }

  pageClosed(machineId: string): void {
    const { pending, taken } = this.#of(machineId);
    this.#machines.set(machineId, { pending: [...taken, ...pending], taken: [] });
  }

  /** Drops chats and settings that were not shown yet. */
  forget(machineId: string): void {
    const { pending, taken } = this.#of(machineId);
    this.#machines.set(machineId, { pending: pending.filter(isDraft), taken });
  }

  #of(machineId: string): Waiting {
    return this.#machines.get(machineId) ?? { pending: [], taken: [] };
  }
}

function same(left: MoveArrival["show"], right: MoveArrival["show"]): boolean {
  return (
    "draft" in left &&
    "draft" in right &&
    left.draft.worktreeId === right.draft.worktreeId &&
    left.draft.text === right.draft.text
  );
}
