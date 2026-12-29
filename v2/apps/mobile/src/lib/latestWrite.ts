/**
 * Saves values one at a time and always ends on the newest. The first is written at once. Values that arrive while a
 * write runs replace each other, so quick changes do not queue up and an older one can never land last.
 */
export function latestWrite<Value>(write: (value: Value) => Promise<void>): (value: Value) => void {
  let next: { value: Value } | undefined;
  let writing = false;
  const run = async () => {
    writing = true;
    while (next) {
      const { value } = next;
      next = undefined;
      // A failed write leaves the older value stored. The next change tries again.
      await write(value).catch(() => {});
    }
    writing = false;
  };
  return (value) => {
    next = { value };
    if (!writing) void run();
  };
}
