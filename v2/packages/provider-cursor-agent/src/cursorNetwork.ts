import { AsyncLocalStorage } from "node:async_hooks";

const readOnlyMessage = new AsyncLocalStorage<true>();
let guard: typeof fetch | undefined;

/** Cursor's own hosts over HTTPS, or the server a person points the SDK at. */
function isCursor(url: URL): boolean {
  if (url.protocol === "https:" && /(^|\.)cursor\.(com|sh)$/u.test(url.hostname)) return true;
  return [process.env.CURSOR_BACKEND_URL, process.env.CURSOR_API_BASE_URL].some(
    (own) => own && URL.canParse(own) && new URL(own).origin === url.origin,
  );
}

/**
 * Runs a read-only message so that the SDK reaches only Cursor. Its fetch tool opens any address Cursor's server names,
 * from ZLI's own process, and so could reach servers on this computer. The SDK has no option for it and calls the
 * global fetch, so that is where the limit sits. Everything else in ZLI fetches as before.
 */
export function onlyCursorNetwork<T>(run: () => T): T {
  // Checked for each message, in case something replaced fetch since the last one.
  if (globalThis.fetch !== guard) {
    const open = globalThis.fetch;
    guard = async (input, init) => {
      if (!readOnlyMessage.getStore()) return open(input, init);
      const url = new URL(input instanceof Request ? input.url : input);
      if (!isCursor(url)) throw new Error("A read-only chat cannot open web addresses.");
      // A redirect could lead anywhere, so it is an error too.
      return open(input, { ...init, redirect: "error" });
    };
    globalThis.fetch = guard;
  }
  return readOnlyMessage.run(true, run);
}

/** Runs ZLI's own code from inside a read-only message, and all that code starts, without the message's limit. */
export function withoutNetworkLimit(run: () => void): void {
  readOnlyMessage.exit(run);
}
