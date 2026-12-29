/** What the updater needs from expo-updates, so the timing can be tested without a phone. */
export type UpdateSource = {
  /** Asks Expo's server for a newer update on this build's channel, and downloads it if there is one. */
  download(): Promise<boolean>;
  /** Restarts the app's JavaScript on the downloaded update. */
  apply(): Promise<void>;
};

/** `ready` is downloaded and waiting for a restart. `failed` is only for a check the person asked for. */
export type UpdateState = "idle" | "checking" | "current" | "ready" | "restarting" | "failed";

/**
 * Keeps the app on the newest update without restarting it in front of the person: it looks for one
 * each time the app comes to the screen, and switches to a downloaded one once the app has left it.
 * Settings can also update right away.
 */
export class AppUpdater {
  readonly #source: UpdateSource;
  readonly #listeners = new Set<() => void>();
  #state: UpdateState = "idle";
  #checking: Promise<void> | undefined;

  constructor(source: UpdateSource) {
    this.#source = source;
  }

  getState = (): UpdateState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  async onVisible(): Promise<void> {
    await this.#check();
    // Offline, or Expo's server did not answer: the next time the app opens tries again.
    if (this.#state === "failed") this.#set("idle");
  }

  async onHidden(): Promise<void> {
    await this.#apply();
  }

  /** The person asked for the newest version now, so a downloaded one starts at once. */
  async updateNow(): Promise<void> {
    await this.#check();
    await this.#apply();
  }

  #check(): Promise<void> {
    if (this.#state === "ready" || this.#state === "restarting") return Promise.resolve();
    this.#checking ??= this.#download().finally(() => {
      this.#checking = undefined;
    });
    return this.#checking;
  }

  async #download(): Promise<void> {
    this.#set("checking");
    try {
      this.#set((await this.#source.download()) ? "ready" : "current");
    } catch {
      this.#set("failed");
    }
  }

  async #apply(): Promise<void> {
    if (this.#state !== "ready") return;
    this.#set("restarting");
    try {
      await this.#source.apply();
    } catch {
      // The update stays downloaded, and the app opens on it next launch.
      this.#set("ready");
    }
  }

  #set(state: UpdateState): void {
    if (state === this.#state) return;
    this.#state = state;
    for (const listener of [...this.#listeners]) listener();
  }
}

/** What Settings says about updates, and its button. Without a `button` there is nothing to press. */
export function updateView(state: UpdateState, enabled: boolean): { title: string; detail: string; button?: string } {
  if (!enabled) return { title: "Updates are off", detail: "This build does not update itself." };
  switch (state) {
    case "current":
      return { title: "Up to date", detail: "You have the newest update.", button: "Check again" };
    case "ready":
      return { title: "Update ready", detail: "ZLI Remote restarts to use it.", button: "Update now" };
    case "failed":
      return {
        title: "Could not check",
        detail: "Check your connection.",
        button: "Try again",
      };
    case "checking":
      return { title: "Checking", detail: "Looking for a new version.", button: "Check for updates" };
    case "restarting":
      return { title: "Restarting", detail: "Opening the new version.", button: "Update now" };
    case "idle":
      return { title: "Updates", detail: "Get the newest version now.", button: "Check for updates" };
  }
}
