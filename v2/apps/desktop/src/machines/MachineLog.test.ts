import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MachineView } from "@zli-v2/contracts";
import { expect, it } from "vitest";

import { MachineLog } from "./MachineLog.js";

it("keeps each change once, without secrets, and starts a new file when the old one is full", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zli-machine-log-"));
  try {
    const path = join(dir, "machines.log");
    const log = new MachineLog(path, 200);
    const view = {
      activeMachineId: "local",
      epoch: 0,
      machines: [
        {
          machineId: "ssh:box",
          kind: "ssh",
          label: "box",
          host: "box",
          link: "failed",
          runtime: "unknown",
          problem: { code: "other", message: "tokenabc@ssh.example refused sk_live_secret1234" },
        },
      ],
    } as unknown as MachineView;
    log.view(view);
    log.view(view);
    await log.write("create agent37", "x".repeat(300));
    const text = await readFile(path, "utf8");
    expect(text.match(/ssh:box/gu)).toHaveLength(1);
    expect(text).toContain("failed, zli unknown, other: ssh.example refused [redacted]");
    expect(text).not.toMatch(/tokenabc|secret1234/u);
    await log.write("next", "line");
    expect(await readFile(`${path}.old`, "utf8")).toContain("ssh:box");
    expect(await readFile(path, "utf8")).toMatch(/next: line\n$/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
