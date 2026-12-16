import { NodeRelay } from "./NodeRelay.js";

const port = Number(process.env.RELAY_PORT ?? "8787");
const host = process.env.RELAY_HOST ?? "127.0.0.1";
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("RELAY_PORT must be a port number.");

/** A positive whole number from the environment, or nothing when it is unset, which keeps the default. */
function limitFrom(name: string): number | undefined {
  const text = process.env[name]?.trim();
  if (!text) return undefined;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number above 0.`);
  return value;
}

const maxSockets = limitFrom("RELAY_MAX_SOCKETS");
const maxSocketsPerAddress = limitFrom("RELAY_MAX_SOCKETS_PER_ADDRESS");
const upgradesPerMinute = limitFrom("RELAY_UPGRADES_PER_MINUTE");
const relay = new NodeRelay({
  host,
  port,
  trustProxy: process.env.RELAY_TRUST_PROXY === "1",
  ...(maxSockets ? { maxSockets } : {}),
  ...(maxSocketsPerAddress ? { maxSocketsPerAddress } : {}),
  ...(upgradesPerMinute ? { upgradesPerMinute } : {}),
});
await relay.start();
console.log(`ZLI relay listening on ${host}:${port}`);

setInterval(() => {
  const report = relay.takeMetrics();
  if (report.warnings.length) console.warn(JSON.stringify(report));
  else console.log(JSON.stringify(report));
}, 60_000).unref();

const stop = () => void relay.stop().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
