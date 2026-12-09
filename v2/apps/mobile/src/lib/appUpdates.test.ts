import { describe, expect, it, vi } from "vitest";

import { AppUpdater } from "./appUpdates.js";

function source(found: boolean | Error = true) {
  return {
    download: vi.fn(async () => {
      if (found instanceof Error) throw found;
      return found;
    }),
    apply: vi.fn(async () => {}),
  };
}

describe("AppUpdater", () => {
  it("applies an update only after the app leaves the screen", async () => {
    const updates = source();
    const updater = new AppUpdater(updates);
    await updater.onVisible();
    expect(updates.apply).not.toHaveBeenCalled();
    await updater.onHidden();
    expect(updates.apply).toHaveBeenCalledOnce();
  });

  it("leaves the app alone when there is no update or the check fails", async () => {
    for (const found of [false, new Error("offline")]) {
      const updates = source(found);
      const updater = new AppUpdater(updates);
      await updater.onVisible();
      await updater.onHidden();
      expect(updates.apply).not.toHaveBeenCalled();
    }
  });

  it("checks once at a time", async () => {
    const updates = source(false);
    const updater = new AppUpdater(updates);
    await Promise.all([updater.onVisible(), updater.onVisible()]);
    expect(updates.download).toHaveBeenCalledOnce();
  });
});
