import { type RpcResponse, SubAgentTranscriptResult } from "@zli-v2/contracts";
import { useEffect, useRef, useState } from "react";

import { makeCommandId } from "../runtime/commandId.js";

type Dispatch = (request: unknown) => Promise<RpcResponse | undefined>;

export type SubAgentTranscript = Extract<SubAgentTranscriptResult, { state: "read" }>;

const LIVE_POLL_MS = 1_500;
/** A finished sub-agent can be messaged again from anywhere, so it is still looked at, only less often. */
const IDLE_POLL_MS = 5_000;

async function readSubAgent(
  dispatch: Dispatch,
  request: { threadId: string; activityId: string; known: string | undefined },
): Promise<SubAgentTranscriptResult | undefined> {
  try {
    const response = await dispatch({
      protocolVersion: 1,
      commandId: makeCommandId(),
      command: {
        type: "subAgent.transcript",
        threadId: request.threadId,
        activityId: request.activityId,
        ...(request.known ? { known: request.known } : {}),
      },
    });
    return response?.accepted ? SubAgentTranscriptResult.safeParse(response.result).data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A sub-agent's conversation, kept current while its page is open. Undefined until it is read, and for good when
 * its agent keeps no transcript. The page is keyed by sub-agent, so one use always follows the same one.
 */
export function useSubAgentTranscript(
  dispatch: Dispatch,
  { threadId, activityId, live }: { threadId: string; activityId: string; live: boolean },
): SubAgentTranscript | undefined {
  const [transcript, setTranscript] = useState<SubAgentTranscript>();
  const known = useRef<string>(undefined);
  const latestDispatch = useRef(dispatch);
  latestDispatch.current = dispatch;
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      if (!document.hidden) {
        const result = await readSubAgent(latestDispatch.current, { threadId, activityId, known: known.current });
        if (stopped) return;
        if (result?.state === "read") {
          known.current = result.revision;
          setTranscript(result);
        }
      }
      timer = setTimeout(() => void look(), live ? LIVE_POLL_MS : IDLE_POLL_MS);
    };
    void look();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [threadId, activityId, live]);
  return transcript;
}
