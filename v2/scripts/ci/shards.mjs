import { readdirSync, readFileSync } from "node:fs";

/**
 * How many seconds the slow test files take, import included. CI splits its shards by these, so no shard gets
 * most of the slow files. Files that are not listed count as a normal one, so a new file needs no entry here:
 * add one when a file takes several times longer than the rest.
 */
const seconds = JSON.parse(readFileSync(new URL("./slow-tests.json", import.meta.url), "utf8"));

/** What a file that is not listed takes, on average. */
const NORMAL = { unit: 0.75, e2e: 4.5 };

/**
 * @param {"unit" | "e2e"} kind
 * @param {string} file
 * @returns {number}
 */
export function secondsOf(kind, file) {
  return seconds[kind][file] ?? NORMAL[kind];
}

/**
 * The slowest files first, so a long one never starts last and leaves the other workers idle.
 * @param {"unit" | "e2e"} kind
 * @param {readonly string[]} files
 */
export function slowestFirst(kind, files) {
  return [...files].sort((a, b) => secondsOf(kind, b) - secondsOf(kind, a) || (a < b ? -1 : 1));
}

/**
 * Splits the files so every shard has about the same work. Each shard works out the same split by itself, so
 * each file runs in exactly one of them.
 * @param {"unit" | "e2e"} kind
 * @param {readonly string[]} files
 * @param {number} count
 * @returns {string[][]}
 */
export function splitShards(kind, files, count) {
  const shards = Array.from({ length: count }, () => ({ seconds: 0, files: /** @type {string[]} */ ([]) }));
  for (const file of slowestFirst(kind, files)) {
    const lightest = shards.reduce((least, shard) => (shard.seconds < least.seconds ? shard : least));
    lightest.seconds += secondsOf(kind, file);
    lightest.files.push(file);
  }
  return shards.map((shard) => shard.files);
}

/**
 * Every app test below `folder`, by its path from there. Nothing else runs these, so any name Playwright takes for a
 * test counts, in subfolders too.
 * @param {string | URL} folder
 * @returns {string[]}
 */
export function appTests(folder) {
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => /\.(spec|test)\.[cm]?[jt]sx?$/u.test(file));
}
