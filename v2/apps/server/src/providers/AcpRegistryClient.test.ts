import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AcpRegistryAgent } from "@zli-v2/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AcpRegistryClient, parseRegistryAgents, registryPlatformKey } from "./AcpRegistryClient.js";

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zli-acp-reg-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("registryPlatformKey", () => {
  it("maps supported OS and CPU combinations to ACP registry target keys", () => {
    expect(registryPlatformKey("darwin", "arm64")).toBe("darwin-aarch64");
    expect(registryPlatformKey("darwin", "x64")).toBe("darwin-x86_64");
    expect(registryPlatformKey("linux", "x64")).toBe("linux-x86_64");
    expect(registryPlatformKey("win32", "x64")).toBe("windows-x86_64");
    expect(registryPlatformKey("win32", "arm64")).toBe("windows-aarch64");
    expect(registryPlatformKey("linux", "ia32")).toBeUndefined();
    expect(registryPlatformKey("freebsd", "x64")).toBeUndefined();
  });
});

describe("parseRegistryAgents", () => {
  it("filters invalid entries and tags known built-in registry IDs", () => {
    const parsed = parseRegistryAgents({
      agents: [
        {
          id: "codex-acp",
          name: "Codex ACP",
          version: "1.0.0",
          distribution: { npx: { package: "@zed-industries/codex-acp" } },
        },
        {
          id: "my-custom-acp",
          name: "My Custom ACP",
          version: "0.2.0",
          distribution: { uvx: { package: "my-custom-acp", args: ["--stdio"] } },
        },
        { id: 123, broken: true },
      ],
    });
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.builtInProvider).toBe("codex");
    expect(parsed[1]?.builtInProvider).toBeUndefined();
  });
});

describe("AcpRegistryClient", () => {
  it("fetches, caches on disk and memory, and falls back to disk cache on failure", async () => {
    const dir = await makeTempDir();
    const cachePath = join(dir, "registry-cache.json");
    const binsDir = join(dir, "bins");
    const payload = {
      agents: [
        {
          id: "sample-agent",
          name: "Sample Agent",
          version: "1.2.3",
          distribution: { npx: { package: "sample-acp", args: ["--acp"] } },
        },
      ],
    };

    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const client = new AcpRegistryClient({ cachePath, binsDir, fetchImpl, platform: "win32" });

    const first = await client.list();
    expect(first.fromCache).toBe(false);
    expect(first.agents).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Subsequent call uses memory cache without refetching.
    const second = await client.list();
    expect(second.fromCache).toBe(true);
    expect(second.agents[0]?.id).toBe("sample-agent");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Refresh failure falls back to disk cache with an error note.
    fetchImpl.mockRejectedValueOnce(new Error("offline"));
    const fallback = await client.list({ refresh: true });
    expect(fallback.fromCache).toBe(true);
    expect(fallback.agents).toHaveLength(1);
    expect(fallback.error).toContain("offline");

    // main.ts asks for an agent by its id.
    expect((await client.resolveAndInstall("sample-agent")).launch).toEqual({
      command: "npx.cmd",
      args: ["-y", "sample-acp", "--acp"],
    });
  });

  it("returns an empty list with error when fetch fails and no cache exists", async () => {
    const dir = await makeTempDir();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("nope", { status: 503 }));
    const client = new AcpRegistryClient({
      cachePath: join(dir, "cache.json"),
      binsDir: join(dir, "bins"),
      fetchImpl,
    });
    const result = await client.list();
    expect(result.agents).toEqual([]);
    expect(result.error).toContain("HTTP 503");
  });

  it("resolves npx and uvx distributions with args and env", async () => {
    const dir = await makeTempDir();
    const client = new AcpRegistryClient({
      cachePath: join(dir, "cache.json"),
      binsDir: join(dir, "bins"),
      platform: "linux",
      arch: "x64",
    });

    const npxAgent: AcpRegistryAgent = {
      id: "npx-agent",
      name: "NPX Agent",
      distribution: { npx: { package: "@org/acp@latest", args: ["--stdio"], env: { FOO: "bar" } } },
    };
    const npxRes = await client.resolveAndInstall(npxAgent);
    expect(npxRes.launch).toEqual({
      command: "npx",
      args: ["-y", "@org/acp@latest", "--stdio"],
      env: { FOO: "bar" },
    });

    const uvxAgent: AcpRegistryAgent = {
      id: "uvx-agent",
      name: "UVX Agent",
      distribution: { uvx: { package: "org-acp", args: ["serve"] } },
    };
    const uvxRes = await client.resolveAndInstall(uvxAgent);
    expect(uvxRes.launch).toEqual({
      command: "uvx",
      args: ["org-acp", "serve"],
    });
  });

  it("downloads and verifies direct binary distributions, and rejects checksum or path traversal errors", async () => {
    const dir = await makeTempDir();
    const binsDir = join(dir, "bins");
    const binaryBytes = Buffer.from("#!/bin/sh\necho acp\n", "utf8");
    const sha256 = createHash("sha256").update(binaryBytes).digest("hex");

    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(binaryBytes, { status: 200 }));
    const client = new AcpRegistryClient({
      cachePath: join(dir, "cache.json"),
      binsDir,
      fetchImpl,
      platform: "linux",
      arch: "x64",
    });

    const validAgent: AcpRegistryAgent = {
      id: "bin-agent",
      name: "Bin Agent",
      version: "1.0",
      distribution: {
        binary: {
          "linux-x86_64": {
            archive: "https://example.com/downloads/bin-agent",
            cmd: "bin-agent",
            args: ["--acp"],
            sha256,
          },
        },
      },
    };

    const resolved = await client.resolveAndInstall(validAgent);
    expect(resolved.launch.args).toEqual(["--acp"]);
    expect(await readFile(resolved.launch.command, "utf8")).toBe(binaryBytes.toString("utf8"));
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Calling again reuses the cached binary without re-downloading.
    await client.resolveAndInstall(validAgent);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Updating the checksum invalidates the cached binary and re-downloads cleanly via staging.
    const updatedBytes = Buffer.from("#!/bin/sh\necho acp-v2\n", "utf8");
    const updatedSha = createHash("sha256").update(updatedBytes).digest("hex");
    fetchImpl.mockResolvedValueOnce(new Response(updatedBytes, { status: 200 }));
    const updatedAgent: AcpRegistryAgent = {
      ...validAgent,
      distribution: {
        binary: {
          "linux-x86_64": {
            archive: "https://example.com/downloads/bin-agent",
            cmd: "bin-agent",
            args: ["--acp"],
            sha256: updatedSha,
          },
        },
      },
    };
    const reResolved = await client.resolveAndInstall(updatedAgent);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await readFile(reResolved.launch.command, "utf8")).toBe(updatedBytes.toString("utf8"));

    // Checksum mismatch fails cleanly.
    const badShaAgent: AcpRegistryAgent = {
      ...validAgent,
      id: "bad-sha",
      distribution: {
        binary: {
          "linux-x86_64": {
            archive: "https://example.com/downloads/bad-sha",
            cmd: "bad-sha",
            sha256: "0".repeat(64),
          },
        },
      },
    };
    await expect(client.resolveAndInstall(badShaAgent)).rejects.toThrow("Checksum mismatch");

    // Path traversal (including prefix-matching sibling directory) is rejected.
    const evilAgent: AcpRegistryAgent = {
      ...validAgent,
      id: "evil-agent",
      version: "1.0",
      distribution: {
        binary: {
          "linux-x86_64": {
            archive: "https://example.com/downloads/evil",
            cmd: "../1.0-evil/bin",
          },
        },
      },
    };
    await expect(client.resolveAndInstall(evilAgent)).rejects.toThrow("Invalid binary command path");

    // Ensure disk cache file is not corrupted if untouched.
    await writeFile(join(dir, "cache.json"), "not-json", "utf8");
    expect((await client.list({ refresh: true })).agents).toEqual([]);
  });
});
