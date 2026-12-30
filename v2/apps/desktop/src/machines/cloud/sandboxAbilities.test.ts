import { CloudProviderId, SANDBOX_BASE_WEBSITES, sandboxAbilities } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import type { FetchLike } from "./CloudProvider.js";
import { cloudProviders } from "./providers.js";

function recorded() {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetch: FetchLike = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({
      method: init.method ?? "GET",
      path: url.pathname,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => "{}" };
  };
  return { clients: cloudProviders({ fetch }), calls };
}

const HOUR = 3_600;

describe("what the interface promises about a service", () => {
  it("matches what its client can do", () => {
    const { clients } = recorded();
    for (const id of CloudProviderId.options) {
      const abilities = sandboxAbilities(id);
      expect([id, clients[id].keepAwake !== undefined]).toEqual([id, abilities.awake === "managed"]);
      expect([id, clients[id].setWebsites !== undefined]).toEqual([id, abilities.websites]);
    }
  });

  it("fits every service's limit of 100 names, subdomains counted", () => {
    expect((SANDBOX_BASE_WEBSITES.length + 20) * 2).toBeLessThanOrEqual(100);
  });
});

describe("keeping a sandbox awake", () => {
  it.each([
    ["instabox", "PUT", { ttlSeconds: HOUR }],
    ["e2b", "POST", { timeout: HOUR }],
    ["daytona", "POST", undefined],
    ["boat", "PATCH", { ttlSeconds: HOUR, extendOnly: true }],
    ["freestyle", "PATCH", { idleTimeoutSeconds: HOUR }],
    ["superserve", "PATCH", { idle_timeout_seconds: HOUR }],
  ] as const)("asks %s for more time", async (id, method, body) => {
    const { clients, calls } = recorded();
    await clients[id].keepAwake?.("key", "box-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method, path: expect.stringContaining("box-1") });
    expect(calls[0]?.body).toEqual(body);
  });

  it.each(["instabox", "freestyle", "superserve"] as const)("lets %s sleep sooner again", async (id) => {
    const { clients, calls } = recorded();
    await clients[id].keepAwake?.("key", "box-1");
    await clients[id].letSleep?.("key", "box-1");
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toEqual(calls[0]);
  });
});

describe("limiting websites", () => {
  const names = ["a.com", "*.a.com"];
  it.each([
    [
      "instabox",
      { networkPolicy: { outbound: "restricted", allowDomains: names } },
      { networkPolicy: { outbound: "open" } },
    ],
    ["e2b", { allowOut: names, denyOut: ["0.0.0.0/0"] }, {}],
    ["daytona", { domainAllowList: names.join(",") }, { domainAllowList: "" }],
    ["boat", { mode: "allow", allow: names }, { mode: "open" }],
    [
      "superserve",
      { network: { allow_out: [...names, "1.1.1.1/32", "8.8.8.8/32"], deny_out: ["0.0.0.0/0"] } },
      { network: { allow_out: [], deny_out: [] } },
    ],
    ["createos", { egress: names }, { egress: [] }],
  ] as const)("sets and lifts the limit on %s", async (id, limited, open) => {
    const { clients, calls } = recorded();
    await clients[id].setWebsites?.("key", "box-1", ["a.com"]);
    await clients[id].setWebsites?.("key", "box-1", undefined);
    expect(calls.map((call) => call.body)).toEqual([limited, open]);
  });
});
