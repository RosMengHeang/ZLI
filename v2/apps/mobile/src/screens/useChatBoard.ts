import { boardLine, chatBoard } from "@zli-v2/client-runtime";
import type { RuntimeProjection } from "@zli-v2/contracts";
import { useEffect, useMemo, useRef, useState } from "react";

const REFRESH_MS = 1_000;
const TICK_MS = 30_000;

/** The projection at most once a second, for the board: a chat that streams changes it far more often. */
export function useSlowProjection(projection: RuntimeProjection | undefined) {
  const [shown, setShown] = useState({ projection, now: Date.now() });
  const latest = useRef(projection);
  const waiting = useRef<ReturnType<typeof setTimeout>>(undefined);
  latest.current = projection;
  useEffect(() => {
    if (projection === shown.projection || waiting.current) return;
    waiting.current = setTimeout(
      () => {
        waiting.current = undefined;
        setShown({ projection: latest.current, now: Date.now() });
      },
      shown.projection ? REFRESH_MS : 0,
    );
  }, [projection, shown]);
  useEffect(() => {
    const timer = setInterval(() => setShown({ projection: latest.current, now: Date.now() }), TICK_MS);
    return () => {
      clearInterval(timer);
      clearTimeout(waiting.current);
      waiting.current = undefined;
    };
  }, []);
  return shown;
}

/** The board in one line: "2 need you, 1 working". */
export function useBoardLine(projection: RuntimeProjection | undefined): string | undefined {
  const shown = useSlowProjection(projection);
  return useMemo(() => (shown.projection ? boardLine(chatBoard(shown.projection, shown.now)) : undefined), [shown]);
}
