/**
 * Keeps what the page saves for one machine away from another. Project ids come from folder paths, so the same
 * repository has the same id on this computer and on a host; without this, a draft, a pinned branch, or an
 * approval saved for one would show up on the other.
 *
 * This computer keeps the plain keys it always had. A remote page reads and writes its own prefixed keys,
 * except for the appearance and personal settings below, which follow the person to every machine.
 */
const SHARED_KEYS: ReadonlySet<string> = new Set([
  // Theme, fonts, layout, and shortcuts. Its one path setting, the worktree folder, is ignored for hosts.
  "zli.settings.v1",
  "zli.sidebarWidth",
  "zli.prompts.v1",
  "zli.notificationSound.custom",
  "zli.sidebar.updatesDismissed",
]);

export function machineStoragePrefix(machineId: string): string {
  return `zli.machine:${machineId}:`;
}

/** A Storage that keeps every key except the shared ones under `prefix`. */
export function namespacedStorage(base: Storage, prefix: string, shared: ReadonlySet<string> = SHARED_KEYS): Storage {
  const mapped = (key: string) => (shared.has(key) ? key : `${prefix}${key}`);
  const ownKeys = (): string[] => {
    const keys: string[] = [];
    for (let index = 0; index < base.length; index += 1) {
      const key = base.key(index);
      if (key === null) continue;
      if (key.startsWith(prefix)) keys.push(key.slice(prefix.length));
      else if (shared.has(key)) keys.push(key);
    }
    return keys;
  };
  const storage = {
    getItem: (key: string) => base.getItem(mapped(String(key))),
    setItem: (key: string, value: string) => base.setItem(mapped(String(key)), String(value)),
    removeItem: (key: string) => base.removeItem(mapped(String(key))),
    clear: () => {
      for (const key of ownKeys()) if (!shared.has(key)) base.removeItem(mapped(key));
    },
    key: (index: number) => ownKeys()[index] ?? null,
    get length() {
      return ownKeys().length;
    },
  };
  return storage as Storage;
}

/**
 * Replaces the page's localStorage and sessionStorage with machine-scoped ones. Runs before any other module
 * of the page reads storage, so it is imported first by the entry point.
 */
export function installMachineStorage(target: Window & typeof globalThis = window): void {
  let machine: { machineId: string; kind: string } | undefined;
  try {
    machine = target.zli?.machine?.current();
  } catch {
    machine = undefined;
  }
  if (!machine || machine.kind === "local") return;
  const prefix = machineStoragePrefix(machine.machineId);
  for (const name of ["localStorage", "sessionStorage"] as const) {
    let base: Storage;
    try {
      base = target[name];
    } catch {
      continue;
    }
    Object.defineProperty(target, name, {
      configurable: true,
      enumerable: true,
      value: namespacedStorage(base, prefix),
    });
  }
}

if (typeof window !== "undefined") installMachineStorage();
