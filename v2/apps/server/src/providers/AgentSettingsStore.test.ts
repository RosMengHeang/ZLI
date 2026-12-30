import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentSettingsStore } from "./AgentSettingsStore.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("AgentSettingsStore", () => {
  it("keeps the file and the settings in step when saves overlap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-agent-settings-"));
    dirs.push(dir);
    const path = join(dir, "agent-settings.json");
    const store = new AgentSettingsStore(path);
    const saves = await Promise.all([
      store.save({ suggestPrompts: true }),
      store.save({ historyRetentionDays: 30 }),
      store.save({ suggestPrompts: false }),
    ]);
    expect(saves).toEqual([{ suggestPrompts: true }, { historyRetentionDays: 30 }, { suggestPrompts: false }]);
    expect(store.read()).toEqual({ suggestPrompts: false });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ suggestPrompts: false });
    // No temporary file is left behind.
    expect(await readdir(dir)).toEqual(["agent-settings.json"]);
  });
});
