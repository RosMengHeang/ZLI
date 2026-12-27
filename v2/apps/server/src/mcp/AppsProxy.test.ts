import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type ClientRequest, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { type AppsCall, AppsProxy, type AppsVerdict, keyScrubber } from "./AppsProxy.js";
import { ConnectedApps } from "./ConnectedApps.js";

const proxies: AppsProxy[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const proxy of proxies.splice(0)) await proxy.stop();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

type Seen = { url: string; headers: Record<string, string>; body: string };

async function startProxy(decide?: (call: AppsCall) => Promise<AppsVerdict>) {
  const seen: Seen[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    seen.push({
      url,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: init.body ? Buffer.from(init.body as Uint8Array).toString() : "",
    });
    return new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
      status: 200,
      headers: { "content-type": "application/json", "mcp-session-id": "s1", "set-cookie": "x=1" },
    });
  }) as typeof globalThis.fetch;
  const proxy = new AppsProxy({
    upstream: () => ({ url: "https://connect.composio.dev/mcp", headers: { "x-api": "ck_secret" } }),
    fetch,
    ...(decide ? { decide } : {}),
  });
  proxies.push(proxy);
  await proxy.start();
  return { proxy, seen };
}

/** A raw request, so the Host and Origin headers are exactly what a caller sends. */
function send(
  url: string,
  headers: Record<string, string>,
  body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list" },
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      },
    );
    req.on("error", reject);
    req.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}

const call = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name, arguments: args },
});
const sendEmail = call("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }] });
const fetchEmails = call("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }] });

describe("AppsProxy", () => {
  it("adds the key on the way out, so the agent only ever holds a local token", async () => {
    const { proxy, seen } = await startProxy();
    const endpoint = proxy.endpoint("wt-1");
    if (!endpoint) throw new Error("not started");
    expect(endpoint.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/composio$/u);
    expect(JSON.stringify(endpoint)).not.toContain("ck_secret");
    const reply = await send(endpoint.url, { ...endpoint.headers, "mcp-session-id": "s1", cookie: "private=1" });
    expect(reply.status).toBe(200);
    expect(reply.headers["mcp-session-id"]).toBe("s1");
    // Only MCP's own headers come back, and only those go out, with the key added there.
    expect(reply.headers["set-cookie"]).toBeUndefined();
    expect(seen[0]?.url).toBe("https://connect.composio.dev/mcp");
    expect(seen[0]?.headers["x-api"]).toBe("ck_secret");
    expect(seen[0]?.headers["mcp-session-id"]).toBe("s1");
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(seen[0]?.headers.cookie).toBeUndefined();
    // Each worktree gets its own token, the same one for as long as ZLI runs.
    expect(proxy.endpoint("wt-1")).toEqual(endpoint);
    expect(proxy.endpoint("wt-2")?.headers.Authorization).not.toBe(endpoint.headers.Authorization);
  });

  it("turns away a missing or wrong token, a browser page, and another host name", async () => {
    const { proxy, seen } = await startProxy();
    const endpoint = proxy.endpoint("wt-1");
    if (!endpoint) throw new Error("not started");
    expect((await send(endpoint.url, {})).status).toBe(401);
    expect((await send(endpoint.url, { Authorization: `Bearer ${"0".repeat(64)}` })).status).toBe(401);
    expect((await send(endpoint.url, { ...endpoint.headers, Origin: "https://evil.example" })).status).toBe(404);
    expect((await send(endpoint.url, { ...endpoint.headers, Host: "evil.example" })).status).toBe(404);
    expect(seen).toEqual([]);
  });

  it("lets reads through, and holds anything that changes something for the person's answer", async () => {
    const asked: AppsCall[] = [];
    let answer: AppsVerdict = { allowed: true };
    const { proxy, seen } = await startProxy(async (held) => {
      asked.push(held);
      return answer;
    });
    const endpoint = proxy.endpoint("wt-1");
    if (!endpoint) throw new Error("not started");
    await send(endpoint.url, endpoint.headers, fetchEmails);
    expect(asked).toEqual([]);
    expect(seen).toHaveLength(1);

    await send(endpoint.url, endpoint.headers, sendEmail);
    expect(asked).toEqual([expect.objectContaining({ worktreeId: "wt-1", tool: "COMPOSIO_MULTI_EXECUTE_TOOL" })]);
    expect(seen).toHaveLength(2);

    answer = { allowed: false, reason: "The person said no." };
    const refused = JSON.parse((await send(endpoint.url, endpoint.headers, sendEmail)).body);
    expect(refused).toMatchObject({ id: 7, result: { isError: true, content: [{ text: "The person said no." }] } });
    expect(seen).toHaveLength(2);
  });

  it("refuses changes from a caller it cannot place, batches with a call, and calls it cannot read", async () => {
    const { proxy, seen } = await startProxy(async () => ({ allowed: true }));
    const shared = proxy.endpoint();
    const own = proxy.endpoint("wt-1");
    if (!shared || !own) throw new Error("not started");
    // The shared token reads, but cannot change anything: there is no chat to ask in.
    await send(shared.url, shared.headers, fetchEmails);
    expect(seen).toHaveLength(1);
    const unplaced = JSON.parse((await send(shared.url, shared.headers, sendEmail)).body);
    expect(unplaced.result.isError).toBe(true);
    const batch = JSON.parse((await send(own.url, own.headers, [fetchEmails, sendEmail])).body);
    expect(batch.result.isError).toBe(true);
    const garbled = JSON.parse((await send(own.url, own.headers, "{not json")).body);
    expect(garbled.error).toBeDefined();
    expect(seen).toHaveLength(1);
  });

  it("makes ConnectedApps hand agents the local address, never the key", async () => {
    const folder = mkdtempSync(join(tmpdir(), "zli-proxy-"));
    folders.push(folder);
    const path = join(folder, "connected-apps.json");
    writeFileSync(path, JSON.stringify({ via: "connect", apiKey: "ck_secret_key" }));
    let apps: ConnectedApps | undefined;
    const proxy = new AppsProxy({ upstream: () => apps?.upstream() });
    proxies.push(proxy);
    expect(proxy.endpoint("wt-1")).toBeUndefined();
    apps = new ConnectedApps({ path, proxy });
    await apps.load();
    expect(proxy.endpoint("wt-1")).toBeDefined();
    const server = apps.server("wt-1");
    expect(server).toMatchObject({ url: proxy.endpoint("wt-1")?.url, headers: proxy.endpoint("wt-1")?.headers });
    expect(JSON.stringify(server)).not.toContain("ck_secret_key");
    expect(apps.upstream()?.headers).toEqual({ "x-consumer-api-key": "ck_secret_key" });
  });

  it("gives agents no connected apps, never the key, when the relay could not start", async () => {
    const folder = mkdtempSync(join(tmpdir(), "zli-proxy-"));
    folders.push(folder);
    const path = join(folder, "connected-apps.json");
    writeFileSync(path, JSON.stringify({ via: "connect", apiKey: "ck_secret_key" }));
    const proxy = {
      start: async () => {
        throw new Error("listen failed");
      },
      endpoint: () => undefined,
    };
    const apps = new ConnectedApps({ path, proxy });
    await apps.load();
    expect(apps.server("wt-1")).toBeUndefined();
    expect(apps.server()).toBeUndefined();
  });

  it("answers a held call at once without reaching Composio, then runs it for the person with the key", async () => {
    const { proxy, seen } = await startProxy(async () => ({ held: true, reason: "On a card for the person." }));
    const endpoint = proxy.endpoint("wt-1");
    const reply = await send(
      endpoint?.url ?? "",
      { ...endpoint?.headers, host: new URL(endpoint?.url ?? "").host },
      sendEmail,
    );
    expect(JSON.parse(reply.body)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { content: [{ type: "text", text: "On a card for the person." }] },
    });
    expect(seen).toEqual([]);
    expect(await proxy.run("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [] })).toMatchObject({ ok: true });
    expect(seen[0]?.headers["x-api"]).toBe("ck_secret");
    expect(JSON.parse(seen[0]?.body ?? "{}")).toMatchObject({
      method: "tools/call",
      params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL" },
    });
  });

  it("cuts the key out of what Composio sends back to the agent", async () => {
    const key = "ak_live_0123456789";
    // Composio echoes the request in an error, streamed in pieces that split the key.
    const pieces = ['data: {"error":"bad header x-api-key: ak_live_', "0123", '456789, retry"}\n'];
    const fetch = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece));
            controller.close();
          },
        }),
        { status: 400, headers: { "content-type": "text/event-stream" } },
      )) as typeof globalThis.fetch;
    const proxy = new AppsProxy({
      upstream: () => ({ url: "https://backend.composio.dev/mcp", headers: { "x-api-key": key } }),
      fetch,
    });
    proxies.push(proxy);
    await proxy.start();
    const endpoint = proxy.endpoint("wt-1");
    if (!endpoint) throw new Error("not started");
    const reply = await send(endpoint.url, endpoint.headers);
    expect(reply.status).toBe(400);
    expect(reply.body).not.toContain("0123456789");
    expect(reply.body).toContain("x-api-key: [key], retry");
  });
});

describe("keyScrubber", () => {
  it("finds a key split across any two chunks, and leaves other text as it was", async () => {
    const key = "ck_abcdefgh";
    const text = `start ${key} middle ${key}${key} end`;
    for (let cut = 0; cut <= text.length; cut += 1) {
      const scrubber = keyScrubber([key]);
      const out: Buffer[] = [];
      scrubber.on("data", (chunk: Buffer) => out.push(chunk));
      const ended = new Promise((resolve) => scrubber.on("end", resolve));
      scrubber.write(Buffer.from(text.slice(0, cut)));
      scrubber.end(Buffer.from(text.slice(cut)));
      await ended;
      expect(Buffer.concat(out).toString()).toBe("start [key] middle [key][key] end");
    }
  });

  describe("in place of the bridge", () => {
    const rpc = (method: string, id?: number) => ({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method });

    /** Composio with sessions that can be ended, answering each call with the session it came in on. */
    async function startSessions() {
      const live = new Set<string>();
      const log: string[] = [];
      let opened = 0;
      let refuse = 0;
      const fetch = (async (_url: string, init: RequestInit = {}) => {
        const session = new Headers(init.headers).get("mcp-session-id") ?? "";
        const { id, method } = JSON.parse(Buffer.from(init.body as Uint8Array).toString());
        log.push(`${method} ${session}`.trim());
        if (refuse) return new Response("no", { status: refuse });
        if (method === "initialize") {
          const next = `s${++opened}`;
          live.add(next);
          return Response.json(
            { jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } },
            { headers: { "mcp-session-id": next } },
          );
        }
        if (!live.has(session)) return new Response("gone", { status: 404 });
        if (id === undefined) return new Response(null, { status: 202 });
        return Response.json({ jsonrpc: "2.0", id, result: { session } }, { headers: { "mcp-session-id": session } });
      }) as typeof globalThis.fetch;
      const proxy = new AppsProxy({ upstream: () => ({ url: "https://c.dev/mcp", headers: { "x-api": "k" } }), fetch });
      proxies.push(proxy);
      await proxy.start();
      const agent = proxy.endpoint("wt-a");
      if (!agent) throw new Error("no endpoint");
      const refuseWith = (status: number) => {
        refuse = status;
      };
      return { proxy, agent, live, log, refuseWith };
    }

    it("starts an ended session again once for all waiting calls, and the agent keeps its id", async () => {
      const { agent, live, log } = await startSessions();
      const first = await send(agent.url, agent.headers, rpc("initialize", 1));
      const held = { ...agent.headers, "mcp-session-id": String(first.headers["mcp-session-id"]) };
      live.clear();
      log.length = 0;
      const answers = await Promise.all([2, 3, 4].map((id) => send(agent.url, held, rpc("tools/list", id))));
      for (const [index, answer] of answers.entries()) {
        expect(JSON.parse(answer.body)).toEqual({ jsonrpc: "2.0", id: index + 2, result: { session: "s2" } });
        expect(answer.headers["mcp-session-id"]).toBe("s1");
      }
      expect(log.filter((line) => line.startsWith("initialize"))).toHaveLength(1);
      expect(log).toContain("notifications/initialized s2");
    });

    it("never restarts a session for another worktree, and lets its 404 through", async () => {
      const { proxy, agent, live, log } = await startSessions();
      await send(agent.url, agent.headers, rpc("initialize", 1));
      live.clear();
      log.length = 0;
      const other = { ...proxy.endpoint("wt-b")?.headers, "mcp-session-id": "s1" };
      expect((await send(agent.url, other, rpc("tools/list", 2))).status).toBe(404);
      expect(log).toEqual(["tools/list s1"]);
    });

    it("says what to do when Composio wants a sign-in, instead of a 401 that opens one", async () => {
      const { agent, refuseWith } = await startSessions();
      refuseWith(401);
      const answer = await send(agent.url, agent.headers, rpc("tools/list", 5));
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toMatchObject({
        id: 5,
        error: { code: -32001, message: expect.stringContaining("Open ZLI Settings") },
      });
      expect((await send(agent.url, agent.headers, rpc("notifications/initialized"))).status).toBe(202);
      // Anything else reaches the agent in Composio's own words.
      refuseWith(400);
      expect(await send(agent.url, agent.headers, rpc("tools/list", 6))).toMatchObject({ status: 400, body: "no" });
    });

    it("keeps a slow call alive, and ends it with Composio's answer whatever form that takes", async () => {
      const answers: (() => Response)[] = [
        () => Response.json({ jsonrpc: "2.0", id: 7, result: { said: "json ck_secret_1" } }),
        () =>
          new Response('data: {"jsonrpc":"2.0","id":7,"result":{"said":"stream"}}\n\n', {
            headers: { "content-type": "text/event-stream" },
          }),
        () => new Response("busy", { status: 503 }),
        () => new Response("no", { status: 401 }),
      ];
      const fetch = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return answers.shift()?.() ?? new Response(null, { status: 500 });
      }) as typeof globalThis.fetch;
      const upstream = () => ({ url: "https://c.dev/mcp", headers: { "x-api": "ck_secret_1" } });
      const proxy = new AppsProxy({ upstream, fetch, stillWorkingMs: 20 });
      proxies.push(proxy);
      await proxy.start();
      const agent = proxy.endpoint("wt-a");
      if (!agent) throw new Error("no endpoint");
      const streaming = { ...agent.headers, accept: "application/json, text/event-stream" };
      const slow = async () => {
        const answer = await send(agent.url, streaming, call("COMPOSIO_SEARCH_TOOLS", {}));
        expect(answer).toMatchObject({ status: 200, headers: { "content-type": "text/event-stream" } });
        expect(answer.body.startsWith(": still working\n\n")).toBe(true);
        const events = answer.body.split("\n").filter((line) => line.startsWith("data: "));
        expect(events).toHaveLength(1);
        return JSON.parse(events[0]?.slice(6) ?? "");
      };
      expect(await slow()).toEqual({ jsonrpc: "2.0", id: 7, result: { said: "json [key]" } });
      expect(await slow()).toEqual({ jsonrpc: "2.0", id: 7, result: { said: "stream" } });
      expect(await slow()).toMatchObject({ id: 7, error: { message: "Composio answered HTTP 503. busy" } });
      expect(await slow()).toMatchObject({ id: 7, error: { code: -32001 } });
    });

    it("stops at once while an agent holds a stream open, and outlives an agent that hangs up on one", async () => {
      const fetch = (async (_url: string, init: RequestInit = {}) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )) as typeof globalThis.fetch;
      const proxy = new AppsProxy({ upstream: () => ({ url: "https://c.dev/mcp", headers: {} }), fetch });
      proxies.push(proxy);
      await proxy.start();
      const agent = proxy.endpoint("wt-a");
      if (!agent) throw new Error("no endpoint");
      // The headers arrive although the stream has said nothing yet.
      const open = () =>
        new Promise<ClientRequest>((resolve) => {
          const req = httpRequest(agent.url, { headers: agent.headers }, () => resolve(req));
          req.on("error", () => undefined);
          req.end();
        });
      (await open()).destroy();
      await open();
      const started = performance.now();
      await proxy.stop();
      expect(performance.now() - started).toBeLessThan(2_000);
    });
  });
});
