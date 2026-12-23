/** Tries of a command that writes the index while another git process holds index.lock. */
const LOCK_ATTEMPTS = 6;

/**
 * Runs a command that writes the index. An agent's own git, or a person's, can hold index.lock at that moment, and
 * git then fails at once. It is tried again a few times, for about four seconds in all, before the failure is
 * reported; the nth retry waits n times `retryMs`.
 */
export async function whenUnlocked<T>(run: () => Promise<T>, retryMs = 250): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const locked =
        error instanceof Error && "stderr" in error && /index\.lock'?: File exists/iu.test(`${error.stderr}`);
      if (!locked || attempt >= LOCK_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryMs * attempt));
    }
  }
}
