import { describe, expect, it, vi } from "vitest";

import { AppUpdater, updateView } from "./appUpdates.js";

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

  it("updates at once when asked, joining a check that already runs", async () => {
    const updates = source();
    const updater = new AppUpdater(updates);
    const seen: string[] = [];
    updater.subscribe(() => seen.push(updater.getState()));
    await Promise.all([updater.onVisible(), updater.updateNow()]);
    expect(updates.download).toHaveBeenCalledOnce();
    expect(updates.apply).toHaveBeenCalledOnce();
    expect(seen).toEqual(["checking", "ready", "restarting"]);
  });

  it("starts an update that was already downloaded without asking again", async () => {
    const updates = source();
    const updater = new AppUpdater(updates);
    await updater.onVisible();
    await updater.updateNow();
    expect(updates.download).toHaveBeenCalledOnce();
    expect(updates.apply).toHaveBeenCalledOnce();
  });

  it("says when it is up to date, and when a check the person asked for failed", async () => {
    const current = new AppUpdater(source(false));
    await current.updateNow();
    expect(current.getState()).toBe("current");
    const offline = new AppUpdater(source(new Error("offline")));
    await offline.onVisible();
    expect(offline.getState()).toBe("idle");
    await offline.updateNow();
    expect(offline.getState()).toBe("failed");
  });

  it("keeps a downloaded update when the restart fails", async () => {
    const updates = source();
    updates.apply.mockRejectedValueOnce(new Error("busy"));
    const updater = new AppUpdater(updates);
    await updater.updateNow();
    expect(updater.getState()).toBe("ready");
    await updater.onHidden();
    expect(updates.apply).toHaveBeenCalledTimes(2);
  });
});

describe("updateView", () => {
  it("offers no button in a build that cannot update itself", () => {
    expect(updateView("idle", false).button).toBeUndefined();
    expect(updateView("current", true)).toMatchObject({ title: "Up to date", button: "Check again" });
    expect(updateView("ready", true).button).toBe("Update now");
  });
});
