import { describe, expect, it } from "vitest";

import { latestWrite } from "./latestWrite.js";

function slowStore() {
  const started: number[] = [];
  const finish: { ok: () => void; fail: () => void }[] = [];
  const save = latestWrite((value: number) => {
    started.push(value);
    return new Promise<void>((resolve, reject) => {
      finish.push({ ok: resolve, fail: () => reject(new Error("locked")) });
    });
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve));
  return { started, finish, save, settle };
}

describe("latestWrite", () => {
  it("writes the first value at once, then skips to the newest", async () => {
    const { started, finish, save, settle } = slowStore();
    for (const value of [1, 2, 3, 4]) save(value);
    expect(started).toEqual([1]);
    finish[0]?.ok();
    await settle();
    expect(started).toEqual([1, 4]);
  });

  it("writes again after it went quiet", async () => {
    const { started, finish, save, settle } = slowStore();
    save(1);
    finish[0]?.ok();
    await settle();
    save(2);
    expect(started).toEqual([1, 2]);
  });

  it("still saves the newest value after a failed write", async () => {
    const { started, finish, save, settle } = slowStore();
    save(1);
    save(2);
    finish[0]?.fail();
    await settle();
    expect(started).toEqual([1, 2]);
  });
});
