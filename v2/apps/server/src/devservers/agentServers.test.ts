import type { RuntimeProjection, ThreadActivityProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { type AgentServerHost, AgentServers, findAgentServers } from "./agentServers.js";
import type { ProcessInfo } from "./backgroundCommands.js";

const threadId = "00000000-0000-4000-8000-000000000b01" as ThreadActivityProjection["threadId"];
const otherThread = "00000000-0000-4000-8000-000000000b02" as ThreadActivityProjection["threadId"];

function step(id: string, patch: Partial<ThreadActivityProjection>): ThreadActivityProjection {
  return { activityId: id, threadId, kind: "command", title: "Run it", status: "completed", ...patch };
}

const projection = (activities: ThreadActivityProjection[]): Pick<RuntimeProjection, "activities"> => ({
  activities,
});

describe("findAgentServers", () => {
  it("reports an address a shell step announced while its port answers", async () => {
    const probed: string[] = [];
    const servers = await findAgentServers(
      projection([
        step("a1", {
          title: "Start the dev server",
          command: "npm run dev",
          detail: "VITE v6 ready in 300 ms\n  ➜  Local:   http://localhost:5173/\n",
        }),
      ]),
      [threadId],
      async (url) => {
        probed.push(url);
        return true;
      },
    );
    expect(probed).toEqual(["http://localhost:5173/"]);
    expect(servers).toEqual([
      {
        threadId,
        activityId: "a1",
        url: "http://localhost:5173/",
        port: 5173,
        command: "npm run dev",
        title: "Start the dev server",
      },
    ]);
  });

  it("leaves out closed ports, calls to a server, other chats, and steps that are not commands", async () => {
    const servers = await findAgentServers(
      projection([
        step("closed", { detail: "Server running at http://localhost:3000" }),
        step("curl", { detail: "GET http://localhost:4000/api 200" }),
        step("other", { threadId: otherThread, detail: "Listening on http://localhost:5000" }),
        step("read", { kind: "file-read", detail: "Server running at http://localhost:6000" }),
      ]),
      [threadId],
      async (url) => !url.includes(":3000"),
    );
    expect(servers).toEqual([]);
  });

  it("still finds an older server that runs when the newer ports have all closed", async () => {
    // Nine servers announced, oldest first; only the oldest still answers.
    const steps = Array.from({ length: 9 }, (_, index) =>
      step(`s${index}`, {
        detail: `Local: http://localhost:${4000 + index}/
`,
      }),
    );
    const servers = await findAgentServers(projection(steps), [threadId], async (url) => url.includes(":4000/"));
    expect(servers.map((server) => server.port)).toEqual([4000]);
  });

  it("lets the newest step name a port", async () => {
    const servers = await findAgentServers(
      projection([
        step("old", { title: "Old", detail: "Listening on http://localhost:8080" }),
        step("new", { title: "BashOutput", detail: "Server ready on http://127.0.0.1:8080" }),
      ]),
      [threadId],
      async () => true,
    );
    expect(servers.map((server) => [server.activityId, server.url])).toEqual([["new", "http://127.0.0.1:8080/"]]);
  });
});

describe("AgentServers", () => {
  const at = (seconds: number) => Date.parse("2026-12-26T10:00:00.000Z") + seconds * 1_000;
  const iso = (seconds: number) => new Date(at(seconds)).toISOString();
  const info = (pid: number, ppid: number, started: number): ProcessInfo => ({
    pid,
    ppid,
    started: at(started),
    commandLine: "",
  });
  /** ZLI (1) runs an agent (10), whose command ran from second 100 to 160. */
  const zli = [info(1, 0, 0), info(10, 1, 50)];
  const steps = projection([
    step("dev", {
      command: "npm run dev",
      detail: "Local: http://localhost:5173/",
      startedAt: iso(100),
      completedAt: iso(160),
    }),
  ]);
  const machine = (processes: ProcessInfo[], pid: number, host: Partial<AgentServerHost> = {}) => {
    const killed: number[] = [];
    const servers = new AgentServers({
      root: 1,
      stopWaitMs: 0,
      probe: async () => !killed.includes(pid),
      listening: async () => [{ pid, port: 5173 }],
      processes: async () => processes,
      kill: (_processes, target) => void killed.push(target),
      ...host,
    });
    return { servers, killed };
  };

  it("leaves out a program that ran before the chat, and refuses to stop it", async () => {
    // As with a vendor's Windows service, whose port the System process holds since the computer started.
    const { servers, killed } = machine([...zli, info(4, 0, -9_000)], 4);
    await expect(servers.find(steps, [threadId])).resolves.toEqual([]);
    await expect(servers.stop(steps, [threadId], 5173)).resolves.toBe(false);
    expect(killed).toEqual([]);
  });

  it("leaves out a program that started between the chat's commands", async () => {
    const { servers } = machine([...zli, info(30, 9, 400)], 30);
    await expect(servers.find(steps, [threadId])).resolves.toEqual([]);
  });

  it.each([
    ["under the agent", [...zli, info(20, 10, 101), info(21, 20, 102)], 21],
    ["whose shell has ended", [...zli, info(21, 20, 102)], 21],
    ["that its watcher started again later", [...zli, info(20, 10, 101), info(22, 20, 900)], 22],
  ])("lists and stops a server %s", async (_name, processes, pid) => {
    const { servers, killed } = machine(processes, pid);
    await expect(servers.find(steps, [threadId])).resolves.toMatchObject([{ port: 5173, stoppable: true }]);
    await expect(servers.stop(steps, [threadId], 5173)).resolves.toBe(true);
    expect(killed).toEqual([pid]);
  });

  it("does not take a younger process for the parent whose id it reused", async () => {
    const { servers } = machine([...zli, info(7, 1, 120), info(30, 7, -500)], 30);
    await expect(servers.find(steps, [threadId])).resolves.toEqual([]);
  });

  it("says so when the server keeps its port", async () => {
    const { servers } = machine([...zli, info(21, 10, 102)], 21, { probe: async () => true });
    await expect(servers.stop(steps, [threadId], 5173)).resolves.toBe(false);
  });

  it("lists processes once for a server that stays up", async () => {
    let lists = 0;
    const { servers } = machine([], 21, {
      processes: async () => {
        lists += 1;
        return [...zli, info(21, 10, 102)];
      },
    });
    await servers.find(steps, [threadId]);
    await servers.find(steps, [threadId]);
    expect(lists).toBe(1);
  });

  describe("while its servers live", () => {
    const own = [...zli, info(21, 10, 102), info(22, 10, 103), info(4, 0, -9_000)];
    const two = projection([
      ...(steps.activities ?? []),
      step("api", { detail: "Listening on http://localhost:3000", startedAt: iso(100), completedAt: iso(160) }),
    ]);
    const setup = (relistMs = 60_000) => {
      const state = { ports: [{ pid: 21, port: 5173 }], dead: 0, reads: 0 };
      const servers = new AgentServers({
        root: 1,
        relistMs,
        alive: (pid) => pid !== state.dead,
        probe: async (url) => state.ports.some(({ port }) => url.includes(`:${port}/`)),
        listening: async () => {
          state.reads += 1;
          return state.ports;
        },
        processes: async () => own,
      });
      const ports = async () => (await servers.find(two, [threadId])).map((server) => server.port);
      return { state, ports };
    };

    it("reads the ports once, and again for a server that starts to listen later", async () => {
      const { state, ports } = setup();
      expect(await ports()).toEqual([5173]);
      expect(await ports()).toEqual([5173]);
      expect(state.reads).toBe(1);
      state.ports = [...state.ports, { pid: 22, port: 3000 }];
      expect(await ports()).toEqual([3000, 5173]);
      expect(state.reads).toBe(2);
    });

    it("reads the ports again when the server's process ended and another program took its port", async () => {
      const { state, ports } = setup();
      await ports();
      state.dead = 21;
      state.ports = [{ pid: 4, port: 5173 }];
      expect(await ports()).toEqual([]);
    });

    it("keeps reading a port held by a stranger, as the chat's server can join it", async () => {
      const { state, ports } = setup();
      state.ports = [{ pid: 4, port: 5173 }];
      expect(await ports()).toEqual([]);
      state.ports = [...state.ports, { pid: 21, port: 5173 }];
      expect(await ports()).toEqual([5173]);
    });

    it("reads the ports on every call where that is cheap", async () => {
      const { state, ports } = setup(0);
      await ports();
      await ports();
      expect(state.reads).toBe(2);
    });
  });
});
