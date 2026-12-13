import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { discoverSshConfigHosts, parseSshConfigHosts } from "./sshConfigDiscovery.js";

describe("sshConfigDiscovery", () => {
  it("parses named Host blocks and skips wildcards, negations, and Match blocks", () => {
    const config = `
# Personal hosts
Host *
  ServerAliveInterval 60

Host devbox staging-1 *.internal !blocked
  HostName 10.0.0.12
  User ubuntu
  Port 2222

Match host foo
  User ignored

Host prod-api
  HostName prod.example.com
  User deploy
`;
    expect(parseSshConfigHosts(config)).toEqual([
      { alias: "devbox", hostName: "10.0.0.12", user: "ubuntu", port: 2222 },
      { alias: "staging-1", hostName: "10.0.0.12", user: "ubuntu", port: 2222 },
      { alias: "prod-api", hostName: "prod.example.com", user: "deploy" },
    ]);
  });

  it("reads ~/.ssh/config safely and returns empty when missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-ssh-discover-"));
    try {
      expect(await discoverSshConfigHosts(dir)).toEqual([]);
      await writeFile(join(dir, "config"), "Host my-vps\n  HostName 192.168.1.9\n  User dev\n", "utf8");
      expect(await discoverSshConfigHosts(dir)).toEqual([{ alias: "my-vps", hostName: "192.168.1.9", user: "dev" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
