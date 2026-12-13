import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { SshHostAlias, type SshDiscoveredHost } from "@zli-v2/contracts";

/**
 * Reads named Host blocks from ~/.ssh/config so guided SSH setup can offer existing hosts without the person
 * retyping them. Wildcard blocks (Host *, Host *.prod), negated patterns, and invalid aliases are skipped.
 * Read-only: ~/.ssh/config is never modified.
 */
export function parseSshConfigHosts(text: string): SshDiscoveredHost[] {
  const results: SshDiscoveredHost[] = [];
  const seen = new Set<string>();
  let current: SshDiscoveredHost[] = [];

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, "").trim();
    if (!line) continue;
    const match = /^([A-Za-z0-9_-]+)(?:\s*=\s*|\s+)(.+)$/u.exec(line);
    if (!match) continue;
    const key = match[1]?.toLowerCase();
    const value = match[2]?.trim() ?? "";

    if (key === "host") {
      current = [];
      for (const token of value.split(/\s+/u)) {
        if (!token || token.includes("*") || token.includes("?") || token.startsWith("!")) continue;
        const parsed = SshHostAlias.safeParse(token);
        if (!parsed.success || seen.has(parsed.data)) continue;
        seen.add(parsed.data);
        const entry: SshDiscoveredHost = { alias: parsed.data };
        results.push(entry);
        current.push(entry);
      }
      continue;
    }

    if (key === "match") {
      current = [];
      continue;
    }

    if (current.length === 0) continue;
    if (key === "hostname") {
      for (const entry of current) entry.hostName ??= value;
    } else if (key === "user") {
      for (const entry of current) entry.user ??= value;
    } else if (key === "port") {
      const port = Number(value);
      if (Number.isInteger(port) && port >= 1 && port <= 65_535) {
        for (const entry of current) entry.port ??= port;
      }
    }
  }

  return results;
}

export async function discoverSshConfigHosts(sshDir: string): Promise<SshDiscoveredHost[]> {
  try {
    const content = await readFile(join(sshDir, "config"), "utf8");
    return parseSshConfigHosts(content);
  } catch {
    return [];
  }
}
