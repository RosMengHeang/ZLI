// Raises the app version by one patch step (0.1.1 → 0.1.2) and sends it over the air to installed builds
// and to Expo Go. The version is left out of the runtime fingerprint, so the update still reaches the
// builds already installed, and Settings → About shows the new number once it is applied.
// Run from apps/mobile, signed in to Expo: node scripts/release.mjs "What changed"
// It is not a package.json script on purpose: scripts there count toward the fingerprint, and adding one
// would cut installed builds off from updates.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const message = process.argv.slice(2).join(" ").trim();
if (!message) {
  console.error('Say what changed: node scripts/release.mjs "What changed"');
  process.exit(1);
}

const appJsonPath = join(dirname(fileURLToPath(import.meta.url)), "../app.json");
const appJson = readFileSync(appJsonPath, "utf8");
const [major, minor, patch] = JSON.parse(appJson).expo.version.split(".").map(Number);
const version = `${major}.${minor}.${patch + 1}`;
writeFileSync(appJsonPath, appJson.replace(/"version": "[^"]*"/, `"version": "${version}"`));
console.log(`Version ${version}`);

// Windows only finds npx through a shell, which splits on spaces, so each argument goes in quotes.
const update = (channel, env) =>
  execFileSync(
    "npx",
    ["eas-cli", "update", "--channel", channel, "--environment", "preview", "--message", `${version}: ${message}`].map(
      (arg) => JSON.stringify(arg),
    ),
    { stdio: "inherit", shell: true, env: { ...process.env, ...env } },
  );

update("preview", {});
update("expo-go", { ZLI_EXPO_GO: "1" });
console.log(`Published ${version}. Commit app.json so the next release counts up from it.`);
