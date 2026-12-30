import { createHash } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

import { isReservedSecret, parseZliConfig, SandboxSecretName, type SandboxSuggestion } from "@zli-v2/contracts";

const MAX_FILE_BYTES = 256 * 1024;
const ENV_EXAMPLES = [".env.example", ".env.sample", ".env.template", ".env.dist"];
const ENV_FILES = [".env.local", ".env"];
/** Read for what is in them. Every other file only has to be there. */
const READ = ["zli.json", "package.json", ...ENV_EXAMPLES, ...ENV_FILES];

export type ProjectFiles = { names: ReadonlySet<string>; text(name: string): string | undefined };

/** The top folder's file names, and the text of the few files that say how to set the project up. */
export async function readProjectFiles(folder: string): Promise<ProjectFiles> {
  const names = new Set(await readdir(folder).catch(() => []));
  const texts = new Map<string, string>();
  await Promise.all(
    READ.filter((name) => names.has(name)).map(async (name) => {
      const text = await readStart(join(folder, name)).catch(() => undefined);
      if (text !== undefined) texts.set(name, text);
    }),
  );
  return { names, text: (name) => texts.get(name) };
}

async function readStart(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(MAX_FILE_BYTES), 0, MAX_FILE_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await file.close();
  }
}

type Finding = { file: string; means: string; packages?: string[]; commands?: string[] };

/** Works out a setup from the project's own files. It only suggests: the person sees it before anything runs. */
export function suggestSetup(files: ProjectFiles): SandboxSuggestion {
  const own = ownCommands(files);
  const found = own.length > 0 ? [] : [nodeSetup(files), pythonSetup(files), ...otherSetups(files)];
  const findings = found.filter((entry): entry is Finding => entry !== undefined);
  const example = ENV_EXAMPLES.find((name) => files.text(name) !== undefined);
  const secrets = example ? wantedSecrets(files.text(example) ?? "") : [];
  const here = envValues(files);
  return {
    packages: [...new Set(findings.flatMap((entry) => entry.packages ?? []))],
    commands: findings.flatMap((entry) => entry.commands ?? []),
    secrets: secrets.map((name) => ({ name, inEnvFile: Boolean(here.get(name)) })),
    reasons: [
      ...(own.length > 0 ? [{ file: "zli.json", means: `Runs ${own.join(", then ")}`.slice(0, 300) }] : []),
      ...findings.map(({ file, means }) => ({ file, means })),
      ...(example && secrets.length > 0
        ? [{ file: example, means: secrets.length === 1 ? "Names 1 value" : `Names ${secrets.length} values` }]
        : []),
    ],
    ownSetup: own.length > 0,
  };
}

/** The setup commands of the project's own zli.json. */
export function ownCommands(files: ProjectFiles): string[] {
  const parsed = parseZliConfig(files.text("zli.json") ?? "{}");
  return parsed.ok ? (parsed.config.worktree?.setup ?? []) : [];
}

export const hashCommands = (commands: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify(commands)).digest("hex");

function nodeSetup(files: ProjectFiles): Finding | undefined {
  const manager = packageManager(files.text("package.json"));
  const install = (name: string, command: string, fallback: string): string[] => {
    const version = manager?.name === name ? manager.version : fallback;
    return [`command -v ${name} >/dev/null || npm install -g ${name}@${version}`, command];
  };
  if (files.names.has("pnpm-lock.yaml"))
    return {
      file: "pnpm-lock.yaml",
      means: "Installs with pnpm",
      commands: install("pnpm", "pnpm install --frozen-lockfile", "latest"),
    };
  if (files.names.has("yarn.lock"))
    // Yarn 2 and later live in the project and are started by Corepack, which Node.js 24 brings along.
    return manager?.name === "yarn" && !manager.version.startsWith("1.")
      ? { file: "yarn.lock", means: "Installs with Yarn", commands: ["corepack yarn install --immutable"] }
      : {
          file: "yarn.lock",
          means: "Installs with Yarn",
          commands: install("yarn", "yarn install --frozen-lockfile", "1"),
        };
  const bun = ["bun.lock", "bun.lockb"].find((name) => files.names.has(name));
  if (bun)
    return {
      file: bun,
      means: "Installs with Bun",
      commands: install("bun", "bun install --frozen-lockfile", "latest"),
    };
  const npm = ["package-lock.json", "npm-shrinkwrap.json"].find((name) => files.names.has(name));
  if (npm) return { file: npm, means: "Installs with npm", commands: ["npm ci"] };
  if (files.names.has("package.json"))
    return { file: "package.json", means: "Installs with npm, without a lockfile", commands: ["npm install"] };
  return undefined;
}

function packageManager(text: string | undefined): { name: string; version: string } | undefined {
  try {
    const { packageManager } = JSON.parse(text ?? "{}") as { packageManager?: unknown };
    const match = /^(npm|pnpm|yarn|bun)@(\d+\.\d+\.\d+)(?:\+|$)/u.exec(String(packageManager ?? ""));
    return match?.[1] && match[2] ? { name: match[1], version: match[2] } : undefined;
  } catch {
    return undefined;
  }
}

function pythonSetup(files: ProjectFiles): Finding | undefined {
  const packages = ["python3", "python3-venv"];
  const venv = "python3 -m venv .venv";
  if (files.names.has("uv.lock"))
    return {
      file: "uv.lock",
      means: "Installs with uv",
      packages,
      commands: [venv, ".venv/bin/pip install uv", ".venv/bin/uv sync --frozen"],
    };
  if (files.names.has("poetry.lock"))
    return {
      file: "poetry.lock",
      means: "Installs with Poetry",
      packages,
      commands: [venv, ".venv/bin/pip install poetry", ".venv/bin/poetry install"],
    };
  if (files.names.has("requirements.txt"))
    return {
      file: "requirements.txt",
      means: "Installs with pip",
      packages,
      commands: [venv, ".venv/bin/pip install -r requirements.txt"],
    };
  return undefined;
}

function otherSetups(files: ProjectFiles): (Finding | undefined)[] {
  const when = (file: string, finding: Omit<Finding, "file">) =>
    files.names.has(file) ? { file, ...finding } : undefined;
  return [
    when("go.mod", { means: "Downloads Go modules", packages: ["golang-go"], commands: ["go mod download"] }),
    when("Cargo.lock", { means: "Downloads Rust crates", packages: ["cargo"], commands: ["cargo fetch --locked"] }),
    when("Gemfile.lock", {
      means: "Installs Ruby gems",
      packages: ["ruby-full", "build-essential"],
      commands: ["command -v bundle >/dev/null || gem install --user-install bundler", "bundle install"],
    }),
    when("composer.lock", { means: "Installs PHP packages", packages: ["composer"], commands: ["composer install"] }),
  ];
}

const SECRET_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIALS?|DSN|DATABASE_URL|_URI)$/iu;
const PLACEHOLDER = /^(?:$|<.*>$|\.{3}$|x{3,}|your|change|replace|todo)/iu;

/** Names an example file leaves for the person to fill in. A plain default such as PORT=3000 is not one. */
function wantedSecrets(text: string): string[] {
  return [...parseEnv(text)]
    .filter(([name, value]) => SECRET_NAME.test(name) || PLACEHOLDER.test(value))
    .map(([name]) => name)
    .filter((name) => SandboxSecretName.safeParse(name).success && !isReservedSecret(name))
    .slice(0, 50);
}

/** The values in the project's own .env files on this computer. */
export function envValues(files: ProjectFiles): Map<string, string> {
  const values = new Map<string, string>();
  for (const name of ENV_FILES)
    for (const [key, value] of parseEnv(files.text(name) ?? "")) if (value && !values.has(key)) values.set(key, value);
  return values;
}

export function parseEnv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/u.exec(line);
    if (!match?.[1]) continue;
    const raw = match[2] ?? "";
    const quoted = /^(["'])(.*)\1(?:\s+#.*)?$/u.exec(raw);
    values.set(match[1], quoted ? (quoted[2] ?? "") : raw.replace(/(?:^|\s+)#.*$/u, ""));
  }
  return values;
}
