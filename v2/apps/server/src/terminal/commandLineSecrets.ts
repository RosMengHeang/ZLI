import { isHttpSpec, type McpServerSpec, type McpStdioServerSpec } from "../browser-tool/browserTool.js";
import type { StdioServerSpec } from "../mcp/bridge/stdioRelay.js";
import { type ConnectTool, liftSecretEnv } from "../mcp/McpServerStore.js";
import { MCP_HEADER_ENV_PREFIX, MCP_SPEC_ENV_PREFIX } from "./mcpEnvNames.js";

/** What ZLI's own servers are told: paths and ids that any local process can already see. */
const PLAIN_ENV: ReadonlySet<string> = new Set(["ELECTRON_RUN_AS_NODE", "ZLI_BROWSER_CONTROL_FILE", "ZLI_WORKTREE_ID"]);

/** Environment variables a server needs, by name, and headers by the variable that holds each value. */
export type EnvRefs = { vars: string[]; headers: Record<string, string> };

export type CommandLineServers = {
  specs: McpServerSpec[];
  refs: Map<string, EnvRefs>;
  env: Record<string, string>;
};

/**
 * MCP servers for a CLI that takes them on its command line, which every local process can read. Values move to the
 * agent's environment, and only variable names stay behind.
 *
 * A local server's own variables are not set on the agent under their real names: a server's PATH or NODE_OPTIONS
 * would then change the agent and everything it runs. ZLI's connect bridge reads them from one variable and starts
 * the server with them. Without the bridge there is no safe way to hand them over, so the server is left out.
 *
 * Goose gives every server its whole environment and has no way to name a header's variable. A server that needs
 * headers is left out, and once any server has values, the others start through the bridge too, which removes them.
 */
export function withoutCommandLineSecrets(
  all: readonly McpServerSpec[],
  { bridge, goose = false }: { bridge?: ConnectTool | undefined; goose?: boolean } = {},
): CommandLineServers {
  const isPlain = (spec: McpStdioServerSpec) => Object.keys(spec.env).every((name) => PLAIN_ENV.has(name));
  const shared = goose && all.some((spec) => !isHttpSpec(spec) && !isPlain(spec));
  const servers: CommandLineServers = { specs: [], refs: new Map(), env: {} };
  let count = 0;
  const hold = (prefix: string, value: string) => {
    const name = `${prefix}${count++}`;
    servers.env[name] = value;
    return name;
  };
  for (const original of all) {
    if (isHttpSpec(original)) {
      if (goose && Object.keys(original.headers).length > 0) continue;
      const headers = Object.fromEntries(
        Object.entries(original.headers).map(([header, value]) => [header, hold(MCP_HEADER_ENV_PREFIX, value)]),
      );
      servers.specs.push({ ...original, headers: {} });
      if (Object.keys(headers).length > 0) servers.refs.set(original.name, { vars: [], headers });
      continue;
    }
    // ZLI's bridge already reads its own grants from these names.
    const own = liftSecretEnv([original]);
    const spec = own.specs[0];
    if (!spec || isHttpSpec(spec)) continue;
    const vars = Object.keys(own.env);
    // ZLI's own servers run with the bridge's command and may see the rest.
    if (isPlain(spec) && !(shared && bridge && spec.command !== bridge.command)) {
      servers.specs.push(spec);
    } else if (bridge) {
      const start: StdioServerSpec = { command: spec.command, args: spec.args, env: spec.env };
      const variable = hold(MCP_SPEC_ENV_PREFIX, JSON.stringify(start));
      vars.push(variable);
      servers.specs.push({
        name: spec.name,
        command: bridge.command,
        args: [bridge.script, "stdio", "--name", spec.name, "--spec-env", variable],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      });
    } else continue;
    Object.assign(servers.env, own.env);
    if (vars.length > 0) servers.refs.set(spec.name, { vars, headers: {} });
  }
  return servers;
}
