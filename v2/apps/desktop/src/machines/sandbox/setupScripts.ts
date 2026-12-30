/**
 * The scripts that set a project up on a machine. They run through `sh -s` and are read from stdin, so nothing in
 * them, a secret included, shows in a process list. Every value that came from a person is single-quoted.
 */

const FAIL = "zli-setup-error";
const OK = "zli-setup-ok";

export function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * What every script starts with: private files, a way to report a failure, and a way to act as root. The log can hold
 * secrets a command printed, so it goes when the script ends. A cut log starts at a whole line, since half a secret
 * would no longer be recognized and taken out.
 */
const HEAD = `set -u
umask 077
export GIT_TERMINAL_PROMPT=0 DEBIAN_FRONTEND=noninteractive
log="$HOME/.zli/setup.log"
mkdir -p "$HOME/.zli" || exit 1
: > "$log"
trap 'rm -f "$log"' EXIT
trap 'exit 1' HUP INT TERM
fail() {
  echo "${FAIL} $1"
  if [ "$(wc -c < "$log")" -gt 3000 ]; then tail -c 3000 "$log" | sed 1d; else cat "$log"; fi
  exit 1
}
asroot() {
  if [ "$(id -u)" = 0 ]; then "$@"
  elif sudo -n true </dev/null >/dev/null 2>&1; then sudo -n env DEBIAN_FRONTEND=noninteractive "$@"
  else echo "This user cannot install packages: sudo asks for a password." >> "$log"; return 1
  fi
}
install() {
  if command -v apt-get >/dev/null 2>&1; then
    asroot apt-get update </dev/null >>"$log" 2>&1
    asroot apt-get install -y --no-install-recommends "$@" </dev/null >>"$log" 2>&1
  elif command -v dnf >/dev/null 2>&1; then asroot dnf install -y "$@" </dev/null >>"$log" 2>&1
  elif command -v apk >/dev/null 2>&1; then asroot apk add "$@" </dev/null >>"$log" 2>&1
  else echo "ZLI found no apt-get, dnf, or apk here." >> "$log"; return 1
  fi
}
needgit() { command -v git >/dev/null 2>&1 || install git ca-certificates || fail "Git is missing and could not be installed."; }
`;

/** Signs git in for github.com only, with the token in a file no other user can read. */
export function gitHubScript(input: { token: string; name: string; email: string }): string {
  return `${HEAD}needgit
dir="$HOME/.zli/git"
mkdir -p "$dir" || fail "Could not create a folder for the GitHub sign-in."
printf '%s\\n' ${quote(`https://x-access-token:${encodeURIComponent(input.token)}@github.com`)} > "$dir/credentials.tmp"
mv "$dir/credentials.tmp" "$dir/credentials" || fail "Could not save the GitHub sign-in."
key=credential.https://github.com.helper
git config --global --unset-all "$key" >/dev/null 2>&1
git config --global --add "$key" "" >>"$log" 2>&1 || fail "Could not change git's settings."
git config --global --add "$key" "store --file '$dir/credentials'" >>"$log" 2>&1 || fail "Could not change git's settings."
git config --global user.name >/dev/null 2>&1 || git config --global user.name ${quote(input.name)}
git config --global user.email >/dev/null 2>&1 || git config --global user.email ${quote(input.email)}
if command -v gh >/dev/null 2>&1; then
  printf '%s\\n' ${quote(input.token)} | gh auth login --hostname github.com --with-token >/dev/null 2>&1
fi
echo ${OK}
`;
}

/** Takes away the sign-in `gitHubScript` made, and leaves any other sign-in to GitHub alone. */
export function gitHubSignOutScript(): string {
  return `${HEAD}file="$HOME/.zli/git/credentials"
key=credential.https://github.com.helper
if command -v git >/dev/null 2>&1 && git config --global --get-all "$key" 2>/dev/null | grep -q '\\.zli/git/credentials'; then
  git config --global --unset-all "$key" '\\.zli/git/credentials' >>"$log" 2>&1 || fail "Could not change git's settings."
  git config --global --unset-all "$key" '^$' >/dev/null 2>&1
fi
if [ -r "$file" ] && command -v gh >/dev/null 2>&1; then
  mine="$(sed -n 's#^https://x-access-token:\\(.*\\)@github\\.com$#\\1#p' "$file")"
  held() { [ -n "$mine" ] && [ "$(gh auth token --hostname github.com 2>/dev/null)" = "$mine" ]; }
  if held; then
    gh auth logout --hostname github.com </dev/null >>"$log" 2>&1
    held && fail "Could not sign gh out of GitHub. Run gh auth logout on this machine."
  fi
fi
rm -f "$file" "$file.tmp" || fail "Could not remove the GitHub sign-in."
echo ${OK}
`;
}

export function cloneScript(repo: string): string {
  const name = repo.slice(repo.indexOf("/") + 1);
  return `${HEAD}needgit
dir="$HOME/projects"/${quote(name)}
want=${quote(repo.toLowerCase())}
if [ -e "$dir" ]; then
  found="$(git -C "$dir" remote get-url origin 2>/dev/null | tr 'A-Z' 'a-z' | sed -e 's#/*$##' -e 's#\\.git$##')"
  case "$found" in */"$want"|*:"$want") ;; *) fail "$dir already holds something else. Move it, then try again." ;; esac
else
  umask 022
  mkdir -p "$HOME/projects"
  git clone ${quote(`https://github.com/${repo}.git`)} "$dir" </dev/null >>"$log" 2>&1 || fail "Could not download the project from GitHub."
fi
echo "${OK} $dir"
`;
}

export function packagesScript(packages: readonly string[]): string {
  return `${HEAD}install ${packages.map(quote).join(" ")} || fail "Could not install the packages."
echo ${OK}
`;
}

/** The file one repository's secrets go to. ZLI's launcher reads every file in that folder before it starts. */
const secretsFile = (repo: string) => `"$HOME/.zli/env.d"/${quote(`${repo.toLowerCase().replace("/", "--")}.env`)}`;

export function secretsScript(repo: string, values: Readonly<Record<string, string>>): string {
  const lines = Object.entries(values).map(([name, value]) => `${name}=${quote(value)}`);
  const file = secretsFile(repo);
  return `${HEAD}mkdir -p "$HOME/.zli/env.d" || fail "Could not create a folder for the secrets."
file=${file}
next="$file.tmp"
: > "$next" || fail "Could not write the secrets."
${lines.map((line) => `printf '%s\\n' ${quote(line)} >> "$next"`).join("\n")}
if [ ! -s "$next" ]; then
  rm -f "$next"
  if [ -e "$file" ]; then rm -f "$file"; echo "${OK} changed"; else echo "${OK} same"; fi
elif cmp -s "$next" "$file" 2>/dev/null; then rm -f "$next"; echo "${OK} same"
else mv "$next" "$file" && echo "${OK} changed" || fail "Could not write the secrets."
fi
`;
}

/** Runs each command in the project folder, with its secrets and the Node.js ZLI brought along. */
export function commandsScript(repo: string, folder: string, commands: readonly string[]): string {
  const run = commands.map(
    (command, index) =>
      `run ${quote(command)} || fail ${quote(`Command ${index + 1} failed: ${command.split("\n")[0]?.slice(0, 200)}`)}`,
  );
  return `${HEAD}cd ${quote(folder)} || fail "The project folder is missing."
umask 022
file=${secretsFile(repo)}
if [ -r "$file" ]; then set -a; . "$file"; set +a; fi
for bin in "$HOME"/.zli/node/*/bin; do [ -d "$bin" ] && extra="\${extra:-}:$bin"; done
extra="\${extra:-}"
export extra
if command -v bash >/dev/null 2>&1; then
  run() { bash -lc 'PATH="$PATH$extra"; export PATH; unset extra; eval "$1"' zli "$1" </dev/null >>"$log" 2>&1; }
else
  run() { sh -c 'PATH="$PATH$extra"; export PATH; unset extra; eval "$1"' zli "$1" </dev/null >>"$log" 2>&1; }
fi
${run.join("\n")}
echo ${OK}
`;
}

/** Installs git and an agent. npm puts its commands in ~/.local when its own folder belongs to another user. */
export function agentScript(command: string): string {
  return `${HEAD}needgit
command -v curl >/dev/null 2>&1 || install curl ca-certificates || fail "curl is missing and could not be installed."
umask 022
for bin in "$HOME"/.zli/node/*/bin; do [ -d "$bin" ] && PATH="$PATH:$bin"; done
PATH="$HOME/.local/bin:$PATH"
export PATH
if command -v npm >/dev/null 2>&1; then
  prefix="$(npm prefix -g 2>/dev/null)"
  if [ -z "$prefix" ] || [ ! -w "$prefix/lib" ] || [ ! -w "$prefix/bin" ]; then
    export NPM_CONFIG_PREFIX="$HOME/.local"
  fi
fi
command -v bash >/dev/null 2>&1 || install bash || fail "bash is missing and could not be installed."
bash -c ${quote(`set -o pipefail; ${command}`)} </dev/null >>"$log" 2>&1 || fail "Could not install the agent."
echo ${OK}
`;
}

/**
 * Signs agents in for this machine only: variables in a file ZLI's launcher reads, and Codex's own file, since its
 * app server takes no key from a variable. A sign-in Codex already has there stays.
 */
export function agentSignInScript(input: { env: Readonly<Record<string, string>>; codexKey?: string }): string {
  const lines = Object.entries(input.env).map(([name, value]) => `${name}=${quote(value)}`);
  const codex = input.codexKey === undefined ? "" : JSON.stringify({ OPENAI_API_KEY: input.codexKey });
  return `${HEAD}mkdir -p "$HOME/.zli/env.d" || fail "Could not create a folder for the sign-in."
file="$HOME/.zli/env.d/agents.env"
next="$file.tmp"
state=same
: > "$next" || fail "Could not write the sign-in."
${lines.map((line) => `printf '%s\\n' ${quote(line)} >> "$next"`).join("\n")}
if [ ! -s "$next" ] || cmp -s "$next" "$file" 2>/dev/null; then rm -f "$next"
else mv "$next" "$file" || fail "Could not write the sign-in."; state=changed
fi
${
  codex
    ? `if [ ! -e "$HOME/.codex/auth.json" ]; then
  mkdir -p "$HOME/.codex" && printf '%s\\n' ${quote(codex)} > "$HOME/.codex/auth.json" || fail "Could not write the sign-in."
  state=changed
fi`
    : ""
}
echo "${OK} $state"
`;
}

/** Takes away what makes this machine itself, so machines made from its copy do not share an identity or history. */
export function forgetMachineScript(): string {
  return `${HEAD}rm -rf "\${XDG_DATA_HOME:-$HOME/.local/share}/zli-remote" || fail "Could not clear ZLI's data."
rm -rf "$HOME/.zli/env.d" "$HOME/.zli/git" || fail "Could not clear ZLI's sign-ins."
sync
echo ${OK}
`;
}

export type ScriptOutcome = { ok: true; value: string } | { ok: false; reason: string | undefined };

/** The script's own report, read past any login banner. */
export function scriptOutcome(code: number | null, stdout: string): ScriptOutcome {
  const lines = stdout.split(/\r?\n/u);
  const done = lines.findLast((line) => line === OK || line.startsWith(`${OK} `));
  if (code === 0 && done !== undefined) return { ok: true, value: done.slice(OK.length + 1) };
  const at = lines.findIndex((line) => line.startsWith(`${FAIL} `));
  if (at < 0) return { ok: false, reason: undefined };
  const output = lines
    .slice(at + 1)
    .join("\n")
    .trim();
  return { ok: false, reason: [lines[at]?.slice(FAIL.length + 1), output].filter(Boolean).join("\n\n") };
}
