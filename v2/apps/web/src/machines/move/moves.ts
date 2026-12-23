import type { MachineId, MoveProgress, ThreadId } from "@zli-v2/contracts";
import { useEffect, useState } from "react";

import type { MachineBridge } from "../../runtime/bridge.js";

export type MoveApi = NonNullable<MachineBridge["move"]>;

/** Every move this ZLI is running or has just finished, kept current by the main process. */
export function useMoves(api: MoveApi | undefined): MoveProgress[] {
  const [moves, setMoves] = useState<MoveProgress[]>([]);
  useEffect(() => {
    if (!api) return;
    let live = true;
    const off = api.onChange((next) => setMoves(next));
    void api.list().then(
      (next) => {
        if (live) setMoves(next);
      },
      () => undefined,
    );
    return () => {
      live = false;
      off();
    };
  }, [api]);
  return moves;
}

/** A chat the person wants somewhere else. `to` is set when there is one place it can mean, as for Bring back. */
export type MoveRequest = {
  threadId: ThreadId;
  from: MachineId;
  to?: MachineId;
  title: string;
  /** The old copy here that the chat comes home to. */
  returnsTo?: ThreadId;
};

const EVENT = "zli:move-chat";

/** Asks the shell for the Move dialog from inside a chat, without a callback through every layer between them. */
export function requestMove(request: MoveRequest): void {
  window.dispatchEvent(new CustomEvent<MoveRequest>(EVENT, { detail: request }));
}

export function onMoveRequest(open: (request: MoveRequest) => void): () => void {
  const listener = (event: Event) => open((event as CustomEvent<MoveRequest>).detail);
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
