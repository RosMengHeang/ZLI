import type { RuntimeProjection } from "@zli-v2/contracts";
import type { powerSaveBlocker } from "electron";

/**
 * Keeps the computer from going to sleep while a buddy's job runs, or waits out a usage limit, unless the person turned
 * that off. The screen can still go dark. A job that waits for the person does not hold it: that can take all night.
 */
export class KeepAwake {
  private held: number | undefined;

  constructor(private readonly blocker: Pick<typeof powerSaveBlocker, "start" | "stop">) {}

  update(state: Pick<RuntimeProjection, "tasks" | "buddySettings"> | undefined): void {
    const on = state?.buddySettings?.jobs?.keepAwake !== false;
    if (!on || !state?.tasks?.some((task) => task.status === "preparing" || task.status === "working")) this.dispose();
    else this.held ??= this.blocker.start("prevent-app-suspension");
  }

  /** Lets the computer sleep again. */
  dispose(): void {
    if (this.held === undefined) return;
    this.blocker.stop(this.held);
    this.held = undefined;
  }
}
