import { RuntimeClient, type RuntimeClientOptions } from "@zli-v2/client-runtime";
import type { RemoteMachineConfig } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import { RemoteMachine } from "./RemoteMachine.js";
import { fakeSpawner, remoteVerb, type SpawnCall } from "./testing/fakeSsh.js";

const ENVIRONMENT = "00000000-0000-4000-8000-0000000000e1";
const RUNNING = `${JSON.stringify({ zliRemote: 1, state: "running", environmentId: ENVIRONMENT })}\n`;
const config = {
  machineId: "ssh:devbox",
  host: "devbox",
  label: "devbox",
  launcher: "~/.zli/bin/zli-remote",
} as RemoteMachineConfig;

function machine(
  onConnect: (call: SpawnCall) => void,
  extra: { prepareSsh?: () => Promise<void>; client?: Partial<RuntimeClientOptions> } = {},
) {
  const { spawner, calls } = fakeSpawner((call) => {
    if (remoteVerb(call) === "connect") onConnect(call);
    else {
      call.child.output.write(RUNNING);
      call.child.exit(0);
    }
  });
  const remote = new RemoteMachine(config, {
    spawner,
    env: {},
    knownHosts: "",
    hostDir: "",
    reconnectDelaysMs: [1],
    connectClient: (options) => RuntimeClient.connect({ ...options, ...extra.client }),
    ...(extra.prepareSsh ? { prepareSsh: extra.prepareSsh } : {}),
  });
  const connects = () => calls.filter((call) => remoteVerb(call) === "connect").length;
  return { remote, connects };
}

/** A runtime that answers the hello. */
function answer(call: SpawnCall): void {
  call.child.output.write(RUNNING);
  call.child.input.once("data", () => {
    call.child.output.write(
      `${JSON.stringify({ type: "hello", protocolVersion: 1, environment: { environmentId: ENVIRONMENT, label: "host", protocolVersion: 1, capabilities: {} } })}\n`,
    );
  });
}

describe("RemoteMachine", () => {
  it("is not connected until ZLI there has answered", async () => {
    const { remote } = machine((call) => call.child.output.write(RUNNING), { client: { handshakeTimeoutMs: 20 } });
    const seen: string[] = [];
    remote.onChange(() => seen.push(remote.summary().link));
    await expect(remote.connect()).rejects.toThrow(/handshake/u);
    expect(seen).not.toContain("connected");
    expect(remote.summary()).toMatchObject({ link: "failed", problem: { code: "incompatible" } });
  });

  it("keeps trying to reconnect while the network is away", async () => {
    let online = true;
    let current: SpawnCall | undefined;
    const { remote, connects } = machine((call) => {
      current = call;
      if (online) return answer(call);
      call.child.errors.write("ssh: connect to host devbox port 22: Network is unreachable");
      call.child.exit(255);
    });
    await remote.connect();
    expect(remote.summary().link).toBe("connected");
    online = false;
    current?.child.exit(255);
    await vi.waitFor(() => expect(connects()).toBeGreaterThan(8));
    online = true;
    await vi.waitFor(() => expect(remote.summary().link).toBe("connected"));
    remote.dispose();
  });

  it("stops trying when the host keeps refusing the sign-in", async () => {
    let current: SpawnCall | undefined;
    let refuse = false;
    const { remote, connects } = machine((call) => {
      current = call;
      if (!refuse) return answer(call);
      call.child.errors.write("Permission denied (publickey).");
      call.child.exit(255);
    });
    await remote.connect();
    refuse = true;
    current?.child.exit(255);
    await vi.waitFor(() => expect(connects()).toBe(4));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(connects()).toBe(4);
    expect(remote.summary()).toMatchObject({ link: "disconnected", problem: { code: "auth-failed" } });
  });

  it("renews access before it stops ZLI, and keeps the link when it cannot", async () => {
    const prepareSsh = vi.fn(async () => undefined);
    const { remote } = machine(answer, { prepareSsh });
    await remote.connect();
    prepareSsh.mockRejectedValueOnce(new Error("Could not reach the service."));
    await expect(remote.stop()).rejects.toThrow("Could not reach");
    expect(remote.summary().link).toBe("connected");
    remote.dispose();
  });

  it("shows why the service could not renew access", async () => {
    let current: SpawnCall | undefined;
    let gone = false;
    const { remote } = machine(
      (call) => {
        current = call;
        answer(call);
      },
      {
        prepareSsh: async () => {
          if (gone) throw new Error("InstaBox no longer has this sandbox. Remove it from ZLI.");
        },
      },
    );
    await remote.connect();
    gone = true;
    current?.child.exit(255);
    await vi.waitFor(() => expect(remote.summary().problem?.message).toMatch(/no longer has this sandbox/u));
    remote.dispose();
  });
});
