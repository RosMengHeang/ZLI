import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Decides which CI jobs a pull request needs, from its changed files. Everything that is not a pull request (the
 * release gate) runs all of them, and so does a changed file this cannot place in one workspace package.
 *
 *   run         false when only Markdown or the phone app changed
 *   build       false when nothing that goes into the desktop app changed, so the Electron journey is skipped
 *   mac         macOS jobs run with the ci:mac label or when files that change the macOS build change
 *   dependencies  whether what is installed can change, so a known vulnerability fails the pull request
 *   unit_paths  the folders whose unit tests can be affected, or empty for all of them
 *   unit_matrix the runners the unit tests need
 */

/** Files this workflow is triggered by, minus Markdown and the phone app, which nothing here builds. */
const TRIGGERS = /^(v2\/|package\.json$|\.github\/workflows\/v2-desktop\.yml$)/;
const IGNORED = /\.md$|^v2\/apps\/mobile\//;
/** Dependencies, patches, packaging config, and the workflow change what the macOS app is made of. */
const MAC_INPUTS =
  /^(v2\/pnpm-lock\.yaml|v2\/package\.json|package\.json|v2\/patches\/|v2\/scripts\/host\/|v2\/apps\/desktop\/(package\.json|electron-builder|build\/|scripts\/)|\.github\/workflows\/v2-desktop\.yml)/;
/** What decides which packages are installed. */
const DEPENDENCIES = /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/;
/** The packages the desktop app is bundled from. What they depend on reaches them as a dependent. */
const APP = ["apps/desktop", "apps/server", "apps/web"];
/** Tests about the whole repository, which read files from every package. */
const REPO_TESTS = ["tests/", "scripts/"];

/** The workspace packages by folder, each with the folders of the packages it depends on. */
export function readPackages(root) {
  const manifests = new Map();
  for (const group of ["apps", "packages"])
    for (const name of readdirSync(path.join(root, group))) {
      const file = path.join(root, group, name, "package.json");
      if (existsSync(file)) manifests.set(`${group}/${name}`, JSON.parse(readFileSync(file, "utf8")));
    }
  const folderOf = new Map([...manifests].map(([folder, manifest]) => [manifest.name, folder]));
  return new Map(
    [...manifests].map(([folder, manifest]) => [
      folder,
      Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies })
        .map((name) => folderOf.get(name))
        .filter((dependency) => dependency !== undefined),
    ]),
  );
}

/** The changed packages and everything that depends on them, or undefined when a file belongs to none. */
function affectedPackages(files, packages) {
  const affected = new Set();
  for (const file of files) {
    const [, group, name, ...rest] = file.split("/");
    const folder = `${group}/${name}`;
    // A manifest can change what other packages resolve to.
    if (!file.startsWith("v2/") || !packages.has(folder) || rest.join("/") === "package.json") return undefined;
    affected.add(folder);
  }
  // Adding to a set while walking it visits the new entries too, so this reaches dependents of dependents.
  for (const folder of affected)
    for (const [dependent, dependencies] of packages) if (dependencies.includes(folder)) affected.add(dependent);
  return affected;
}

export function decide({ pullRequest, files, macLabel, packages }) {
  const changed = files.filter((file) => TRIGGERS.test(file) && !file.endsWith(".md"));
  const relevant = changed.filter((file) => !IGNORED.test(file));
  const affected = pullRequest ? affectedPackages(changed, packages) : undefined;
  const reachesApp = !affected || APP.some((folder) => affected.has(folder));
  // Unit test files outside the Electron journey need only the checks and unit tests.
  const onlyUnitTests = relevant.every(
    (file) => /\.test\.(ts|tsx|mts)$/.test(file) && !file.startsWith("v2/tests/e2e/"),
  );

  const mac = !pullRequest || macLabel || relevant.some((file) => MAC_INPUTS.test(file));
  // Windows starts processes slowest. Two runners share its tests, unless the server's or the web app's are left out.
  const windows = !affected || (affected.has("apps/server") && affected.has("apps/web")) ? 2 : 1;
  const runners = [
    { os: "ubuntu-24.04", shard: 1, total: 1 },
    ...Array.from({ length: windows }, (_, index) => ({ os: "windows-latest", shard: index + 1, total: windows })),
    ...(mac ? [{ os: "macos-latest", shard: 1, total: 1 }] : []),
  ];
  return {
    run: !pullRequest || relevant.length > 0,
    build: !pullRequest || (reachesApp && !onlyUnitTests),
    mac,
    dependencies: !pullRequest || files.some((file) => DEPENDENCIES.test(file)),
    unit_paths: affected ? [...[...affected].sort().map((folder) => `${folder}/`), ...REPO_TESTS].join(" ") : "",
    unit_matrix: JSON.stringify(runners),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Changed files come NUL-separated on stdin (`git diff -z`), so no name is quoted.
  const files = process.env.EVENT === "pull_request" ? readFileSync(0, "utf8").split("\0").filter(Boolean) : [];
  console.log(`Changed files:\n${files.join("\n")}\n`);
  const outputs = decide({
    pullRequest: process.env.EVENT === "pull_request",
    files,
    macLabel: process.env.HAS_MAC_LABEL === "true",
    packages: readPackages(path.join(path.dirname(fileURLToPath(import.meta.url)), "../..")),
  });
  for (const [name, value] of Object.entries(outputs)) {
    console.log(`${name}=${value}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}
