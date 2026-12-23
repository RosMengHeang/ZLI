import { describe, expect, it, vi } from "vitest";

import { createAppLock } from "./appLock.js";

function setup(value: string | null = "on") {
  const device = {
    read: vi.fn(async () => value),
    write: vi.fn(async (_value: string) => {}),
    authenticate: vi.fn(async () => true),
  };
  return { lock: createAppLock(device, vi.fn()), device };
}

describe("app lock", () => {
  it("waits for secure storage and defaults off only for a missing or disabled setting", async () => {
    for (const value of [null, "off"]) {
      const { lock } = setup(value);
      const loading = lock.load();
      expect(lock.snapshot().status).toBe("checking");
      await loading;
      expect(lock.snapshot().status).toBe("off");
    }
  });

  it("keeps the workspace hidden on storage failure or invalid data and retries the read", async () => {
    const { lock, device } = setup();
    device.read.mockRejectedValueOnce(new Error()).mockResolvedValueOnce("");
    for (let i = 0; i < 2; i++) {
      await lock.load();
      expect(lock.snapshot().status).toBe("unreadable");
      await lock.confirm();
      expect(device.authenticate).not.toHaveBeenCalled();
    }
    await lock.load();
    expect(lock.snapshot().status).toBe("locked");
  });

  it("requires successful authentication for both changes and every unlock", async () => {
    const { lock, device } = setup(null);
    await lock.load();
    for (const status of ["off", "locked", "open"]) {
      device.authenticate.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error());
      for (let i = 0; i < 2; i++) {
        await lock.confirm();
        expect(lock.snapshot()).toMatchObject({ status, busy: false, error: expect.any(String) });
        expect(device.write).not.toHaveBeenCalled();
      }
      await lock.confirm();
      if (status === "off") {
        expect(device.write).toHaveBeenCalledWith("on");
        expect(lock.snapshot().status).toBe("open");
        device.write.mockClear();
        lock.background();
      } else if (status === "locked") {
        expect(lock.snapshot().status).toBe("open");
        expect(device.write).not.toHaveBeenCalled();
      } else {
        expect(device.write).toHaveBeenCalledWith("off");
        expect(lock.snapshot().status).toBe("off");
      }
    }
  });

  it("ignores duplicate attempts and stale success after leaving the app", async () => {
    const { lock, device } = setup();
    await lock.load();
    const first = lock.confirm();
    const second = lock.confirm();
    lock.background();
    await Promise.all([first, second]);
    expect(device.authenticate).toHaveBeenCalledTimes(1);
    expect(lock.snapshot().status).toBe("locked");
    await lock.confirm();
    const disable = lock.confirm();
    lock.background();
    await disable;
    expect(device.write).not.toHaveBeenCalled();
    expect(lock.snapshot().status).toBe("locked");
  });

  it("locks if backgrounded while saving and blocks access when a write fails", async () => {
    const { lock, device } = setup(null);
    await lock.load();
    device.write.mockImplementationOnce(async () => lock.background());
    await lock.confirm();
    expect(lock.snapshot().status).toBe("locked");
    await lock.confirm();
    device.write.mockRejectedValueOnce(new Error());
    await lock.confirm();
    expect(lock.snapshot().status).toBe("unreadable");
  });
});
