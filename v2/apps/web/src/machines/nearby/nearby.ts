import type { NearbyComputer } from "@zli-v2/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import type { MachineBridge } from "../../runtime/bridge.js";

const LOOK_EVERY_MS = 6_000;

export type PeerApi = NonNullable<MachineBridge["peer"]>;
export type AskApi = PeerApi & Required<Pick<PeerApi, "nearby" | "ask" | "answerCode">>;

/** The parts of the bridge that ask another computer, when this ZLI has them all. */
export function askApi(peer: PeerApi | undefined): AskApi | undefined {
  return peer?.nearby && peer.ask && peer.answerCode ? (peer as AskApi) : undefined;
}

/** Computers on this network that share themselves, looked for again and again while `looking`. */
export function useNearby(
  peer: AskApi | undefined,
  looking: boolean,
): { found: NearbyComputer[] | undefined; look(): void } {
  const [found, setFound] = useState<NearbyComputer[]>();
  const live = useRef(false);
  const look = useCallback(() => {
    void peer?.nearby().then(
      (next) => {
        if (live.current) setFound(next);
      },
      () => {
        if (live.current) setFound((before) => before ?? []);
      },
    );
  }, [peer]);
  useEffect(() => {
    if (!peer || !looking) return;
    live.current = true;
    look();
    const timer = window.setInterval(look, LOOK_EVERY_MS);
    return () => {
      live.current = false;
      window.clearInterval(timer);
    };
  }, [peer, looking, look]);
  return { found, look };
}
