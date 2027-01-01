import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";

/**
 * Rewrites slow-tests.json from the Windows jobs of finished "ZLI V2 desktop" runs, the middle time of each file
 * when several runs are given. Run it when one shard takes much longer than the others:
 *
 *   node scripts/ci/update-slow-tests.mjs <run id> [<run id> ...]
 */

/** Files faster than this are left out, and count as a normal one in shards.mjs. */
const SLOW = { unit: 2.5, e2e: 7 };
/** Where the names in the table start. A run can be older than a deleted test. */
const FOLDER = { unit: "../../", e2e: "../../tests/e2e/" };
const UNIT = { ms: 0.001, s: 1, m: 60 };
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

const gh = async (path) =>
  (await promisify(execFile)("gh", ["api", "--allow-escape-sequences", path], { maxBuffer: 1 << 28 })).stdout;
const median = (times) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)];

/** The seconds each test file took in one job's log. A retried app test counts both tries: both took the time. */
export function readTimes(log) {
  const times = { unit: {}, e2e: {} };
  for (const raw of log.replace(ANSI, "").split(/\r?\n/)) {
    const line = raw.replace(/^\uFEFF?\d{4}-\S+Z ?/, "");
    const unit = /^\s*[✓❯]\s+(?:\|?\w+\|?\s+)?(\S+\.test\.tsx?) \(\d+ tests?.*?\)\s+(\d+)ms/.exec(line);
    if (unit) times.unit[unit[1]] = Number(unit[2]) / 1000;
    const app = /^\s+(?:✓|✘|ok|x)\s+\d+ .*?tests[\\/]e2e[\\/](\S+?\.spec\.ts):\d+:\d+ .*\(([\d.]+)(ms|s|m)\)\s*$/.exec(
      line,
    );
    if (app) {
      const file = app[1].replaceAll("\\", "/");
      times.e2e[file] = (times.e2e[file] ?? 0) + Number(app[2]) * UNIT[app[3]];
    }
  }
  return times;
}

if (import.meta.main) {
  const runs = process.argv.slice(2);
  if (runs.length === 0) throw new Error("Give the id of at least one finished run.");
  const seen = { unit: {}, e2e: {} };
  const found = await Promise.all(
    runs.map(async (run) => {
      const { jobs } = JSON.parse(await gh(`repos/{owner}/{repo}/actions/runs/${run}/jobs?per_page=100`));
      const windows = jobs.filter(({ name }) => name.includes("windows-latest"));
      return Promise.all(
        windows.map(async (job) => {
          try {
            return readTimes(await gh(`repos/{owner}/{repo}/actions/jobs/${job.id}/logs`));
          } catch {
            console.warn(`No log for ${job.name} of run ${run}. GitHub may have dropped it.`);
            return { unit: {}, e2e: {} };
          }
        }),
      );
    }),
  );
  for (const times of found.flat())
    for (const kind of ["unit", "e2e"])
      for (const [file, seconds] of Object.entries(times[kind])) {
        seen[kind][file] ??= [];
        seen[kind][file].push(seconds);
      }
  const file = new URL("./slow-tests.json", import.meta.url);
  const table = JSON.parse(readFileSync(file, "utf8"));
  for (const kind of ["unit", "e2e"]) {
    if (Object.keys(seen[kind]).length === 0) continue; // These runs had no such job.
    table[kind] = Object.fromEntries(
      Object.entries(seen[kind])
        .map(([name, times]) => [name, median(times)])
        .filter(
          ([name, seconds]) => seconds >= SLOW[kind] && existsSync(new URL(`${FOLDER[kind]}${name}`, import.meta.url)),
        )
        .sort((a, b) => b[1] - a[1])
        .map(([name, seconds]) => [name, Math.round(seconds)]),
    );
  }
  writeFileSync(file, `${JSON.stringify(table, null, 2)}\n`);
  console.log(`${Object.keys(table.unit).length} slow unit files, ${Object.keys(table.e2e).length} slow app tests.`);
}
