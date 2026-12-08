/** What the updater needs from expo-updates, so the timing can be tested without a phone. */
export type UpdateSource = {
  /** Asks Expo's server for a newer update on this build's channel, and downloads it if there is one. */
  download(): Promise<boolean>;
  /** Restarts the app's JavaScript on the downloaded update. */
  apply(): Promise<void>;
};

/**
 * Keeps the app on the newest update without restarting it in front of the person: it looks for one
 * each time the app comes to the screen, and switches to a downloaded one once the app has left it.
 */
export class AppUpdater {
  readonly #source: UpdateSource;
  #ready = false;
  #checking = false;

  constructor(source: UpdateSource) {
    this.#source = source;
  }

  async onVisible(): Promise<void> {
    if (this.#ready || this.#checking) return;
    this.#checking = true;
    try {
      this.#ready = await this.#source.download();
    } catch {
      // Offline, or Expo's server did not answer: the next time the app opens tries again.
    } finally {
      this.#checking = false;
    }
  }

  async onHidden(): Promise<void> {
    if (!this.#ready) return;
    this.#ready = false;
    try {
      await this.#source.apply();
    } catch {
      // The update stays downloaded, and the app opens on it next launch.
    }
  }
}
