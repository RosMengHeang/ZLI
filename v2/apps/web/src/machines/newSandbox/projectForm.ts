import {
  isReservedSecret,
  SandboxPackage,
  type SandboxPlan,
  type SandboxProjectSetup,
  SandboxSecretName,
} from "@zli-v2/contracts";

export type ProjectSecret = {
  key: number;
  name: string;
  value: string;
  /** A value is kept from last time. */
  saved: boolean;
  /** The project's .env here has a value, and whether to use it. */
  inEnvFile: boolean;
  fromEnvFile: boolean;
};

export type ProjectDraft = { packages: string; commands: string; secrets: readonly ProjectSecret[] };

/** The setup in use, or the one ZLI worked out. Values from .env are never ticked for the person. */
export function draftOfPlan({ setup, suggestion }: SandboxPlan): ProjectDraft {
  const { packages, commands } = setup ?? suggestion;
  const found = new Map(suggestion.secrets.map((entry) => [entry.name, entry.inEnvFile]));
  const names = [...new Set([...(setup?.secretNames ?? []), ...found.keys()])];
  return {
    packages: packages.join(" "),
    commands: commands.join("\n"),
    secrets: names.map((name, key) => ({
      key,
      name,
      value: "",
      saved: setup?.secretNames.includes(name) === true,
      inEnvFile: found.get(name) === true,
      fromEnvFile: false,
    })),
  };
}

export type ProjectProblem = { field: "packages" | "commands" | "secrets"; message: string };

/** What to save, or the first thing to fix. A secret without a value is left out, since not every run needs it. */
export function readProjectDraft(draft: ProjectDraft): { setup: SandboxProjectSetup } | { problem: ProjectProblem } {
  const problem = (field: ProjectProblem["field"], message: string) => ({ problem: { field, message } });
  const packages = [...new Set(draft.packages.split(/[\s,]+/u).filter(Boolean))];
  const bad = packages.find((name) => !SandboxPackage.safeParse(name).success);
  if (bad) return problem("packages", `${bad} is not a package name.`);
  if (packages.length > 100) return problem("packages", "Use at most 100 packages.");
  const commands = draft.commands
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (commands.length > 30)
    return problem("commands", "Use at most 30 commands. A script in the project can hold more.");
  if (commands.some((command) => command.length > 2_000)) return problem("commands", "One command is too long.");
  const secrets: SandboxProjectSetup["secrets"] = [];
  for (const { name: typed, value, saved, fromEnvFile } of draft.secrets) {
    const name = typed.trim();
    if (!value && !saved && !fromEnvFile) continue;
    if (!SandboxSecretName.safeParse(name).success)
      return problem("secrets", `${name || "A secret"} needs a name made of letters, numbers, and underscores.`);
    if (isReservedSecret(name)) return problem("secrets", `ZLI uses ${name} itself. Pick another name.`);
    if (secrets.some((other) => other.name === name)) return problem("secrets", `${name} is listed twice.`);
    secrets.push(value ? { name, value } : fromEnvFile ? { name, fromEnvFile: true } : { name });
  }
  return { setup: { packages, commands, secrets } };
}
