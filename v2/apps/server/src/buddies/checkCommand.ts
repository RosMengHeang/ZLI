import { isCheckCommand } from "@zli-v2/contracts";

/** A shell that only carries another command, as in `bash -lc "pnpm test"`. */
const SHELL =
  /^(?:"[^"]*[\\/]|\S*[\\/])?(?:(?:ba|z|da)?sh(?:\.exe)?"?\s+-\w+|(?:pwsh|powershell)(?:\.exe)?"?(?:\s+-\w+)+|cmd(?:\.exe)?"?\s+\/\w+)\s+["']?/iu;
const HEREDOC = /<<-?\s*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?(?:\n\s*\2(?=\s|$)|$)/gu;

/** What sits between two commands, or ends the line. */
type Joint = "&&" | "||" | "|" | ";" | "&" | "";
type Piece = { text: string; joint: Joint };

/** The commands in a line, each with what follows it. Quoted text and files written in place stay whole. */
function pieces(command: string): Piece[] {
  const whole = command.trim();
  const carrier = SHELL.exec(whole)?.[0] ?? "";
  const quoted = /["']$/u.test(carrier) && whole.endsWith(carrier.slice(-1));
  const line = whole.slice(carrier.length, quoted ? -1 : undefined).replace(HEREDOC, "$3");
  const found: Piece[] = [];
  let text = "";
  let quote = "";
  const end = (joint: Joint) => {
    if (text.trim()) found.push({ text: text.trim(), joint });
    text = "";
  };
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] as string;
    const next = line[index + 1];
    if (quote) {
      if (char === quote) quote = "";
      text += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      text += char;
    } else if (char === ";" || char === "\n") end(";");
    else if ((char === "&" || char === "|") && next === char) {
      end(char === "&" ? "&&" : "||");
      index += 1;
    } else if (char === "|") end("|");
    // `2>&1` and `&> out.txt` only move output.
    else if (char === "&" && next !== ">" && !text.endsWith(">")) end("&");
    else text += char;
  }
  end("");
  return found;
}

const WRAPPERS = new Set([
  "time",
  "sudo",
  "env",
  "nice",
  "command",
  "exec",
  "cross-env",
  "xvfb-run",
  "corepack",
  "npx",
  "bunx",
]);
const RUNNERS = new Set(["uv", "poetry", "pipenv", "bundle", "hatch", "pdm", "rye"]);
const PACKAGES = new Set(["npm", "pnpm", "yarn", "bun", "deno", "composer"]);
/** Tools that name what they do in their first word, such as `cargo test`. */
const TOOLCHAINS = new Set(["cargo", "go", "dotnet", "swift", "mix", "zig", "flutter", "vite", "next", "ng"]);
/** Tools that take several targets, such as `gradle clean build`. */
const TASKS = new Set([
  "make",
  "gradle",
  "gradlew",
  "mvn",
  "mvnw",
  "turbo",
  "nx",
  "just",
  "task",
  "rake",
  "msbuild",
  "bazel",
]);
const LANGUAGES = new Set(["node", "tsx", "ts-node", "ruby", "php", "sh", "bash", "zsh"]);
const PYTHON = /^(?:python|py)[\d.]*$/u;
/** Flags whose value is a word of its own. */
const TAKES_VALUE = new Set(["--filter", "-F", "-C", "--dir", "--prefix", "--workspace", "-w", "--cwd", "-p"]);
/** What a check's own program does besides checking. */
const NO_RUN = new Set(["install", "install-deps", "init", "open", "list", "codegen", "show-report"]);

/** Whether this one command runs a check, and does not only name one. */
function runs(words: readonly string[]): boolean {
  const [first = "", ...rest] = words;
  if (/^\w+=/u.test(first)) return runs(rest);
  const name = programName(first);
  if (name === "timeout") return runs(rest.slice(rest.findIndex((word) => /^\d/u.test(word)) + 1));
  // For pnpm, -w is the workspace's own root and takes no name.
  const named = positional(name === "pnpm" ? rest.filter((word) => word !== "-w") : rest);
  if (WRAPPERS.has(name)) return runs(fromFirstWord(rest));
  if (RUNNERS.has(name)) return named[0] === "run" || named[0] === "exec" ? runs(after(rest, named[0])) : false;
  if (PACKAGES.has(name)) {
    const [verb = "", script = "", last = ""] = named;
    if (verb === "workspace") return isCheckCommand(last === "run" ? (named[3] ?? "") : last);
    if (verb === "exec" || verb === "dlx" || verb === "x") return runs(fromFirstWord(after(rest, verb)));
    return isCheckCommand(["run", "run-script", "task"].includes(verb) ? script : verb);
  }
  if (rest.includes("--check") && name !== "git") return true;
  if (name === "cmake") return rest.includes("--build");
  if (TOOLCHAINS.has(name)) return isCheckCommand(named[0] ?? "");
  if (TASKS.has(name)) return named.some(isCheckCommand);
  if (PYTHON.test(name) || LANGUAGES.has(name)) {
    if (rest.includes("--test")) return true;
    if (rest.some((word) => ["-e", "-c", "-p", "--eval"].includes(word))) return false;
    if (rest.includes("-m")) return runs(after(rest, "-m"));
    return isCheckCommand(programName(named[0] ?? "")) || isCheckCommand(named[1] ?? "");
  }
  // `test -f a.txt` asks the shell about a file.
  if (first === "test" || !/^[\w.@:+~\\/-]+$/u.test(first)) return false;
  if (NO_RUN.has(named[0] ?? "")) return false;
  return isCheckCommand(name) || (/^\.{1,2}[\\/]/u.test(first) && isCheckCommand(named[0] ?? ""));
}

function programName(word: string): string {
  const file = word.split(/[\\/]/u).at(-1) ?? "";
  return file.replace(/\.(?:exe|cmd|bat|ps1|sh|[cm]?[jt]s|py|rb|php)$/iu, "").toLowerCase();
}

/** The words that are neither a flag nor a flag's value. */
function positional(words: readonly string[]): string[] {
  return words.filter((word, index) => !word.startsWith("-") && !TAKES_VALUE.has(words[index - 1] ?? ""));
}

function fromFirstWord(words: readonly string[]): readonly string[] {
  const at = words.findIndex((word, index) => !word.startsWith("-") && !TAKES_VALUE.has(words[index - 1] ?? ""));
  return at < 0 ? [] : words.slice(at);
}

function after(words: readonly string[], word: string): readonly string[] {
  return words.slice(words.indexOf(word) + 1);
}

function isRun({ text }: Piece): boolean {
  const words = (text.match(/(?:"[^"]*"?|'[^']*'?|[^\s"'])+/gu) ?? []).map((word) => word.replace(/["']/gu, ""));
  return !words.includes("--version") && !words.includes("--help") && runs(words);
}

export function runsCheck(command: string): boolean {
  return pieces(command).some(isRun);
}

const PRINTED_FAILURE =
  /\b[1-9]\d*\s+(?:failed|failing|failures?)\b|\bfail(?:ed|ures?|s)?:?\s+[1-9]\d*\b|\bfound [1-9]\d* errors?\b|\b[1-9]\d* problems?\b|^\s*(?:not ok|FAIL|FAILED)\b|\berror TS\d+|\bELIFECYCLE\b|npm ERR!/imu;
const PRINTED_PASS = /\b[1-9]\d*\s+(?:passed|passing)\b|\bpass(?:ed)?:?\s+[1-9]\d*\b|^\s*ok\b/imu;

/**
 * Whether a run the shell called a success really shows its check passed. In "pnpm test | tail; echo done" the shell
 * only says how the last command went, so there what the check printed decides, and undefined means it cannot be told.
 */
export function checkPassed(command: string, printed: string): boolean | undefined {
  const all = pieces(command);
  // Only what is joined with && to the last command has its failure reported.
  const from = all.findLastIndex(({ joint }, index) => joint === "&" || (index < all.length - 1 && joint !== "&&")) + 1;
  if (all.slice(0, from).some(isRun) && PRINTED_FAILURE.test(printed)) return false;
  return all.slice(from).some(isRun) || PRINTED_PASS.test(printed) || undefined;
}

/** Whether two lines run the same check. One that names no folder may have run in the other's. */
export function sameCheck(left: string, right: string): boolean {
  const [from, to] = [folderOf(left), folderOf(right)];
  return shortCommand(left) === shortCommand(right) && (from === undefined || to === undefined || from === to);
}

function folderOf(command: string): string | undefined {
  return /^cd\s+(.+)$/u
    .exec(pieces(command)[0]?.text ?? "")?.[1]
    ?.replace(/["']/gu, "")
    .replace(/[\\/]+$/u, "");
}

/** The check itself, without the folder it ran in, what ran around it, or what caught its output. */
export function shortCommand(command: string): string {
  const all = pieces(command);
  const last = all.findLastIndex(isRun);
  if (last < 0) return command;
  let from = last;
  while (from > 0 && ["&&", "||"].includes(all[from - 1]?.joint ?? "") && !/^cd\s/u.test(all[from - 1]?.text ?? ""))
    from -= 1;
  let to = last;
  while (to < all.length - 1 && ["&&", "||"].includes(all[to]?.joint ?? "")) to += 1;
  const own = all
    .slice(from, to + 1)
    .map(({ text, joint }, index) => (index < to - from ? `${text} ${joint} ` : text))
    .join("");
  return own.split(/\s+\d?>/u)[0]?.trim() || command;
}
