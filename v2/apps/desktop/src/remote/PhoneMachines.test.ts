import type { ProjectionChange } from "@zli-v2/client-runtime";
import type { MachineLinkState, RemoteMachineConfig, RpcResponse, RuntimeProjection } from "@zli-v2/contracts";
import { type PhoneMachine, ServerUpdate } from "@zli-v2/remote-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type PhoneMachineSource, PhoneMachines } from "./PhoneMachines.js";
import { phoneMachineId, phoneMachineNames } from "./phoneMachineList.js";

const at = "2026-12-24T01:00:00.000Z";
const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const commandId = "10000000-0000-4000-8000-000000000001";

function projection(patch: object = {}): RuntimeProjection {
  return {
    projects: [{ projectId: "app", name: "App", path: "/srv/app" }],
    worktrees: [{ worktreeId: "tree", projectId: "app", branch: "fix", path: "/srv/app-fix" }],
    threads: [
      { threadId: id(1), worktreeId: "tree", provider: "codex", status: "working", name: "Fix login", updatedAt: at },
      { threadId: id(2), worktreeId: "tree", provider: "claude", status: "idle", name: "Docs" },
      { threadId: id(3), worktreeId: "tree", provider: "claude", status: "waiting", name: "Deploy" },
    ],
    messages: [
      { messageId: "a", threadId: id(1), role: "assistant", text: "I am writing the", createdAt: at },
      { messageId: "b", threadId: id(2), role: "assistant", text: "Done.\n\nThe docs   build again.", createdAt: at },
    ],
    activities: [{ activityId: "s", threadId: id(1), kind: "command", title: "npm test", status: "running" }],
    lastSequence: 4,
    ...patch,
  } as unknown as RuntimeProjection;
}

const DEVBOX = { machineId: "ssh:devbox", host: "devbox", label: "devbox", launcher: "zli" } as RemoteMachineConfig;
const DIRECT = {
  machineId: "ssh:build.example.com",
  host: "build.example.com",
  label: "sam@build.example.com",
  launcher: "zli",
  direct: { user: "sam", hostName: "build.example.com", port: 22 },
} as RemoteMachineConfig;
const CLOUD = {
  machineId: "ssh:box-9f31",
  host: "box-9f31",
  label: "Sandbox",
  launcher: "zli",
  cloud: { provider: "e2b", remoteId: "sbx-secret-77", state: "running" },
} as RemoteMachineConfig;
const PEER = {
  machineId: "peer:abc",
  host: "peer-abc",
  label: "Studio PC",
  launcher: "zli",
  peer: {
    peerId: "abc",
    hostName: "Studio PC",
    hostPlatform: "windows",
    serverPublicKey: "server-key",
    fingerprint: "finger-print",
    hosts: ["10.9.8.7"],
    relayUrl: "wss://relay.example.com",
    relayRoom: "relay-room",
    grant: { mode: "full" },
  },
} as RemoteMachineConfig;

function fakeMachine(config: RemoteMachineConfig, initial: RuntimeProjection | undefined = projection()) {
  const listeners = new Set<(projection: RuntimeProjection, change: ProjectionChange) => void>();
  let link: MachineLinkState = "connected";
  let current = initial;
  return {
    config,
    summary: () => ({
      link,
      address: "sam@build.example.com",
      problem: { code: "other", message: "10.0.0.5 refused" },
    }),
    projection: () => current,
    subscribe: (listener: (projection: RuntimeProjection, change: ProjectionChange) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setLink: (next: MachineLinkState) => {
      link = next;
    },
    change: (next: RuntimeProjection, change: ProjectionChange = { kind: "replace" }) => {
      current = next;
      for (const listener of listeners) listener(next, change);
    },
    listeners,
  };
}

function fixture(configs: readonly RemoteMachineConfig[] = [DEVBOX]) {
  let machines = configs.map((config) => fakeMachine(config));
  const views = new Set<() => void>();
  const projections = new Set<() => void>();
  const frameDispatch = vi.fn(
    async (_machineId: string, request: unknown): Promise<RpcResponse> =>
      ({ commandId: (request as { commandId: string }).commandId, accepted: true }) as RpcResponse,
  );
  const source: PhoneMachineSource = {
    remotes: () => machines,
    onView: (listener) => {
      views.add(listener);
      return () => views.delete(listener);
    },
    onMachineProjection: (listener) => {
      projections.add(listener);
      return () => projections.delete(listener);
    },
    frameDispatch,
  };
  const setting = { on: true };
  const phones = new PhoneMachines(source, () => setting.on);
  return {
    phones,
    setting,
    frameDispatch,
    machine: (index = 0) => machines[index] as ReturnType<typeof fakeMachine>,
    remove: () => {
      machines = [];
    },
    view: () => {
      for (const listener of views) listener();
    },
    projected: () => {
      for (const listener of projections) listener();
    },
  };
}

beforeEach(() => vi.useFakeTimers({ now: Date.parse(at) }));
afterEach(() => vi.useRealTimers());

describe("the projections alerts are made from", () => {
  it("come under the phone's id and name, on every change, and stop with the setting or the machine", () => {
    const { phones, setting, machine, projected, view, remove } = fixture([DIRECT]);
    const seen = vi.fn();
    phones.watch(seen);
    const entry = { id: phoneMachineId(DIRECT.machineId), name: "Remote computer" };
    expect(seen).toHaveBeenLastCalledWith([{ ...entry, projection: machine().projection() }]);
    const next = projection({ threads: [] });
    machine().change(next);
    projected();
    expect(seen).toHaveBeenLastCalledWith([{ ...entry, projection: next }]);
    setting.on = false;
    phones.settingChanged();
    expect(seen).toHaveBeenLastCalledWith([]);
    setting.on = true;
    phones.settingChanged();
    expect(seen.mock.lastCall?.[0]).toHaveLength(1);
    remove();
    view();
    expect(seen).toHaveBeenLastCalledWith([]);
  });
});

describe("the list a phone gets", () => {
  it("says what each chat is, does and needs, in a shape the phone accepts", () => {
    const { phones } = fixture();
    const [machine] = phones.list();
    expect(machine).toMatchObject({ name: "devbox", kind: "computer", state: "connected" });
    expect(ServerUpdate.safeParse({ type: "gateway.machines", machines: phones.list() }).success).toBe(true);
    const chat = (title: string) => machine?.chats.find((entry) => entry.title === title);
    expect(chat("Fix login")).toEqual({
      threadId: id(1),
      title: "Fix login",
      provider: "codex",
      project: "App",
      branch: "fix",
      status: "working",
      needsYou: false,
      text: "npm test",
      lastAt: at,
    });
    expect(chat("Docs")).toMatchObject({ text: "Done. The docs build again.", needsYou: false });
    expect(chat("Deploy")).toMatchObject({ text: "Waiting for you", needsYou: true });
  });

  it("carries no address, sign-in, cloud id or path of any machine", () => {
    const { phones } = fixture([DEVBOX, DIRECT, CLOUD, PEER]);
    const sent = JSON.stringify(phones.list());
    for (const secret of [
      "example.com",
      "sam@",
      "ssh:",
      "peer:",
      "box-9f31",
      "sbx-secret-77",
      "e2b",
      "10.9.8.7",
      "10.0.0.5",
      "server-key",
      "finger-print",
      "relay",
      "/srv",
    ]) {
      expect(sent).not.toContain(secret);
    }
    expect(phones.list().map((machine) => machine.name)).toEqual(["devbox", "Remote computer", "Sandbox", "Studio PC"]);
    expect(phones.list().map((machine) => machine.kind)).toEqual(["computer", "computer", "sandbox", "computer"]);
  });

  it("keeps a name the person gave a machine added by address, and tells unnamed ones apart", () => {
    const named = { ...DIRECT, machineId: "ssh:named", label: "Build server" } as RemoteMachineConfig;
    const other = { ...DIRECT, machineId: "ssh:other", label: "me@10.0.0.5" } as RemoteMachineConfig;
    expect([...phoneMachineNames([DIRECT, named, other]).values()]).toEqual([
      "Remote computer",
      "Build server",
      "Remote computer 2",
    ]);
  });

  it("caps how many machines and chats it holds and how long their text is", () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      ...DEVBOX,
      machineId: `ssh:m${index}`,
      label: `Machine ${index}`,
    })) as RemoteMachineConfig[];
    const { phones, machine } = fixture(many);
    machine().change(
      projection({
        threads: Array.from({ length: 80 }, (_, index) => ({
          threadId: id(index + 1),
          worktreeId: "tree",
          provider: "codex",
          status: "failed",
          name: "n".repeat(500),
          errorMessage: "e".repeat(5_000),
        })),
      }),
    );
    const list = phones.list();
    expect(list).toHaveLength(12);
    expect(list[0]?.chats).toHaveLength(50);
    expect(ServerUpdate.safeParse({ type: "gateway.machines", machines: list }).success).toBe(true);
  });
});

describe("following the list", () => {
  it("sends it now, then at most once a second, and only when it changed", () => {
    const { phones, machine, projected } = fixture();
    const sent: PhoneMachine[][] = [];
    const stop = phones.follow((list) => sent.push(list));
    expect(sent).toHaveLength(1);
    // Words of a reply being written do not change the list.
    for (let index = 0; index < 50; index += 1) projected();
    vi.advanceTimersByTime(1_000);
    expect(sent).toHaveLength(1);
    for (let index = 0; index < 20; index += 1) {
      machine().change(
        projection({
          threads: [{ threadId: id(1), worktreeId: "tree", provider: "codex", status: "idle", name: `Take ${index}` }],
        }),
      );
      projected();
      vi.advanceTimersByTime(100);
    }
    vi.advanceTimersByTime(1_000);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.length).toBeLessThanOrEqual(4);
    expect(sent.at(-1)?.[0]?.chats[0]?.title).toBe("Take 19");
    stop();
    projected();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("empties the lists when the setting is turned off", () => {
    const { phones, setting } = fixture();
    const sent: PhoneMachine[][] = [];
    phones.follow((list) => sent.push(list));
    setting.on = false;
    phones.settingChanged();
    expect(sent.at(-1)).toEqual([]);
    expect(phones.list()).toEqual([]);
  });

  it("shows a machine whose link dropped as offline, with the chats it had", () => {
    const { phones, machine, view } = fixture();
    const sent: PhoneMachine[][] = [];
    phones.follow((list) => sent.push(list));
    machine().setLink("disconnected");
    view();
    vi.advanceTimersByTime(1_000);
    expect(sent.at(-1)?.[0]).toMatchObject({ state: "offline" });
    expect(sent.at(-1)?.[0]?.chats).toHaveLength(3);
  });
});

describe("opening a machine", () => {
  const open = (setup: ReturnType<typeof fixture>, machineId = phoneMachineId(DEVBOX.machineId)) => {
    const received: { type: string; [key: string]: unknown }[] = [];
    const lost = vi.fn();
    const opened = setup.phones.open(machineId, {
      receive: (message) => received.push(message as { type: string }),
      lost,
    });
    return { received, lost, opened };
  };
  const upstreamOf = ({ opened }: ReturnType<typeof open>) => {
    if ("error" in opened) throw new Error(opened.error);
    return opened.upstream;
  };

  it("says why when it is off, unknown or not connected", () => {
    const setup = fixture();
    expect(open(setup, "ssh:devbox").opened).toEqual({ error: "That computer is no longer in ZLI on the desktop." });
    setup.machine().setLink("connecting");
    expect(open(setup).opened).toEqual({
      error: "The desktop is not connected to devbox. Connect to it in ZLI on the desktop.",
    });
    setup.setting.on = false;
    expect(open(setup).opened).toEqual({ error: "Chats from other computers are turned off on the desktop." });
  });

  it("answers subscribe with the projection and passes on what happens after it", () => {
    const setup = fixture();
    const session = open(setup);
    const upstream = upstreamOf(session);
    setup.machine().change(projection({ lastSequence: 5 }));
    expect(session.received).toEqual([]);
    upstream.send(JSON.stringify({ type: "subscribe", afterSequence: 0 }));
    expect(session.received.map((message) => message.type)).toEqual(["projection"]);
    const envelope = { sequence: 6 } as never;
    setup.machine().change(projection({ lastSequence: 6 }), { kind: "event", envelope });
    expect(session.received.at(-1)).toEqual({ type: "event", envelope });
    upstream.close();
    expect(setup.machine().listeners.size).toBe(0);
    expect(upstream.readyState).toBe(3);
  });

  it("runs commands on that machine, and hides the machine's own error", async () => {
    const setup = fixture();
    const session = open(setup);
    const request = { protocolVersion: 1, commandId, command: { type: "thread.stop", threadId: id(1) } };
    upstreamOf(session).send(JSON.stringify({ type: "command", request }));
    await vi.waitFor(() => expect(session.received).toHaveLength(1));
    expect(setup.frameDispatch).toHaveBeenCalledWith("ssh:devbox", request);
    setup.frameDispatch.mockRejectedValueOnce(new Error("Not connected to sam@10.0.0.5."));
    upstreamOf(session).send(JSON.stringify({ type: "command", request }));
    await vi.waitFor(() => expect(session.received).toHaveLength(2));
    expect(session.received[1]).toMatchObject({
      response: { accepted: false, error: { message: "devbox did not answer. Try again in a moment." } },
    });
  });

  it("ends once with a reason when the machine drops, goes away or the setting is turned off", () => {
    for (const [end, message] of [
      [
        (setup: ReturnType<typeof fixture>) => setup.machine().setLink("disconnected"),
        "The desktop lost its connection to devbox.",
      ],
      [(setup: ReturnType<typeof fixture>) => setup.remove(), "That computer is no longer in ZLI on the desktop."],
    ] as const) {
      const setup = fixture();
      const session = open(setup);
      upstreamOf(session);
      setup.view();
      expect(session.lost).not.toHaveBeenCalled();
      end(setup);
      setup.view();
      setup.view();
      expect(session.lost.mock.calls).toEqual([[message]]);
    }
    const setup = fixture();
    const session = open(setup);
    setup.setting.on = false;
    setup.phones.settingChanged();
    expect(session.lost).toHaveBeenCalledWith("Chats from other computers are turned off on the desktop.");
  });
});
