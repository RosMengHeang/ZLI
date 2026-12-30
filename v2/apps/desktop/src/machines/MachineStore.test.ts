import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { MachineStore } from "./MachineStore.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function storePath() {
  const dir = await mkdtemp(join(tmpdir(), "zli-store-"));
  dirs.push(dir);
  return join(dir, "machines.json");
}

describe("MachineStore", () => {
  it("keeps every machine when several are saved at once", async () => {
    const path = await storePath();
    const store = new MachineStore(path);
    await Promise.all(["one", "two", "three", "four"].map((host) => store.add({ host })));
    expect(new MachineStore(path).list().map((machine) => machine.host)).toEqual(["one", "two", "three", "four"]);
  });

  it("keeps the others, and the entry itself, when one cannot be read by this version", async () => {
    const path = await storePath();
    await new MachineStore(path).add({ host: "devbox" });
    const file = JSON.parse(await readFile(path, "utf8")) as { machines: unknown[] };
    const later = { machineId: "ssh:new", host: "new", label: "new", launcher: "x", cloud: { provider: "later" } };
    await writeFile(path, JSON.stringify({ version: 1, machines: [later, ...file.machines] }));
    const store = new MachineStore(path);
    expect(store.list().map((machine) => machine.host)).toEqual(["devbox"]);
    await store.add({ host: "second" });
    expect(await readFile(path, "utf8")).toContain('"later"');
  });
});
