import { useSyncExternalStore } from "react";

type Subscribe = (listener: () => void) => () => void;

/**
 * React renders each store update at once, ahead of state set in effects, and throws error #185 when more than 50
 * renders in a row each leave such state waiting. Staying well under that leaves room for a few turns of the event
 * loop to pass before React gets to the waiting state.
 */
const RENDERS_PER_TURN = 10;

let renders = 0;
let counted = false;
let turnScheduled = false;
const waiting = new Set<() => void>();

/** Runs in a later turn of the event loop. Not a timer: those slow to once a second in a hidden window. */
function nextTurn(run: () => void): void {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    run();
  };
  channel.port2.postMessage(undefined);
}

function startTurn(): void {
  turnScheduled = false;
  renders = 0;
  const due = [...waiting];
  waiting.clear();
  for (const listener of due) deliver(listener);
}

function deliver(listener: () => void): void {
  if (!turnScheduled) {
    turnScheduled = true;
    nextTurn(startTurn);
  }
  if (!counted) {
    if (renders >= RENDERS_PER_TURN) {
      waiting.add(listener);
      return;
    }
    // React renders everything told in one go together, so that counts once.
    renders += 1;
    counted = true;
    queueMicrotask(() => {
      counted = false;
    });
  }
  waiting.delete(listener);
  listener();
}

const paced = new WeakMap<Subscribe, Subscribe>();

/** The same function for the same store, since React subscribes again whenever it gets a different one. */
function pacedSubscribe(subscribe: Subscribe): Subscribe {
  let known = paced.get(subscribe);
  if (!known) {
    known = (listener) => {
      const told = () => deliver(listener);
      const stop = subscribe(told);
      return () => {
        waiting.delete(listener);
        stop();
      };
    };
    paced.set(subscribe, known);
  }
  return known;
}

/**
 * React's useSyncExternalStore, safe for stores that update many times in a row, such as one answer per worktree.
 * The first updates render at once; the rest of a burst render together a moment later, with the newest value.
 */
export function useExternalStore<T>(subscribe: Subscribe, getSnapshot: () => T, getServerSnapshot?: () => T): T {
  return useSyncExternalStore(pacedSubscribe(subscribe), getSnapshot, getServerSnapshot);
}
