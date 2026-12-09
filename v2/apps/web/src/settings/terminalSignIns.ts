import type { RpcResponse } from "@zli-v2/contracts";

import { listAccounts } from "../accounts/accounts.js";

type Dispatch = (request: unknown) => Promise<RpcResponse | undefined>;

const POLL_MS = 2_000;
/** As long as the background sign-ins get, for someone signing in from a password manager. */
const GIVE_UP_MS = 10 * 60_000;

/**
 * Watches for the login a terminal sign-in writes: the agent saves it in the account's folder, and
 * nothing tells ZLI when that happens. Calls back once the login shows, so the account list and plan
 * readings refresh while the person still watches. Returns a function that stops watching.
 */
export function watchTerminalSignIn(dispatch: Dispatch, accountId: string, onSignedIn: () => void): () => void {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    if (Date.now() - startedAt > GIVE_UP_MS) {
      clearInterval(timer);
      return;
    }
    void listAccounts(dispatch).then(
      (result) => {
        const account = result.accounts.find((candidate) => candidate.id === accountId);
        if (account?.status !== "signed-in") return;
        clearInterval(timer);
        onSignedIn();
      },
      () => undefined,
    );
  }, POLL_MS);
  return () => clearInterval(timer);
}
