import { useSyncExternalStore } from "react";

import { useLink, useMachine } from "../LinkContext.js";
import { changedFile, reviewFor } from "../lib/changes.js";

/** The path of a changed file whose diff the phone can show, for a path an agent wrote. */
export function useChangedFile(worktreeId: string | undefined, path: string | undefined): string | undefined {
  const link = useLink();
  const machine = useMachine();
  return useSyncExternalStore(link.subscribe, () =>
    worktreeId && path && !machine
      ? changedFile(reviewFor(link.getSnapshot().projection, worktreeId), path)
      : undefined,
  );
}
