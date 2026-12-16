import { NodeRelay } from "./NodeRelay.js";

const port = Number(process.env.RELAY_PORT ?? "8787");
const host = process.env.RELAY_HOST ?? "127.0.0.1";
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("RELAY_PORT must be a port number.");

const relay = new NodeRelay({ host, port, trustProxy: process.env.RELAY_TRUST_PROXY === "1" });
await relay.start();
console.log(`ZLI relay listening on ${host}:${port}`);

const stop = () => void relay.stop().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
