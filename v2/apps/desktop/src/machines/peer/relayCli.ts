import { RelayServer } from "./RelayServer.js";

function parseArgs(argv: readonly string[]): { host: string; port: number } {
  let host = process.env.ZLI_RELAY_HOST ?? "127.0.0.1";
  let port = Number(process.env.ZLI_RELAY_PORT ?? "47325");
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--host" && next) {
      host = next;
      index += 1;
    } else if (arg === "--port" && next) {
      port = Number(next);
      index += 1;
    }
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Invalid relay port: ${port}`);
  }
  return { host, port };
}

async function main(): Promise<void> {
  const { host, port } = parseArgs(process.argv.slice(2));
  const server = new RelayServer({
    host,
    port,
    log: (message, detail) => {
      const suffix = detail ? ` ${JSON.stringify(detail)}` : "";
      process.stderr.write(`[zli-relay] ${message}${suffix}\n`);
    },
  });
  await server.start();
  process.stdout.write(`ZLI E2E relay listening on ${server.url(host)}\n`);
  process.stdout.write(`Health check: http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${server.port}/health\n`);

  const shutdown = () => {
    void server.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main().catch((error) => {
  process.stderr.write(`zli-relay failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
