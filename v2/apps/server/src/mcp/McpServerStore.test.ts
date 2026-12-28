import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { McpServerList } from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { SecretBox } from "../secrets/SecretBox.js";
import { type ConnectedApps, liftAppsHeader } from "./ConnectedApps.js";
import type { McpProbe } from "./McpProbe.js";
import {
  CONNECT_HEADERS_ENV,
  liftHeaderEnv,
  liftSecretEnv,
  McpRequestError,
  McpServerStore,
  mcpLaunchSpec,
  projectPathKey,
  serverInProject,
} from "./McpServerStore.js";
import { McpSignIns } from "./signIn/McpSignIns.js";
import { SignInBroker, signInEnvName } from "./signIn/SignInBroker.js";

const temps: string[] = [];
afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function storePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zli-mcp-"));
  temps.push(dir);
  return join(dir, "mcp-servers.json");
}

const github = { name: "github", enabled: true, command: "npx", args: ["-y", "gh-mcp"], env: { TOKEN: "t" } };
const linear = { name: "linear", enabled: false, command: "linear-mcp", args: [], env: {} };

describe("McpServerStore", () => {
  it("seals server keys and headers on disk, opens them on load, and keeps the file to this user", async () => {
    const path = await storePath();
    const box = SecretBox.withKey(Buffer.alloc(32, 7));
    const remote = {
      name: "notion",
      enabled: true,
      transport: "http" as const,
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer secret-header" },
      oauth: false,
    };
    const store = new McpServerStore({ path, box });
    await store.load();
    await store.save([github, remote]);

    const text = await readFile(path, "utf8");
    expect(text).not.toContain('"t"');
    expect(text).not.toContain("secret-header");
    expect(text).toContain("sealed:v1:");
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(store.list().secrets).toEqual({ sealed: true, unreadable: [] });

    const reloaded = new McpServerStore({ path, box });
    await reloaded.load();
    expect(reloaded.list().servers).toEqual([github, remote]);

    // Another computer's key cannot open them: the values come back empty and the server is named.
    const elsewhere = new McpServerStore({ path, box: SecretBox.withKey(Buffer.alloc(32, 9)) });
    await elsewhere.load();
    expect(elsewhere.list().secrets?.unreadable).toEqual(["github", "notion"]);
    expect(elsewhere.list().servers[0]).toMatchObject({ env: { TOKEN: "" } });

    // Saving something else there keeps the sealed values, so the right computer still opens them.
    await elsewhere.save([...elsewhere.list().servers, linear]);
    const back = new McpServerStore({ path, box });
    await back.load();
    expect(back.list().servers).toEqual([github, remote, linear]);
    expect(back.list().secrets?.unreadable).toEqual([]);
  });

  it("saves no key unprotected while the keychain was too slow to answer", async () => {
    const path = await storePath();
    const store = new McpServerStore({ path, keychainSlow: true });
    await store.load();
    await expect(store.save([github])).rejects.toThrow(McpRequestError);
    await expect(readFile(path, "utf8")).rejects.toThrow();
    // A server without keys is still saved, and Integrations says why keys wait.
    await store.save([{ ...github, env: {} }]);
    expect((await store.list()).secrets).toMatchObject({ sealed: false, keychainSlow: true });
  });

  it("seals a list saved before sealing the first time it loads", async () => {
    const path = await storePath();
    await writeFile(path, JSON.stringify({ version: 1, servers: [github] }));
    const store = new McpServerStore({ path, box: SecretBox.withKey(Buffer.alloc(32, 7)) });
    await store.load();
    expect(store.list().servers).toEqual([github]);
    expect(await readFile(path, "utf8")).toContain("sealed:v1:");
  });

  it("saves, reloads, and hands only enabled servers to agents", async () => {
    const path = await storePath();
    const store = new McpServerStore({ toolLoading: "upfront", path });
    await store.load();
    expect(store.list()).toEqual({
      servers: [],
      agentAccess: "full",
      agentScope: "project",
      toolLoading: "upfront",
      signIns: [],
      health: [],
      secrets: { sealed: false, unreadable: [] },
    });

    await store.save([github, linear]);
    const reloaded = new McpServerStore({ toolLoading: "upfront", path });
    await reloaded.load();
    expect(reloaded.list().servers).toEqual([github, linear]);
    expect(reloaded.specs()).toEqual([{ name: "github", command: "npx", args: ["-y", "gh-mcp"], env: { TOKEN: "t" } }]);
  });

  it("keeps the agent tool access beside the servers", async () => {
    const path = await storePath();
    const store = new McpServerStore({ path });
    await store.load();
    await store.save([github]);
    expect((await store.setAgentAccess("read")).agentAccess).toBe("read");
    const reloaded = new McpServerStore({ path });
    await reloaded.load();
    expect(reloaded.agentAccess()).toBe("read");
    expect(reloaded.list().servers).toEqual([github]);
    await expect(store.setAgentAccess("everything" as never)).rejects.toThrow();
    expect(store.agentAccess()).toBe("read");
  });

  it("keeps which projects' agents the zli tool reaches", async () => {
    const path = await storePath();
    const store = new McpServerStore({ path });
    await store.load();
    expect((await store.setAgentScope("all")).agentScope).toBe("all");
    const reloaded = new McpServerStore({ path });
    await reloaded.load();
    expect(reloaded.list().agentScope).toBe("all");
    await expect(store.setAgentScope("everywhere" as never)).rejects.toThrow();
    expect(store.list().agentScope).toBe("all");
  });

  it("hands the servers older versions copied into agent settings to the cleanup and keeps what is left", async () => {
    const path = await storePath();
    const legacy = { "C:\\home\\.factory\\mcp.json": ["github"], "C:\\home\\.qwen\\settings.json": ["linear"] };
    await writeFile(path, JSON.stringify({ version: 1, servers: [github], owned: legacy }), "utf8");
    const store = new McpServerStore({ path });
    await store.load();
    const seen: unknown[] = [];
    await store.cleanUpUserSettings(async (owned) => {
      seen.push(owned);
      return { "C:\\home\\.qwen\\settings.json": ["linear"] };
    });
    expect(seen).toEqual([legacy]);
    const saved = JSON.parse(await readFile(path, "utf8"));
    expect(saved.owned).toEqual({ "C:\\home\\.qwen\\settings.json": ["linear"] });
    expect(saved.servers).toEqual([github]);

    // Saving the list leaves the cleanup record as it is.
    await store.save([github, linear]);
    expect(JSON.parse(await readFile(path, "utf8")).owned).toEqual({ "C:\\home\\.qwen\\settings.json": ["linear"] });
  });

  it("does not replace a list it could not read while cleaning up", async () => {
    const path = await storePath();
    await writeFile(path, "{ nope", "utf8");
    const store = new McpServerStore({ path });
    await store.load();
    await store.cleanUpUserSettings(async () => ({}));
    expect(await readFile(path, "utf8")).toBe("{ nope");
  });
  it("reports a damaged file instead of throwing, and saving replaces it", async () => {
    const path = await storePath();
    await writeFile(path, "{ nope", "utf8");
    const store = new McpServerStore({ path });
    await store.load();
    expect(store.list().problem).toBe("The saved MCP server list is not valid JSON.");
    expect(store.specs()).toEqual([]);
    expect((await store.save([github])).problem).toBeUndefined();
  });

  it("loads lists saved before remote servers existed as local commands", async () => {
    const path = await storePath();
    await writeFile(path, JSON.stringify({ version: 1, servers: [github], owned: {}, agentAccess: "read" }), "utf8");
    const store = new McpServerStore({ toolLoading: "upfront", path });
    await store.load();
    expect(store.list().problem).toBeUndefined();
    expect(store.list().servers).toEqual([github]);
    expect(store.specs()).toEqual([{ name: "github", command: "npx", args: ["-y", "gh-mcp"], env: { TOKEN: "t" } }]);
  });

  it("hands remote servers with headers or sign-in to agents through the connect bridge with private files", async () => {
    const path = await storePath();
    const signIns = new McpSignIns({ dir: join(dirname(path), "mcp-sign-in") });
    const connectTool = { command: "/apps/ZLI", script: "/apps/zli-connect.js" };
    const store = new McpServerStore({ toolLoading: "upfront", path, signIns, connectTool });
    await store.load();
    const context7 = {
      name: "context7",
      enabled: true,
      transport: "http" as const,
      url: "https://mcp.context7.com/mcp",
      headers: { Authorization: "Bearer ctx" },
      oauth: false,
    };
    const sentry = {
      ...context7,
      name: "sentry",
      url: "https://mcp.sentry.dev/mcp",
      headers: { "X-Org": "acme" },
      oauth: true,
    };
    await store.save([context7, sentry]);

    const signInBroker = new SignInBroker();
    await signInBroker.start();
    const reloaded = new McpServerStore({ toolLoading: "upfront", path, signIns, signInBroker, connectTool });
    await reloaded.load();
    const grant = signInBroker.grant(signIns.tokenFile(sentry.url));
    const grantEnv = signInEnvName(signIns.tokenFile(sentry.url));
    expect(reloaded.list().servers).toEqual([context7, sentry]);
    expect(reloaded.list().signIns).toEqual([{ name: "sentry", url: sentry.url, signedIn: false }]);
    const headerFile = reloaded.headerFile("sentry");
    const plain = { ...context7, name: "plain", headers: {} };
    expect(mcpLaunchSpec(plain, { connectTool })).toEqual({
      transport: "http",
      name: "plain",
      url: context7.url,
      headers: {},
    });
    expect(reloaded.specs()).toEqual([
      {
        name: "context7",
        command: "/apps/ZLI",
        args: [
          "/apps/zli-connect.js",
          "mcp",
          "--name",
          "context7",
          "--url",
          context7.url,
          "--header-file",
          reloaded.headerFile("context7"),
        ],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      },
      {
        name: "sentry",
        command: "/apps/ZLI",
        args: [
          "/apps/zli-connect.js",
          "mcp",
          "--name",
          "sentry",
          "--url",
          sentry.url,
          "--token-env",
          grantEnv,
          "--header-file",
          headerFile,
        ],
        // The login file stays out of the agent's reach: the bridge asks the broker with this grant instead.
        env: { ELECTRON_RUN_AS_NODE: "1", [grantEnv]: JSON.stringify(grant) },
      },
    ]);
    expect(await readFile(headerFile, "utf8")).toBe("X-Org: acme\n");
    expect(await readFile(reloaded.headerFile("context7"), "utf8")).toBe("Authorization: Bearer ctx\n");
    if (process.platform !== "win32") expect((await stat(headerFile)).mode & 0o777).toBe(0o600);

    await reloaded.save([
      { ...context7, headers: {} },
      { ...sentry, headers: {} },
    ]);
    expect(await readdir(dirname(headerFile))).toEqual([]);
    await signInBroker.stop();
  });

  it("without the bridge, gives sign-in servers the saved token as a header", () => {
    const server = {
      name: "local",
      enabled: true,
      transport: "http" as const,
      url: "http://localhost:3000/mcp",
      headers: { authorization: "Bearer old", "X-Team": "a" },
      oauth: true,
    };
    expect(mcpLaunchSpec(server, { accessToken: "fresh" })).toEqual({
      transport: "http",
      name: "local",
      url: server.url,
      headers: { "X-Team": "a", Authorization: "Bearer fresh" },
    });
    expect(mcpLaunchSpec({ ...server, headers: {} })).toEqual({
      transport: "http",
      name: "local",
      url: server.url,
      headers: {},
    });
    // Headers stay out of the process list, so the bridge is skipped without a header file.
    expect(mcpLaunchSpec(server, { connectTool: { command: "/z", script: "/c.js" } })).toMatchObject({
      transport: "http",
    });
  });

  it("refuses sign-in for servers that do not use it", async () => {
    const path = await storePath();
    const store = new McpServerStore({ path, signIns: new McpSignIns({ dir: join(dirname(path), "s") }) });
    await store.load();
    await store.save([github]);
    await expect(store.signIn("github")).rejects.toThrow("github does not use sign-in.");
    await expect(store.signIn("nope")).rejects.toThrow("There is no MCP server named nope.");
    await expect(new McpServerStore({ path }).signOut("github")).rejects.toThrow("Signing in is not available here.");
  });
  it("rejects duplicate and reserved names", () => {
    expect(McpServerList.safeParse([github, { ...github, name: "GitHub" }]).success).toBe(false);
    expect(McpServerList.safeParse([{ ...github, name: "zli-browser" }]).success).toBe(false);
    expect(McpServerList.safeParse([{ ...github, name: "has space" }]).success).toBe(false);
    expect(McpServerList.safeParse([{ ...github, env: { "BAD-NAME": "x" } }]).success).toBe(false);
  });

  it("accepts https addresses, and http only on this computer", () => {
    const remote = { name: "r", enabled: true, transport: "http", headers: {}, oauth: false };
    const ok = (url: string) => McpServerList.safeParse([{ ...remote, url }]).success;
    expect(ok("https://mcp.linear.app/mcp")).toBe(true);
    expect(ok("http://localhost:3000/mcp")).toBe(true);
    expect(ok("http://127.0.0.1:3845/mcp")).toBe(true);
    expect(ok("http://[::1]:8080/mcp")).toBe(true);
    expect(ok("http://mcp.example.com/mcp")).toBe(false);
    expect(ok("ftp://mcp.example.com")).toBe(false);
    expect(ok("https://user:pass@mcp.example.com")).toBe(false);
    expect(ok("https://mcp.example.com/a b")).toBe(false);
    expect(McpServerList.safeParse([{ ...remote, url: "https://x.dev", headers: { "Bad Name": "v" } }]).success).toBe(
      false,
    );
    expect(McpServerList.safeParse([{ ...remote, url: "https://x.dev", headers: { A: "line\nbreak" } }]).success).toBe(
      false,
    );
  });
});

describe("McpServerStore launch rules", () => {
  const connectTool = { command: "/apps/ZLI", script: "/apps/zli-connect.js" };

  it("hands each worktree's relay token to its agent only, never to a file in the shared folder", async () => {
    const path = await storePath();
    const relay = (worktreeId?: string) => ({
      name: "composio",
      enabled: true,
      transport: "http" as const,
      url: "http://127.0.0.1:4000/mcp",
      headers: { Authorization: `Bearer token-${worktreeId ?? "shared"}` },
      oauth: false,
    });
    const apps = { server: relay } as unknown as ConnectedApps;
    const store = new McpServerStore({ path, connectTool, apps, extraServers: () => [relay()] });
    await store.load();
    const specs = store.specs({ worktreeId: "wt-a" });
    const spec = specs.find((candidate) => candidate.name === "composio");
    expect(spec).toMatchObject({
      args: expect.arrayContaining(["--header-env", CONNECT_HEADERS_ENV]),
      env: { [CONNECT_HEADERS_ENV]: JSON.stringify({ Authorization: "Bearer token-wt-a" }) },
    });
    expect(JSON.stringify(spec)).not.toContain("--header-file");
    const bridgeDir = join(dirname(path), "mcp-headers");
    const files = await readdir(bridgeDir).catch(() => []);
    for (const file of files) expect(await readFile(join(bridgeDir, file), "utf8")).not.toContain("token-");

    const lifted = liftSecretEnv(specs);
    expect(lifted.env).toEqual({ [CONNECT_HEADERS_ENV]: JSON.stringify({ Authorization: "Bearer token-wt-a" }) });
    expect(JSON.stringify(lifted.specs)).not.toContain("token-wt-a");

    // An agent that keeps headers private gets the relay itself, with no process in between.
    const direct = store.specs({ worktreeId: "wt-a", appsDirect: true }).slice(0, 1);
    expect(direct).toEqual([
      {
        transport: "http",
        name: "composio",
        url: "http://127.0.0.1:4000/mcp",
        headers: { Authorization: "Bearer token-wt-a" },
      },
    ]);
    const filed = liftAppsHeader([
      { transport: "http", name: "zli", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer host" } },
      ...direct,
    ]);
    expect(filed.env).toEqual({ ZLI_MCP_HEADER_0: "Bearer token-wt-a" });
    expect(filed.specs.map((entry) => "headers" in entry && entry.headers.Authorization)).toEqual([
      "Bearer host",
      `\${ZLI_MCP_HEADER_0}`,
    ]);
    // Without a worktree there is no token of its own to hand over.
    expect(store.specs({ appsDirect: true })[0]).toHaveProperty("command");
  });

  it("keeps the bridge for connected apps with turned-off tools, which only it hides", async () => {
    const relay = () => ({
      name: "composio",
      enabled: true,
      transport: "http" as const,
      url: "http://127.0.0.1:4000/mcp",
      headers: { Authorization: "Bearer t" },
      oauth: false,
      disabledTools: ["COMPOSIO_REMOTE_BASH_TOOL"],
    });
    const apps = { server: relay } as unknown as ConnectedApps;
    const store = new McpServerStore({ path: await storePath(), connectTool, apps, extraServers: () => [relay()] });
    await store.load();
    expect(store.specs({ worktreeId: "wt-a", appsDirect: true })[0]).toHaveProperty("command");
  });

  it("moves HTTP header values out of settings files and leaves references to the environment", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Droid expands this reference itself, so the file holds it literally.
    const reference = "${ZLI_MCP_HEADER_0}";
    const auth = { Authorization: "Bearer host-token" };
    const lifted = liftHeaderEnv([
      { transport: "http", name: "zli-browser", url: "http://127.0.0.1:1/mcp/zli-browser/x", headers: auth },
      { transport: "http", name: "zli", url: "http://127.0.0.1:1/mcp/zli/x", headers: auth },
      { name: "local", command: "node", args: [], env: {} },
    ]);
    expect(lifted.env).toEqual({ ZLI_MCP_HEADER_0: "Bearer host-token" });
    expect(lifted.specs.map((spec) => ("headers" in spec ? spec.headers : undefined))).toEqual([
      { Authorization: reference },
      { Authorization: reference },
      undefined,
    ]);
    expect(JSON.stringify(lifted.specs)).not.toContain("host-token");
  });

  it("moves sign-in grants out of settings files and into the agent's environment", () => {
    const lifted = liftSecretEnv([
      {
        name: "sentry",
        command: "/apps/ZLI",
        args: ["/apps/zli-connect.js", "mcp", "--token-env", "ZLI_CONNECT_SIGN_IN_abc"],
        env: { ELECTRON_RUN_AS_NODE: "1", ZLI_CONNECT_SIGN_IN_abc: '{"url":"http://127.0.0.1:1/sign-in","token":"k"}' },
      },
    ]);
    expect(lifted.env).toEqual({ ZLI_CONNECT_SIGN_IN_abc: '{"url":"http://127.0.0.1:1/sign-in","token":"k"}' });
    expect(lifted.specs[0]).toMatchObject({ env: { ELECTRON_RUN_AS_NODE: "1" } });
    expect(JSON.stringify(lifted.specs)).not.toContain('"token":"k"');
  });

  it("keeps the new fields out of saved servers that do not use them", async () => {
    const path = await storePath();
    const store = new McpServerStore({ path });
    await store.load();
    await store.save([github]);
    expect(JSON.parse(await readFile(path, "utf8")).servers).toEqual([github]);
  });

  it("runs local servers with turned-off tools through the bridge, from private files", async () => {
    const path = await storePath();
    const store = new McpServerStore({ toolLoading: "upfront", path, connectTool });
    await store.load();
    const quiet = { ...github, disabledTools: ["delete_repo"] };
    await store.save([quiet]);
    const specFile = store.specFile("github");
    const toolsFile = store.hideToolsFile("github");
    expect(store.specs()).toEqual([
      {
        name: "github",
        command: "/apps/ZLI",
        args: ["/apps/zli-connect.js", "stdio", "--name", "github", "--spec-file", specFile, "--hide-tools", toolsFile],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      },
    ]);
    expect(JSON.parse(await readFile(specFile, "utf8"))).toEqual({
      command: "npx",
      args: ["-y", "gh-mcp"],
      env: { TOKEN: "t" },
    });
    expect(JSON.parse(await readFile(toolsFile, "utf8"))).toEqual(["delete_repo"]);
    if (process.platform !== "win32") {
      expect((await stat(specFile)).mode & 0o777).toBe(0o600);
      expect((await stat(toolsFile)).mode & 0o777).toBe(0o600);
    }
    expect(store.list().servers).toEqual([quiet]);

    // Without the bridge the server still starts; the tools just stay visible.
    expect(mcpLaunchSpec(quiet)).toEqual({
      name: "github",
      command: "npx",
      args: ["-y", "gh-mcp"],
      env: { TOKEN: "t" },
    });

    await store.save([github]);
    expect(await readdir(dirname(specFile))).toEqual([]);
  });

  it("hides tools of remote servers in the bridge too", () => {
    const remote = {
      name: "linear",
      enabled: true,
      transport: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: {},
      oauth: false,
      disabledTools: ["delete"],
    };
    expect(mcpLaunchSpec(remote, { connectTool, hideToolsFile: "/d/linear.hidden-tools.json" })).toEqual({
      name: "linear",
      command: "/apps/ZLI",
      args: [
        "/apps/zli-connect.js",
        "mcp",
        "--name",
        "linear",
        "--url",
        remote.url,
        "--hide-tools",
        "/d/linear.hidden-tools.json",
      ],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    // A remote server with nothing to hide, no headers, and no sign-in goes to agents as a plain URL.
    expect(mcpLaunchSpec({ ...remote, disabledTools: [] }, { connectTool })).toEqual({
      transport: "http",
      name: "linear",
      url: remote.url,
      headers: {},
    });
  });

  it("gives servers limited to projects only to agents in those projects", async () => {
    const path = await storePath();
    const store = new McpServerStore({
      toolLoading: "upfront",
      path,
      extraServers: () => [{ ...linear, name: "plugin", enabled: true, projects: ["/elsewhere"] }],
    });
    await store.load();
    const scoped = { ...github, projects: ["/work/app", "C:\\Work\\Site"] };
    await store.save([scoped]);
    const names = (projectPath?: string) => store.specs(projectPath ? { projectPath } : {}).map((spec) => spec.name);
    expect(names()).toEqual(["plugin"]);
    expect(names("/work/app/")).toEqual(["github", "plugin"]);
    expect(names("/work/other")).toEqual(["plugin"]);
  });

  it("matches project paths the way the system does", () => {
    const scoped = { ...github, projects: ["C:\\Work\\Site\\", "/srv/app"] };
    expect(serverInProject(scoped, "c:/work/site", "win32")).toBe(true);
    expect(serverInProject(scoped, "/srv/app/", "linux")).toBe(true);
    expect(serverInProject(scoped, "/SRV/app", "linux")).toBe(false);
    expect(serverInProject(github, undefined, "linux")).toBe(true);
    expect(serverInProject({ ...github, projects: [] }, undefined, "linux")).toBe(true);
    expect(projectPathKey("C:\\", "win32")).toBe("c:\\");
  });

  it("checks project paths and turned-off tool names", () => {
    expect(McpServerList.safeParse([{ ...github, projects: ["relative/path"] }]).success).toBe(false);
    expect(McpServerList.safeParse([{ ...github, projects: ["D:\\code"] }]).success).toBe(true);
    expect(McpServerList.safeParse([{ ...github, disabledTools: [""] }]).success).toBe(false);
    expect(
      McpServerList.safeParse([{ ...github, disabledTools: Array.from({ length: 201 }, (_, i) => `t${i}`) }]).success,
    ).toBe(false);
  });
});

describe("McpServerStore connection tests", () => {
  it("tests the person's and plugins' servers, keeps the results, and forgets them when settings change", async () => {
    const path = await storePath();
    const probed: string[] = [];
    const probe: McpProbe = async (server) => {
      probed.push(server.name);
      return server.name === "github"
        ? { ok: true, tools: [{ name: "search" }, { name: "delete_repo", description: "Deletes a repo" }] }
        : {
            ok: false,
            tools: [],
            problem: "ZLI could not start docs-mcp. Check that docs-mcp is installed and on your PATH, then try again.",
          };
    };
    const store = new McpServerStore({
      path,
      probe,
      now: () => Date.parse("2025-03-01T10:00:00.000Z"),
      extraServers: () => [{ name: "docs", enabled: true, command: "docs-mcp", args: [], env: {} }],
    });
    await store.load();
    await store.save([{ ...github, disabledTools: ["delete_repo"] }]);

    expect(await store.test("GitHub")).toEqual({
      name: "github",
      ok: true,
      tools: [{ name: "search" }, { name: "delete_repo", description: "Deletes a repo" }],
      testedAt: "2025-03-01T10:00:00.000Z",
    });
    expect((await store.test("docs")).ok).toBe(false);
    expect(probed).toEqual(["github", "docs"]);
    expect(store.list().health).toEqual([
      { name: "github", ok: true, toolCount: 2, testedAt: "2025-03-01T10:00:00.000Z" },
      {
        name: "docs",
        ok: false,
        toolCount: 0,
        problem: "ZLI could not start docs-mcp. Check that docs-mcp is installed and on your PATH, then try again.",
        testedAt: "2025-03-01T10:00:00.000Z",
      },
    ]);

    await store.save([{ ...github, disabledTools: ["delete_repo"] }]);
    expect(store.list().health.map((entry) => entry.name)).toEqual(["github", "docs"]);
    await store.save([{ ...github, enabled: false, projects: ["/work/app"] }]);
    expect(store.list().health.map((entry) => entry.name)).toEqual(["github", "docs"]);
    await store.save([{ ...github, env: { TOKEN: "other" } }]);
    expect(store.list().health.map((entry) => entry.name)).toEqual(["docs"]);
    await expect(store.test("nope")).rejects.toThrow(McpRequestError);
  });

  it("hands sign-in servers the saved login and reports when it is needed", async () => {
    const path = await storePath();
    const signIns = new McpSignIns({ dir: join(dirname(path), "mcp-sign-in") });
    let token: string | undefined = "not called";
    const store = new McpServerStore({
      path,
      signIns,
      probe: async (_server, options) => {
        token = await options?.getToken?.(false);
        return { ok: false, tools: [], needsSignIn: true, problem: "Sign in to sentry first." };
      },
    });
    await store.load();
    await store.save([
      { name: "sentry", enabled: true, transport: "http", url: "https://mcp.sentry.dev/mcp", headers: {}, oauth: true },
    ]);
    const result = await store.test("sentry");
    expect(token).toBeUndefined();
    expect(result).toMatchObject({ ok: false, needsSignIn: true, problem: "Sign in to sentry first." });
    expect(store.list().health[0]).toMatchObject({ name: "sentry", needsSignIn: true, toolCount: 0 });
  });
});

describe("McpServerStore import", () => {
  it("offers servers from other apps and marks the ones ZLI already has", async () => {
    const path = await storePath();
    const home = dirname(path);
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: { github: { command: "npx", args: [] }, fetch: { command: "uvx", args: ["mcp-server-fetch"] } },
      }),
      "utf8",
    );
    const store = new McpServerStore({ path, importFrom: { home, platform: "linux", env: {} } });
    await store.load();
    await store.save([github]);
    const result = await store.scanImports();
    expect(result.problems).toEqual([]);
    expect(result.found.map((entry) => [entry.server.name, entry.exists])).toEqual([
      ["github", true],
      ["fetch", false],
    ]);
  });

  it("hands agents only the connected apps' server when tools load on demand, and finds the rest through the gateway", async () => {
    const path = await storePath();
    const store = new McpServerStore({ path });
    await store.load();
    expect(store.list().toolLoading).toBe("on-demand");
    await store.save([github, linear]);
    expect(store.specs()).toEqual([]);

    await store.setToolLoading("upfront");
    expect(store.specs().map((spec) => spec.name)).toEqual(["github"]);
    const reloaded = new McpServerStore({ path });
    await reloaded.load();
    expect(reloaded.toolLoading()).toBe("upfront");
  });
});
