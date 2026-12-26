import {
  isReservedSecret,
  MAX_SANDBOX_WEBSITES,
  parseGitHubRepo,
  parseWebsite,
  SandboxPackage,
  SandboxSecretName,
  type SandboxSetup,
  type SandboxSetupSave,
} from "@zli-v2/contracts";

export type SecretRow = { key: number; name: string; value: string; saved: boolean };

export type SetupDraft = {
  repo: string;
  token: string;
  /** The saved token is to be forgotten. */
  forgetToken: boolean;
  packages: string;
  commands: string;
  secrets: readonly SecretRow[];
  limited: boolean;
  websites: string;
};

export const EMPTY_DRAFT: SetupDraft = {
  repo: "",
  token: "",
  forgetToken: false,
  packages: "",
  commands: "",
  secrets: [],
  limited: false,
  websites: "",
};

export function draftOf(setup: SandboxSetup): SetupDraft {
  return {
    repo: setup.repo,
    token: "",
    forgetToken: false,
    packages: setup.packages.join(" "),
    commands: setup.commands.join("\n"),
    secrets: setup.secretNames.map((name, key) => ({ key, name, value: "", saved: true })),
    limited: setup.websites !== undefined,
    websites: setup.websites?.join("\n") ?? "",
  };
}

/** Whether a setup has something in the folded part, which then opens so nothing runs unseen. */
export function hasExtras(draft: SetupDraft): boolean {
  return !!draft.packages || !!draft.commands || draft.secrets.length > 0 || draft.limited;
}

/**
 * The draft with the saved website limit in it, when this service cannot apply one. The limit is part of the saved
 * setup, so it stays there for the next sandbox whatever this one can do.
 */
export function keptLimit(
  draft: SetupDraft,
  saved: SandboxSetup | undefined,
  canLimit: boolean,
): SetupDraft | undefined {
  if (canLimit) return undefined;
  if (draft.limited) return draft;
  return saved?.websites ? { ...draft, limited: true, websites: saved.websites.join("\n") } : undefined;
}

const words = (text: string) => [...new Set(text.split(/[\s,]+/u).filter(Boolean))];

export type SetupProblem = { field: "repo" | "packages" | "secrets" | "websites" | "commands"; message: string };

/** What to save, or the first thing the person still has to fix. */
export function readDraft(draft: SetupDraft): { save: SandboxSetupSave } | { problem: SetupProblem } {
  const problem = (field: SetupProblem["field"], message: string) => ({ problem: { field, message } });
  const repo = parseGitHubRepo(draft.repo);
  if (!repo) return problem("repo", "Write the repository as owner/name, or paste its GitHub address.");
  const packages = words(draft.packages);
  const badPackage = packages.find((name) => !SandboxPackage.safeParse(name).success);
  if (badPackage) return problem("packages", `${badPackage} is not a package name.`);
  if (packages.length > 100) return problem("packages", "Use at most 100 packages.");
  const commands = draft.commands
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (commands.length > 30)
    return problem("commands", "Use at most 30 commands. A script in the project can hold more.");
  if (commands.some((command) => command.length > 2_000)) return problem("commands", "One command is too long.");
  const secrets: { name: string; value?: string }[] = [];
  for (const { name: typed, value, saved } of draft.secrets) {
    const name = typed.trim();
    if (!name && !value) continue;
    if (!SandboxSecretName.safeParse(name).success)
      return problem("secrets", `${name || "A secret"} needs a name made of letters, numbers, and underscores.`);
    if (isReservedSecret(name)) return problem("secrets", `ZLI uses ${name} itself. Pick another name.`);
    if (secrets.some((other) => other.name === name)) return problem("secrets", `${name} is listed twice.`);
    if (!value && !saved) return problem("secrets", `Write a value for ${name}.`);
    secrets.push(value ? { name, value } : { name });
  }
  const typedSites = words(draft.websites);
  const websites = [...new Set(typedSites.map(parseWebsite))];
  if (draft.limited) {
    const bad = typedSites.find((site) => !parseWebsite(site));
    if (bad) return problem("websites", `${bad} is not a website name. Write it like docs.example.com.`);
    if (websites.length > MAX_SANDBOX_WEBSITES)
      return problem("websites", `Use at most ${MAX_SANDBOX_WEBSITES} websites.`);
  }
  const token = draft.token.trim();
  return {
    save: {
      repo,
      packages,
      commands,
      ...(draft.limited ? { websites: websites.filter((site): site is string => site !== undefined) } : {}),
      secrets,
      ...(token ? { githubToken: token } : draft.forgetToken ? { githubToken: null } : {}),
    },
  };
}
