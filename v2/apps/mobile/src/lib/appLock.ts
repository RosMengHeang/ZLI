export type LockState = {
  status: "checking" | "unreadable" | "off" | "locked" | "open";
  busy: boolean;
  error?: string | undefined;
};

type LockDevice = {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  authenticate(prompt: string): Promise<boolean>;
};

export function createAppLock(device: LockDevice, update: (state: LockState) => void) {
  let state: LockState = { status: "checking", busy: false };
  let generation = 0;

  function set(next: LockState) {
    state = next;
    update(next);
  }

  async function load() {
    if (state.busy || (state.status !== "checking" && state.status !== "unreadable")) return;
    set({ status: "checking", busy: true });
    try {
      const value = await device.read();
      if (value === null || value === "off") set({ status: "off", busy: false });
      else if (value === "on") set({ status: "locked", busy: false });
      else set({ status: "unreadable", busy: false });
    } catch {
      set({ status: "unreadable", busy: false });
    }
  }

  function background() {
    generation++;
    if (state.status === "open") set({ ...state, status: "locked" });
  }

  async function confirm() {
    const { status } = state;
    if (state.busy || status === "checking" || status === "unreadable") return;
    const attempt = generation;
    const prompt =
      status === "locked" ? "Unlock ZLI Remote" : status === "off" ? "Turn on app lock" : "Turn off app lock";
    set({ status, busy: true });
    let verified = false;
    try {
      verified = await device.authenticate(prompt);
    } catch {
      set({ ...state, busy: false, error: "Check your phone’s biometric settings and try again." });
      return;
    }
    if (!verified || attempt !== generation) {
      set({ ...state, busy: false, error: "Could not verify your identity. Try again." });
      return;
    }
    if (status === "locked") {
      set({ status: "open", busy: false });
      return;
    }
    try {
      await device.write(status === "off" ? "on" : "off");
      set({ status: status === "open" ? "off" : attempt === generation ? "open" : "locked", busy: false });
    } catch {
      // A rejected write may have reached secure storage. Recheck before showing the workspace.
      set({ status: "unreadable", busy: false });
    }
  }

  return { load, background, confirm, snapshot: () => state };
}
