import type { ThreadProjection } from "@zli-v2/contracts";
import { useState } from "react";

import { useLink } from "../LinkContext.js";
import { sendCommand } from "../lib/launch.js";

/** Stops a chat's running turn. The agent stays and takes the next message. */
export function useInterrupt(
  thread: ThreadProjection | undefined,
  onError: (message: string | undefined) => void,
): { interrupting: boolean; interrupt: () => void } {
  const link = useLink();
  const [interrupting, setInterrupting] = useState(false);
  const interrupt = async () => {
    if (!thread) return;
    setInterrupting(true);
    onError(undefined);
    const outcome = await sendCommand(
      link,
      {
        type: "thread.interrupt",
        threadId: thread.threadId,
        ...(thread.activeTurnId ? { turnId: thread.activeTurnId } : {}),
      },
      "The agent could not be interrupted.",
    );
    setInterrupting(false);
    if (!outcome.ok) onError(outcome.error);
  };
  return { interrupting, interrupt: () => void interrupt() };
}
