import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import {
  ACP_REGISTRY_URL,
  AcpRegistryAgent,
  type AcpRegistryListResult,
  type BuiltInProviderKind,
} from "@zli-v2/contracts";

import { writeFileAtomic } from "../browser-tool/browserTool.js";

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 60 * 60 * 1_000; // 1 hour
const FETCH_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** Maps official ACP Registry IDs to ZLI's built-in providers when they represent the same agent. */
const BUILT_IN_REGISTRY_IDS: Readonly<Record<string, BuiltInProviderKind>> = {
  "claude-acp": "claude-code",
  "claude-code-acp": "claude-code",
  "codex-acp": "codex",
  cursor: "cursor-agent",
  "factory-droid": "droid",
  droid: "droid",
  opencode: "opencode",
  gemini: "gemini",
  "github-copilot": "copilot",
  "github-copilot-cli": "copilot",
  copilot: "copilot",
  kimi: "kimi",
  "kimi-cli": "kimi",
  "kimi-code": "kimi",
  "qwen-code": "qwen",
  qwen: "qwen",
  goose: "goose",
  grok: "grok",
  "grok-build": "grok",
  devin: "devin",
  "antigravity-acp": "antigravity",
  antigravity: "antigravity",
  "mistral-vibe": "vibe",
  vibe: "vibe",
};

type CachedRegistry = {
  fetchedAt: string;
  agents: AcpRegistryAgent[];
};

export type ResolvedAcpLaunch = {
  command: string;
  args: string[];
  env?: Record<string, string>;
};

export function registryPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  const os =
    platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : undefined;
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : undefined;
  return os && cpu ? `${os}-${cpu}` : undefined;
}

export function parseRegistryAgents(raw: unknown): AcpRegistryAgent[] {
  if (!raw || typeof raw !== "object") return [];
  const agents = (raw as { agents?: unknown }).agents;
  if (!Array.isArray(agents)) return [];
  const parsed: AcpRegistryAgent[] = [];
  for (const item of agents) {
    const result = AcpRegistryAgent.safeParse(item);
    if (!result.success) continue;
    const builtInProvider = BUILT_IN_REGISTRY_IDS[result.data.id];
    const icon = normalizeHttpUrl(result.data.icon, ACP_REGISTRY_URL);
    const { icon: _ignored, ...rest } = result.data;
    parsed.push({
      ...rest,
      ...(icon ? { icon } : {}),
      ...(builtInProvider ? { builtInProvider } : {}),
    });
  }
  return parsed;
}

export class AcpRegistryClient {
  private memoryCache: CachedRegistry | undefined;

  constructor(
    private readonly options: {
      cachePath: string;
      binsDir: string;
      registryUrl?: string;
      fetchImpl?: typeof fetch;
      platform?: NodeJS.Platform;
      arch?: string;
    },
  ) {}

  private get fetchFn(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  private get registryUrl(): string {
    return this.options.registryUrl ?? ACP_REGISTRY_URL;
  }

  async list(options: boolean | { refresh?: boolean } = {}): Promise<AcpRegistryListResult> {
    const refresh = typeof options === "boolean" ? options : Boolean(options.refresh);
    if (!refresh) {
      const fresh = await this.readFreshCache();
      if (fresh) return { agents: fresh.agents, fetchedAt: fresh.fetchedAt, fromCache: true };
    }
    try {
      const response = await this.fetchFn(this.registryUrl, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`ACP Registry returned HTTP ${response.status}`);
      const json: unknown = await response.json();
      if (!json || typeof json !== "object" || !Array.isArray((json as { agents?: unknown }).agents)) {
        throw new Error("ACP Registry response did not contain an agents list.");
      }
      const agents = parseRegistryAgents(json);
      const fetchedAt = new Date().toISOString();
      const entry: CachedRegistry = { fetchedAt, agents };
      this.memoryCache = entry;
      await writeFileAtomic(this.options.cachePath, `${JSON.stringify(entry, null, 2)}\n`).catch(() => undefined);
      return { agents, fetchedAt, fromCache: false };
    } catch (error) {
      const fallback = await this.readDiskCache();
      const message = error instanceof Error ? error.message : String(error);
      if (fallback) {
        return {
          agents: fallback.agents,
          fetchedAt: fallback.fetchedAt,
          fromCache: true,
          error: `Showing cached registry (${message}).`,
        };
      }
      return { agents: [], error: `Could not reach ACP Registry: ${message}` };
    }
  }

  async resolveAndInstall(
    agentOrId: AcpRegistryAgent | string,
  ): Promise<{ agent: AcpRegistryAgent; launch: ResolvedAcpLaunch }> {
    let agent: AcpRegistryAgent;
    if (typeof agentOrId === "string") {
      const { agents, error } = await this.list();
      const found = agents.find((candidate) => candidate.id === agentOrId);
      if (!found) throw new Error(error ?? `ACP Registry agent "${agentOrId}" was not found.`);
      agent = found;
    } else {
      agent = agentOrId;
    }
    const launch = await this.resolveLaunch(agent);
    return { agent, launch };
  }

  private async resolveLaunch(agent: AcpRegistryAgent): Promise<ResolvedAcpLaunch> {
    const platform = this.options.platform ?? process.platform;
    const arch = this.options.arch ?? process.arch;
    const targetKey = registryPlatformKey(platform, arch);
    const binaryTarget = targetKey ? agent.distribution.binary?.[targetKey] : undefined;

    if (binaryTarget) {
      const command = await this.installBinary(agent, binaryTarget, platform);
      return {
        command,
        args: [...(binaryTarget.args ?? [])],
        ...(binaryTarget.env && Object.keys(binaryTarget.env).length > 0 ? { env: { ...binaryTarget.env } } : {}),
      };
    }

    if (agent.distribution.npx) {
      const npx = agent.distribution.npx;
      return {
        command: platform === "win32" ? "npx.cmd" : "npx",
        args: ["-y", npx.package, ...(npx.args ?? [])],
        ...(npx.env && Object.keys(npx.env).length > 0 ? { env: { ...npx.env } } : {}),
      };
    }

    if (agent.distribution.uvx) {
      const uvx = agent.distribution.uvx;
      return {
        command: "uvx",
        args: [uvx.package, ...(uvx.args ?? [])],
        ...(uvx.env && Object.keys(uvx.env).length > 0 ? { env: { ...uvx.env } } : {}),
      };
    }

    throw new Error(`${agent.name} has no supported distribution for ${targetKey ?? `${platform}-${arch}`}.`);
  }

  private async installBinary(
    agent: AcpRegistryAgent,
    target: { archive: string; cmd: string; sha256?: string | undefined },
    platform: NodeJS.Platform,
  ): Promise<string> {
    const safeId = agent.id.replace(/[^a-z0-9._-]/giu, "_");
    const safeVersion = (agent.version ?? "latest").replace(/[^a-z0-9._-]/giu, "_");
    const installDir = join(this.options.binsDir, safeId, safeVersion);
    const resolvedInstallDir = resolve(installDir);
    const expectedCmd = resolve(resolvedInstallDir, target.cmd);
    const rel = relative(resolvedInstallDir, expectedCmd);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Invalid binary command path for ${agent.name}.`);
    }

    const expectedMeta = {
      archive: target.archive,
      cmd: target.cmd,
      sha256: target.sha256?.toLowerCase() ?? null,
    };

    // Reuse already completed install only when the binary exists and its metadata matches.
    if ((await fileExists(expectedCmd)) && (await matchesInstallMeta(installDir, expectedMeta))) {
      return expectedCmd;
    }

    await mkdir(dirname(installDir), { recursive: true });
    const stagingDir = join(this.options.binsDir, `.staging-${safeId}-${randomUUID()}`);
    await mkdir(stagingDir, { recursive: true });
    try {
      const response = await this.fetchFn(target.archive, {
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Failed to download ${agent.name} (HTTP ${response.status}).`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (target.sha256) {
        const actual = createHash("sha256").update(bytes).digest("hex").toLowerCase();
        if (actual !== target.sha256.toLowerCase()) {
          throw new Error(`Checksum mismatch downloading ${agent.name}.`);
        }
      }

      const stagedCmd = resolve(stagingDir, rel);
      const urlPath = new URL(target.archive).pathname;
      const lower = urlPath.toLowerCase();
      const archiveName = basename(urlPath) || "download";

      if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
        const archivePath = join(stagingDir, archiveName);
        await writeFile(archivePath, bytes);
        await execFileAsync("tar", ["-xzf", archivePath, "-C", stagingDir], { timeout: 60_000 });
        await rm(archivePath, { force: true }).catch(() => undefined);
      } else if (lower.endsWith(".zip")) {
        const archivePath = join(stagingDir, archiveName);
        await writeFile(archivePath, bytes);
        if (platform === "win32") {
          await execFileAsync("tar", ["-xf", archivePath, "-C", stagingDir], { timeout: 60_000 }).catch(() =>
            execFileAsync(
              "powershell.exe",
              [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                `Expand-Archive -LiteralPath '${archivePath.replace(/'/gu, "''")}' -DestinationPath '${stagingDir.replace(/'/gu, "''")}' -Force`,
              ],
              { timeout: 60_000 },
            ),
          );
        } else {
          await execFileAsync("unzip", ["-o", archivePath, "-d", stagingDir], { timeout: 60_000 });
        }
        await rm(archivePath, { force: true }).catch(() => undefined);
      } else {
        await mkdir(dirname(stagedCmd), { recursive: true });
        await writeFile(stagedCmd, bytes);
      }

      if (!(await fileExists(stagedCmd))) {
        throw new Error(`Downloaded ${agent.name}, but expected binary "${target.cmd}" was not found.`);
      }
      if (platform !== "win32") {
        await chmod(stagedCmd, 0o755).catch(() => undefined);
      }
      await writeFile(join(stagingDir, ".install-meta.json"), `${JSON.stringify(expectedMeta, null, 2)}\n`, "utf8");

      await rm(installDir, { recursive: true, force: true });
      await rename(stagingDir, installDir);
      return expectedCmd;
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async readFreshCache(): Promise<CachedRegistry | undefined> {
    const cached = this.memoryCache ?? (await this.readDiskCache());
    if (!cached) return undefined;
    const age = Date.now() - Date.parse(cached.fetchedAt);
    if (Number.isFinite(age) && age >= 0 && age < CACHE_TTL_MS) {
      this.memoryCache = cached;
      return cached;
    }
    return undefined;
  }

  private async readDiskCache(): Promise<CachedRegistry | undefined> {
    try {
      const raw = JSON.parse(await readFile(this.options.cachePath, "utf8")) as unknown;
      if (!raw || typeof raw !== "object") return undefined;
      const fetchedAt = (raw as { fetchedAt?: unknown }).fetchedAt;
      if (typeof fetchedAt !== "string") return undefined;
      const agents = parseRegistryAgents(raw);
      return { fetchedAt, agents };
    } catch {
      return undefined;
    }
  }
}

function normalizeHttpUrl(raw: string | undefined, base: string): string | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim(), base);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

async function matchesInstallMeta(
  installDir: string,
  expected: { archive: string; cmd: string; sha256: string | null },
): Promise<boolean> {
  try {
    const raw = JSON.parse(await readFile(join(installDir, ".install-meta.json"), "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return false;
    const record = raw as { archive?: unknown; cmd?: unknown; sha256?: unknown };
    return record.archive === expected.archive && record.cmd === expected.cmd && record.sha256 === expected.sha256;
  } catch {
    return false;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
