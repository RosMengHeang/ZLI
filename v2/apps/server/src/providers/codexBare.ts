import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The per-thread settings that start a Codex chat with no tools to reach for. Codex merges these into the person's
 * config, so a server listed there is only gone when it is turned off by name. A config that names one in a way this
 * does not read refuses the chat, rather than start it with that server.
 */
export async function bareCodexConfig(codexHome: string, cwd: string): Promise<Record<string, unknown>> {
  const files = [join(codexHome, "config.toml"), join(cwd, ".codex", "config.toml")];
  const names = (await Promise.all(files.map(async (file) => serverNames(await readConfig(file))))).flat();
  return {
    "features.plugins": false,
    "features.apps": false,
    "features.shell_tool": false,
    web_search: "disabled",
    ...Object.fromEntries(names.map((name) => [`mcp_servers.${name}.enabled`, false])),
  };
}

async function readConfig(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function serverNames(config: string): string[] {
  const names = new Set<string>();
  for (const line of config.split(/\r?\n/u)) {
    if (!line.includes("mcp_servers") || /^\s*#/u.test(line)) continue;
    const name = /^\s*\[\s*mcp_servers\.(?:"([\w-]+)"|([\w-]+))\s*(?:\.[^\]]*)?\]/u.exec(line);
    const found = name?.[1] ?? name?.[2];
    if (!found) throw new Error("Codex cannot start without tools here: ZLI does not understand its config.toml.");
    names.add(found);
  }
  return [...names];
}
