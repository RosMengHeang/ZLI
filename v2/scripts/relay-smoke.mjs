import { fileURLToPath } from "node:url";
import { runnerImport } from "vite";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== "--public")) {
  console.error("Usage: node scripts/relay-smoke.mjs [--public]");
  process.exitCode = 2;
} else {
  const watchdog = setTimeout(() => {
    console.error(JSON.stringify({ ok: false, failedAt: "deadline" }));
    process.exit(1);
  }, 60_000);
  try {
    const entry = fileURLToPath(new URL("./relay-smoke.ts", import.meta.url));
    const { module } = await runnerImport(entry, { configFile: false, envFile: false, logLevel: "silent" });
    const result = await module.relaySmoke(args[0] === "--public");
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    else if (result.certificateAlert) process.exitCode = 3;
  } catch {
    console.error(JSON.stringify({ ok: false, failedAt: "runner" }));
    process.exitCode = 1;
  } finally {
    watchdog.unref();
  }
}
