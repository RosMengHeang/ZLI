import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CloudProviderId } from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { BlaxelProvider } from "./BlaxelProvider.js";
import type { FetchLike } from "./CloudProvider.js";
import { CloudTunnels, type TunnelTarget } from "./CloudTunnels.js";
import { CreateosProvider } from "./CreateosProvider.js";
import { E2bProvider } from "./E2bProvider.js";
import { cloudProviders } from "./providers.js";
import { SpritesProvider } from "./SpritesProvider.js";
import { SuperserveProvider } from "./SuperserveProvider.js";
import { RELAY_SOURCE, SANDBOX_SSHD_PORT, sandboxSshScript, startSandboxSsh } from "./sandboxSsh.js";
import { DigitalOceanProvider, LinodeProvider, VultrProvider } from "./serverProviders.js";
import { UpstashProvider } from "./UpstashProvider.js";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq7c4f0dQ2cYh3l3mWb7yJ3k9Q1t6s8u0v2w4x6y8z0 zli@test";

type Call = { method: string; url: string; body: unknown; headers: Record<string, string> };

/** A fake API: the first route whose "METHOD url" starts the request answers it. Records every call. */
function api(routes: Record<string, unknown | ((call: Call) => unknown)>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (input, init = {}) => {
    const raw = typeof init.body === "string" ? init.body : undefined;
    const call: Call = {
      method: init.method ?? "GET",
      url: String(input),
      body: raw ? JSON.parse(raw) : init.body,
      headers: init.headers ?? {},
    };
    calls.push(call);
    const key = Object.keys(routes)
      .filter((route) => `${call.method} ${call.url}`.startsWith(route))
      .sort((a, b) => b.length - a.length)[0];
    if (!key) throw new Error(`unexpected ${call.method} ${call.url}`);
    const route = routes[key];
    const answer = (typeof route === "function" ? route(call) : route) as
      | { status: number; json: unknown; next?: string }
      | Buffer
      | unknown;
    if (Buffer.isBuffer(answer)) {
      return { ok: true, status: 200, text: async () => "", arrayBuffer: async () => Uint8Array.from(answer).buffer };
    }
    const wrapped =
      answer && typeof answer === "object" && "json" in answer ? (answer as { status: number; json: unknown }) : null;
    const status = wrapped?.status ?? 200;
    const json = wrapped ? wrapped.json : answer;
    const next = answer && typeof answer === "object" && "next" in answer ? String(answer.next) : null;
    return {
      ok: status < 400,
      status,
      headers: { get: (name: string) => (name === "x-next-token" ? next : null) },
      text: async () => (typeof json === "string" ? json : JSON.stringify(json)),
    };
  };
  return {
    fetch,
    calls,
    sent: (route: string) => calls.filter((call) => `${call.method} ${call.url}`.startsWith(route)),
  };
}

describe("every service", () => {
  it("has a client, and reports a refused key without repeating it", async () => {
    const key = "plain-secret-value-123";
    const clients = cloudProviders({
      fetch: async () => ({
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ error: { code: "forbidden", message: `no access for ${key}` } }),
      }),
    });
    expect(Object.keys(clients).sort()).toEqual([...CloudProviderId.options].sort());
    for (const id of ["e2b", "sprites", "upstash", "blaxel", "createos", "superserve", "agent37", "vultr"] as const) {
      expect(clients[id].provider).toBe(id);
      const error = await clients[id].listSandboxes(key).catch((reason: Error) => reason);
      expect(String(error)).toContain("no access for");
      expect(String(error)).not.toContain(key);
    }
  });
});

describe("sandbox services", () => {
  it("Upstash: lists boxes and signs in through the gateway with the box ID", async () => {
    const at = "https://us-east-1.box.upstash.com/v2/box";
    const { fetch, sent } = api({
      [`GET ${at}`]: [
        { id: "b1", name: "one", status: "idle" },
        { id: "b2", status: "paused" },
      ],
      [`POST ${at}/settings/ssh-keys`]: { status: 409, json: { error: "exists" } },
    });
    const upstash = new UpstashProvider({ fetch });
    expect((await upstash.listSandboxes("k")).map(({ name, state }) => [name, state])).toEqual([
      ["one", "running"],
      ["b2", "paused"],
    ]);
    expect(await upstash.issueSshAccess("k", "b1", KEY)).toEqual({
      host: "us-east-1.box.upstash.com",
      port: 22,
      username: "b1",
    });
    const [added] = sent(`POST ${at}/settings/ssh-keys`);
    expect(added?.headers["X-Box-Api-Key"]).toBe("k");
    expect((added?.body as { name: string } | undefined)?.name).toMatch(/^[A-Za-z0-9 ._@-]{1,64}$/u);
  });

  it("CreateOS: reads every page, picks a size with room, and tunnels to port 22", async () => {
    const at = "https://api.sb.createos.sh/v1";
    const { fetch, sent } = api({
      [`GET ${at}/sandboxes?limit=500&offset=0`]: {
        status: "success",
        data: { data: [{ id: "s1", status: "paused", vcpu: 2, mem_mib: 4096 }], pagination: { total: 2 } },
      },
      [`GET ${at}/sandboxes?limit=500&offset=1`]: {
        data: { data: [{ id: "s2", status: "running" }], pagination: { total: 2 } },
      },
      [`GET ${at}/shapes`]: {
        data: {
          data: [
            { id: "big", vcpu: 8, mem_mib: 16384 },
            { id: "tiny", vcpu: 1, mem_mib: 256 },
            { id: "right", vcpu: 2, mem_mib: 4096 },
          ],
        },
      },
      [`GET ${at}/rootfs`]: { data: { default: "devbox:1" } },
      [`POST ${at}/sandboxes`]: { data: { id: "s3", name: "dev", status: "creating" } },
      [`POST ${at}/sandboxes/s3/ssh-pubkeys`]: { data: { count: 1 } },
    });
    const createos = new CreateosProvider({ fetch });
    expect((await createos.listSandboxes("k")).map((box) => box.remoteId)).toEqual(["s1", "s2"]);
    expect((await createos.createSandbox("k", { name: "dev" })).state).toBe("creating");
    expect(sent(`POST ${at}/sandboxes`)[0]?.body).toMatchObject({ shape: "right", rootfs: "devbox:1", name: "dev" });
    expect((await createos.issueSshAccess("k", "s3", KEY)).tunnel).toEqual({
      url: `${at}/sandboxes/s3/tunnel/22`,
      headers: { "X-Api-Key": "k" },
      via: "upgrade",
    });
  });

  it("Sprites: reads every page and starts SSH through its event stream, encoded or not", async () => {
    const at = "https://api.sprites.dev/v1/sprites";
    let encoded = false;
    const { fetch } = api({
      [`GET ${at}?max_results=500`]: {
        sprites: [{ name: "a", status: "cold" }],
        has_more: true,
        next_continuation_token: "n",
      },
      [`GET ${at}?max_results=500&continuation_token=n`]: { sprites: [{ name: "b", status: "running" }] },
      [`POST ${at}/a/exec`]: () => {
        const text = "zli-ssh-ready sprite\n";
        const data = encoded ? Buffer.from(text).toString("base64") : text;
        return `{"type":"started"}\n${JSON.stringify({ type: "stdout", data })}\n{"type":"exit","exit_code":0}\n`;
      },
    });
    const sprites = new SpritesProvider({ fetch });
    expect((await sprites.listSandboxes("k")).map((box) => box.state)).toEqual(["paused", "running"]);
    for (encoded of [false, true]) {
      const access = await sprites.issueSshAccess("k", "a", KEY);
      expect(access.username).toBe("sprite");
      expect(access.tunnel).toMatchObject({
        url: "wss://api.sprites.dev/v1/sprites/a/proxy",
        hello: JSON.stringify({ host: "localhost", port: SANDBOX_SSHD_PORT }),
      });
    }
  });

  it("E2B: follows the next-page header and reads framed output", async () => {
    const at = "https://api.e2b.app";
    const frame = (value: unknown) => {
      const json = Buffer.from(JSON.stringify(value));
      const head = Buffer.alloc(5);
      head.writeUInt32BE(json.length, 1);
      return Buffer.concat([head, json]);
    };
    const { fetch, sent, calls } = api({
      [`GET ${at}/v2/sandboxes?state=running,paused&limit=100`]: {
        status: 200,
        json: [{ sandboxID: "x1", state: "running", metadata: { name: "one" }, cpuCount: 2, memoryMB: 512 }],
        next: "t2",
      },
      [`GET ${at}/v2/sandboxes?state=running,paused&limit=100&nextToken=t2`]: [{ sandboxID: "x2", state: "paused" }],
      [`POST ${at}/sandboxes/x1/connect`]: { sandboxID: "x1", envdAccessToken: "envd", trafficAccessToken: "traffic" },
      "POST https://49983-x1.e2b.app/process.Process/Start": () =>
        Buffer.concat([
          frame({ event: { start: { pid: 1 } } }),
          frame({ event: { data: { stdout: Buffer.from("zli-ssh-ready user\n").toString("base64") } } }),
          frame({ event: { end: { exited: true } } }),
          frame({}),
        ]),
    });
    const e2b = new E2bProvider({ fetch });
    expect((await e2b.listSandboxes("k")).map((box) => [box.name, box.state])).toEqual([
      ["one", "running"],
      ["x2", "paused"],
    ]);
    const access = await e2b.issueSshAccess("k", "x1", KEY);
    expect(access.username).toBe("user");
    expect(access.tunnel).toEqual({
      url: "wss://22180-x1.e2b.app",
      headers: { "e2b-traffic-access-token": "traffic" },
      via: "websocket",
    });
    // The account's key stays with the account's API; the sandbox gets its own token.
    const [run] = sent("POST https://49983-x1");
    expect(run?.headers["X-Access-Token"]).toBe("envd");
    expect(JSON.stringify(run?.headers)).not.toContain('"k"');
    const body = Buffer.from(run?.body as Uint8Array);
    expect(body.readUInt32BE(1)).toBe(body.length - 5);
    expect(calls.length).toBeGreaterThan(3);
  });

  it("Superserve: starts SSH with the sandbox's token and opens a private port for an hour", async () => {
    const at = "https://api.superserve.ai/sandboxes/v1";
    let ports: unknown = { port: 22180, access: "private" };
    const { fetch } = api({
      [`POST ${at}/activate`]: { access_token: "inside" },
      "POST https://boxd-v1.sandbox.superserve.ai/exec": (call: Call) => {
        expect(call.headers["X-Access-Token"]).toBe("inside");
        expect(call.headers["X-API-Key"]).toBeUndefined();
        return { stdout: "zli-ssh-ready root\n", stderr: "", exit_code: 0 };
      },
      [`POST ${at}/preview-ports`]: () => ports,
      [`POST ${at}/preview-ports/22180/token`]: { token: "port-token", header: "X-Superserve-Preview-Token" },
    });
    const superserve = new SuperserveProvider({ fetch, now: () => 0 });
    const access = await superserve.issueSshAccess("k", "v1", KEY);
    expect(access.expiresAt).toBe("1970-01-01T01:00:00.000Z");
    expect(access.tunnel).toEqual({
      url: "wss://22180-v1.sandbox.superserve.ai",
      headers: { "X-Superserve-Preview-Token": "port-token" },
      via: "websocket",
    });
    ports = { status: 400, json: { error: { code: "bad", message: "sandbox uses legacy_public" } } };
    expect((await superserve.issueSshAccess("k", "v1", KEY)).tunnel?.headers).toEqual({});
    ports = { status: 400, json: { error: { code: "bad", message: "port not allowed" } } };
    await expect(superserve.issueSshAccess("k", "v1", KEY)).rejects.toThrow("port not allowed");
  });

  it("Blaxel: names the workspace, reuses its preview, and sends the key only to Blaxel", async () => {
    const at = "https://api.blaxel.ai/v0";
    let url = "https://sbx-one.us-pdx-1.bl.run";
    const { fetch, calls } = api({
      [`GET ${at}/workspaces`]: [{ name: "team" }],
      [`GET ${at}/sandboxes`]: {
        data: [{ metadata: { name: "one" }, status: "DEPLOYED", state: "STANDBY" }],
        meta: { hasMore: false },
      },
      [`GET ${at}/sandboxes/one`]: () => ({ metadata: { name: "one", url }, status: "DEPLOYED" }),
      "POST https://sbx-one.us-pdx-1.bl.run/process": { stdout: "zli-ssh-ready root\n", exitCode: 0 },
      [`POST ${at}/sandboxes/one/previews`]: { status: 409, json: { error: "exists", code: 409 } },
      [`GET ${at}/sandboxes/one/previews/zli-ssh`]: { spec: { url: "https://abc.preview.bl.run" } },
      [`POST ${at}/sandboxes/one/previews/zli-ssh/tokens`]: { spec: { token: "preview" } },
    });
    const blaxel = new BlaxelProvider({ fetch });
    expect((await blaxel.listSandboxes("k"))[0]?.state).toBe("paused");
    expect((await blaxel.issueSshAccess("k", "one", KEY)).tunnel).toEqual({
      url: "wss://abc.preview.bl.run",
      headers: { "X-Blaxel-Preview-Token": "preview" },
      via: "websocket",
    });
    expect(calls.slice(1).every((call) => call.headers["X-Blaxel-Workspace"] === "team")).toBe(true);
    url = "https://bl.run.example.com";
    await expect(blaxel.issueSshAccess("k", "one", KEY)).rejects.toThrow(/cannot read/u);
  });
});

describe("saved copies", () => {
  const input = { name: "zli-codex", copyId: "copy-1" };

  it("E2B: saves without memory, starts from the copy, and deletes the template behind it", async () => {
    const at = "https://api.e2b.app";
    const service = api({
      [`POST ${at}/sandboxes/box/snapshots`]: { snapshotID: "team/zli-codex:v1" },
      [`POST ${at}/sandboxes`]: { sandboxID: "new" },
      [`GET ${at}/sandboxes/new`]: { sandboxID: "new", state: "running" },
      [`DELETE ${at}/templates`]: {},
    });
    const client = cloudProviders({ fetch: service.fetch }).e2b;
    expect(await client.saveCopy?.("e2b_key", "box", "zli-codex")).toBe("team/zli-codex:v1");
    expect(service.calls[0]?.body).toEqual({ name: "zli-codex", memory: false });
    await client.createSandbox("e2b_key", input);
    expect(service.calls[1]?.body).toMatchObject({ templateID: "copy-1" });
    await client.deleteCopy?.("e2b_key", "team/zli-codex:v1");
    expect(service.calls.at(-1)?.url).toBe(`${at}/templates/${encodeURIComponent("team/zli-codex")}`);
  });

  it("Morph: snapshots a machine and boots the next one from it", async () => {
    const at = "https://cloud.morph.so/api";
    const service = api({
      [`POST ${at}/instance/box/snapshot`]: { id: "snapshot_1" },
      [`POST ${at}/snapshot/copy-1/boot`]: { id: "new", status: "ready" },
      [`GET ${at}/instance/new`]: { id: "new", status: "ready" },
      [`DELETE ${at}/snapshot/copy-1`]: {},
    });
    const client = cloudProviders({ fetch: service.fetch }).morph;
    expect(await client.saveCopy?.("morph_key", "box", "zli-codex")).toBe("snapshot_1");
    await client.createSandbox("morph_key", input);
    expect(service.sent(`POST ${at}/snapshot/copy-1/boot`)).toHaveLength(1);
    await client.deleteCopy?.("morph_key", "copy-1");
    expect(service.sent(`DELETE ${at}/snapshot/copy-1`)).toHaveLength(1);
  });

  it("InstaBox: waits until the snapshot can be used, and says why when it cannot", async () => {
    const at = "https://api.instabox.sh/v1";
    let status = "ready";
    const service = api({
      [`POST ${at}/machines/box/snapshots`]: { id: "snap_1", status: "pending" },
      [`GET ${at}/snapshots/snap_1`]: () => ({ id: "snap_1", status, error: "The disk is full." }),
      [`POST ${at}/machines`]: { id: "new", state: "running" },
      [`GET ${at}/machines/new`]: { id: "new", state: "running" },
      [`DELETE ${at}/snapshots/copy-1`]: {},
    });
    const client = cloudProviders({ fetch: service.fetch }).instabox;
    expect(await client.saveCopy?.("ibk_key", "box", "zli-codex")).toBe("snap_1");
    status = "failed";
    await expect(client.saveCopy?.("ibk_key", "box", "zli-codex")).rejects.toThrow("The disk is full.");
    await client.createSandbox("ibk_key", input);
    expect(service.sent(`POST ${at}/machines`).at(-1)?.body).toEqual({ name: "zli-codex", snapshotId: "copy-1" });
    await client.deleteCopy?.("ibk_key", "copy-1");
    expect(service.calls.at(-1)?.headers["X-Confirm-Delete"]).toBe("copy-1");
  }, 15_000);
});

describe("server hosts", () => {
  it("DigitalOcean: adds ZLI's key once, reads every page, and marks what ZLI made", async () => {
    const at = "https://api.digitalocean.com/v2";
    const droplet = (id: number, tags: string[]) => ({
      id,
      name: `d${id}`,
      status: "active",
      tags,
      networks: {
        v4: [
          { ip_address: "10.0.0.2", type: "private" },
          { ip_address: `203.0.113.${id}`, type: "public" },
        ],
      },
    });
    const { fetch, sent } = api({
      [`GET ${at}/droplets?per_page=200&page=1`]: {
        droplets: [droplet(1, ["zli"])],
        links: { pages: { next: `${at}/droplets?page=2` } },
      },
      [`GET ${at}/droplets?per_page=200&page=2`]: { droplets: [droplet(2, [])], links: {} },
      [`GET ${at}/droplets/2`]: { droplet: droplet(2, []) },
      [`GET ${at}/account/keys`]: { ssh_keys: [{ id: 5, public_key: "ssh-ed25519 AAAAother me" }] },
      [`POST ${at}/account/keys`]: { ssh_key: { id: 6, public_key: KEY } },
      [`POST ${at}/droplets`]: { droplet: { ...droplet(3, ["zli"]), status: "new" } },
    });
    const ocean = new DigitalOceanProvider({ fetch });
    expect((await ocean.listSandboxes("k")).map((box) => [box.remoteId, box.keep])).toEqual([
      ["1", undefined],
      ["2", true],
    ]);
    expect((await ocean.createSandbox("k", { publicKey: KEY })).state).toBe("creating");
    expect(sent(`POST ${at}/droplets`)[0]?.body).toMatchObject({ ssh_keys: [6], tags: ["zli"] });
    expect(await ocean.issueSshAccess("k", "2")).toEqual({ host: "203.0.113.2", port: 22, username: "root" });
  });

  it("Vultr and Linode: make a server with the key and wait for its address", async () => {
    const vultrApi = api({
      "GET https://api.vultr.com/v2/ssh-keys": { ssh_keys: [{ id: "k1", ssh_key: KEY }] },
      "POST https://api.vultr.com/v2/instances": {
        instance: {
          id: "v",
          label: "dev",
          main_ip: "0.0.0.0",
          status: "pending",
          power_status: "running",
          tags: ["zli"],
        },
      },
    });
    const made = await new VultrProvider({ fetch: vultrApi.fetch }).createSandbox("k", { name: "Dev", publicKey: KEY });
    expect(made).toMatchObject({ state: "creating", remoteId: "v" });
    expect(made.sshHost).toBeUndefined();
    expect(vultrApi.sent("POST")[0]?.body).toMatchObject({ sshkey_id: ["k1"], label: "dev" });

    const linodeApi = api({
      "POST https://api.linode.com/v4/linode/instances": {
        id: 4,
        label: "dev",
        status: "provisioning",
        ipv4: ["203.0.113.4"],
        tags: ["zli"],
      },
    });
    const linode = await new LinodeProvider({ fetch: linodeApi.fetch }).createSandbox("k", { publicKey: KEY });
    expect(linode).toMatchObject({ state: "creating", sshHost: "203.0.113.4" });
    expect(linodeApi.sent("POST")[0]?.body).toMatchObject({ authorized_keys: [KEY.split(" ").slice(0, 2).join(" ")] });
  });
});

describe("startSandboxSsh", () => {
  it("waits while the sandbox still installs, and passes on the reason when it cannot", async () => {
    const scripts: string[] = [];
    const answers = ["zli-ssh-working\n", "zli-ssh-working\n", "zli-ssh-ready dev\n"];
    const run = async (script: string) => {
      scripts.push(script);
      return answers.shift() ?? "";
    };
    expect(await startSandboxSsh(run, { publicKey: KEY, relay: false })).toBe("dev");
    // The same script each time, so it waits for the first run instead of starting another.
    expect(new Set(scripts).size).toBe(1);
    await expect(
      startSandboxSsh(async () => "zli-ssh-error No root access.\n", { publicKey: KEY, relay: false }),
    ).rejects.toThrow("No root access.");
    // sshd stops at an option it does not know, and this one belongs to the ssh client.
    expect(sandboxSshScript({ publicKey: KEY, relay: true })).not.toContain("IgnoreUnknown");
    expect(() => sandboxSshScript({ publicKey: "ssh-ed25519 AAAA'; rm -rf ~", relay: false })).toThrow(/not ZLI's/u);
  });
});

describe("CloudTunnels", () => {
  const closing: Array<() => unknown> = [];
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close();
  });

  const listen = async (server: Server | ReturnType<typeof createHttpServer>): Promise<number> => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closing.push(() => server.close());
    return (server.address() as AddressInfo).port;
  };
  /** Stands in for an SSH server: sends back what it gets. */
  const echo = () => listen(createServer((socket) => socket.on("error", () => undefined).pipe(socket)));

  const open = async (target: TunnelTarget) => {
    const tunnels = new CloudTunnels();
    closing.push(() => tunnels.close("box"));
    return { tunnels, port: await tunnels.open("box", target) };
  };
  const roundTrip = (port: number, data: Buffer) =>
    new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const socket = connect(port, "127.0.0.1", () => socket.write(data));
      socket.on("data", (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= data.length) {
          socket.end();
          resolve(Buffer.concat(chunks));
        }
      });
      socket.on("error", reject);
      socket.on("close", () => reject(new Error("closed early")));
    });
  /** Larger than one frame's short length and than the buffers in between, to cover every size and the waiting. */
  const big = Buffer.alloc(5_000_003, "zli tunnel ");

  it("carries bytes both ways through the relay that runs in the sandbox", async () => {
    const ssh = await echo();
    const free = await listen(createServer());
    await closing.pop()?.();
    const dir = await mkdtemp(join(tmpdir(), "zli-relay-"));
    closing.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    await writeFile(join(dir, "relay.cjs"), RELAY_SOURCE);
    const relay = execFile(process.execPath, [join(dir, "relay.cjs"), String(free), String(ssh)]);
    closing.push(() => new Promise((resolve) => relay.once("exit", resolve) && relay.kill()));
    await expect
      .poll(
        () =>
          fetch(`http://127.0.0.1:${free}`).then(
            (answer) => answer.status,
            () => 0,
          ),
        { timeout: 10_000 },
      )
      .toBe(200);

    const { port, tunnels } = await open({ url: `ws://127.0.0.1:${free}`, headers: {}, via: "websocket" });
    expect((await roundTrip(port, big)).equals(big)).toBe(true);
    expect(
      (await Promise.all([roundTrip(port, Buffer.from("a")), roundTrip(port, Buffer.alloc(300, "b"))])).length,
    ).toBe(2);
    expect(tunnels.problem("box")).toBeUndefined();
  }, 30_000);

  it("says where to go first when the provider wants to know, and sends its headers", async () => {
    const server = createHttpServer();
    const seen: unknown[] = [];
    new WebSocketServer({ server }).on("connection", (ws, request) => {
      seen.push(request.headers["x-token"]);
      ws.once("message", (hello) => {
        seen.push(String(hello));
        ws.on("message", (data) => ws.send(data));
        ws.send('{"status":"connected"}');
      });
    });
    const at = await listen(server);
    const { port } = await open({
      url: `ws://127.0.0.1:${at}`,
      headers: { "X-Token": "t" },
      via: "websocket",
      hello: "go",
    });
    expect(String(await roundTrip(port, Buffer.from("SSH-2.0")))).toBe("SSH-2.0");
    expect(seen).toEqual(["t", "go"]);
  });

  it("carries bytes over an upgraded request", async () => {
    const server = createHttpServer();
    server.on("upgrade", (request, socket) => {
      expect(`${request.method} ${request.headers.upgrade}`).toBe("POST tcp-tunnel");
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp-tunnel\r\n\r\n");
      socket.on("error", () => undefined).pipe(socket);
    });
    const at = await listen(server);
    const { port } = await open({ url: `http://127.0.0.1:${at}/tunnel/22`, headers: {}, via: "upgrade" });
    expect((await roundTrip(port, big)).equals(big)).toBe(true);
  }, 30_000);

  it("closes the connection and keeps the reason when the provider refuses", async () => {
    const at = await listen(createHttpServer((_request, response) => response.writeHead(403).end()));
    for (const via of ["websocket", "upgrade"] as const) {
      const url = `${via === "upgrade" ? "http" : "ws"}://127.0.0.1:${at}`;
      const { port, tunnels } = await open({ url, headers: {}, via });
      await expect(roundTrip(port, Buffer.from("x"))).rejects.toThrow();
      expect(tunnels.problem("box")).toContain("HTTP 403");
      tunnels.close("box");
    }
  });
});
