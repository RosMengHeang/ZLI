import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  agentSignInScript,
  cloneScript,
  commandsScript,
  forgetMachineScript,
  gitHubScript,
  gitHubSignOutScript,
  quote,
  scriptOutcome,
  secretsScript,
} from "./setupScripts.js";

/** Git for Windows brings a real sh, which these scripts are run with there. */
const shell = [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Git", "usr", "bin", "sh.exe"),
  "/bin/sh",
].find((path): path is string => !!path && existsSync(path));

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "zli setup-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

function run(script: string, env: Record<string, string> = {}) {
  const posix = home.replaceAll("\\", "/");
  const bin = shell ? join(shell, "..") : "";
  const result = spawnSync(shell ?? "sh", ["-s"], {
    input: script,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: process.platform === "win32" ? `${bin};${process.env.PATH ?? ""}` : process.env.PATH,
      HOME: posix,
      GIT_CONFIG_GLOBAL: `${posix}/.gitconfig`,
      GIT_CONFIG_NOSYSTEM: "1",
      ...env,
    },
  });
  return scriptOutcome(result.status, result.stdout);
}

describe("scriptOutcome", () => {
  it("reads past a login banner, and gives a failure's reason and output", () => {
    expect(scriptOutcome(0, "Welcome!\r\nzli-setup-ok /home/me/projects/a\r\n")).toEqual({
      ok: true,
      value: "/home/me/projects/a",
    });
    expect(scriptOutcome(1, "hi\nzli-setup-error It broke\nline 1\n")).toEqual({
      ok: false,
      reason: "It broke\n\nline 1",
    });
    expect(scriptOutcome(255, "")).toEqual({ ok: false, reason: undefined });
  });
});

describe.skipIf(!shell)("setup scripts in a real shell", { timeout: 60_000 }, () => {
  it("signs an agent in once, keeps a sign-in Codex already has, and forgets it all before a copy", () => {
    const script = agentSignInScript({ env: { ANTHROPIC_API_KEY: "it's a key" }, codexKey: "sk-1" });
    expect(run(script)).toEqual({ ok: true, value: "changed" });
    expect(run(script)).toEqual({ ok: true, value: "same" });
    const codex = join(home, ".codex", "auth.json");
    expect(JSON.parse(readFileSync(codex, "utf8"))).toEqual({ OPENAI_API_KEY: "sk-1" });
    run(agentSignInScript({ env: {}, codexKey: "sk-2" }));
    expect(readFileSync(codex, "utf8")).toContain("sk-1");
    const data = join(home, "data", "zli-remote");
    mkdirSync(data, { recursive: true });
    const env = { XDG_DATA_HOME: join(home, "data").replaceAll("\\", "/") };
    expect(run(forgetMachineScript(), env).ok).toBe(true);
    expect([existsSync(data), existsSync(join(home, ".zli", "env.d"))]).toEqual([false, false]);
  });

  it("writes secrets exactly as typed and says whether anything changed", () => {
    const value = `it's "two" $HOME \`date\` \\ end`;
    const script = secretsScript("Octo/App", { KEY: value, OTHER: "x" });
    expect(run(script)).toEqual({ ok: true, value: "changed" });
    expect(run(script)).toEqual({ ok: true, value: "same" });
    const file = `${home.replaceAll("\\", "/")}/.zli/env.d/octo--app.env`;
    const read = execFileSync(shell ?? "sh", ["-c", `. ${quote(file)}; printf %s "$KEY"`], { encoding: "utf8" });
    expect(read).toBe(value);
    expect(run(secretsScript("Octo/App", {}))).toEqual({ ok: true, value: "changed" });
    expect(existsSync(file)).toBe(false);
  });

  it("runs commands in the project folder with its secrets, and names the one that failed", () => {
    const folder = join(home, "projects", "app");
    mkdirSync(folder, { recursive: true });
    const posix = folder.replaceAll("\\", "/");
    run(secretsScript("octo/app", { KEY: "from secret" }));
    expect(run(commandsScript("octo/app", posix, [`printf %s "$KEY" > out.txt`]))).toEqual({ ok: true, value: "" });
    expect(readFileSync(join(folder, "out.txt"), "utf8")).toBe("from secret");
    const failed = run(commandsScript("octo/app", posix, ["true", "echo why; exit 3", "touch never"]));
    expect(failed).toEqual({ ok: false, reason: "Command 2 failed: echo why; exit 3\n\nwhy" });
    expect(existsSync(join(folder, "never"))).toBe(false);
  });

  it("leaves nothing a command printed on the machine, and never cuts a secret in half", () => {
    const folder = join(home, "projects", "app");
    mkdirSync(folder, { recursive: true });
    const long = `s3cret-${"x".repeat(80)}`;
    const failed = run(
      commandsScript("octo/app", folder.replaceAll("\\", "/"), [
        `i=0; while [ $i -lt 60 ]; do echo ${long}; i=$((i+1)); done; exit 1`,
      ]),
    );
    if (failed.ok) throw new Error("expected a failure");
    const printed = failed.reason?.split("\n\n").at(-1)?.split("\n") ?? [];
    expect(printed.length).toBeGreaterThan(10);
    expect(new Set(printed)).toEqual(new Set([long]));
    expect(readdirSync(join(home, ".zli"))).not.toContain("setup.log");
  });

  it("signs git in for github.com only, and answers git with the token", () => {
    expect(run(gitHubScript({ token: "github_pat_x", name: "Mona L", email: "m@example.com" })).ok).toBe(true);
    expect(run(gitHubScript({ token: "github_pat_y", name: "Mona L", email: "m@example.com" })).ok).toBe(true);
    const ask = (host: string) =>
      spawnSync("git", ["credential", "fill"], {
        input: `protocol=https\nhost=${host}\n\n`,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          GIT_ASKPASS: "",
          SSH_ASKPASS: "",
        },
      }).stdout;
    expect(ask("github.com")).toContain("password=github_pat_y");
    expect(ask("example.com")).not.toContain("github_pat");
    expect(readFileSync(join(home, ".gitconfig"), "utf8")).toContain("Mona L");
  });

  it("takes back only the sign-in it made", () => {
    const config = join(home, ".gitconfig");
    run(gitHubScript({ token: "github_pat_x", name: "Mona L", email: "m@example.com" }));
    expect(run(gitHubSignOutScript())).toEqual({ ok: true, value: "" });
    expect(readFileSync(config, "utf8")).not.toContain("credentials");
    expect(readdirSync(join(home, ".zli", "git"))).toEqual([]);
    const own = '[credential "https://github.com"]\n\thelper = store --file /mine\n';
    writeFileSync(config, own);
    expect(run(gitHubSignOutScript()).ok).toBe(true);
    expect(readFileSync(config, "utf8")).toBe(own);
  });

  it("signs gh out only while it still holds ZLI's token", () => {
    const bin = join(home, "bin");
    mkdirSync(bin);
    // Stands in for gh: it keeps one token in a file.
    const gh = `#!/bin/sh
case "$1 $2" in
"auth login") cat > "$HOME/gh-token" ;;
"auth token") cat "$HOME/gh-token" 2>/dev/null ;;
"auth logout") rm -f "$HOME/gh-token" ;;
esac
`;
    writeFileSync(join(bin, "gh"), gh, { mode: 0o755 });
    const path = [bin, shell ? join(shell, "..") : "", process.env.PATH ?? ""].join(delimiter);
    const signIn = gitHubScript({ token: "github_pat_x", name: "Mona L", email: "m@example.com" });
    run(signIn, { PATH: path });
    expect(readFileSync(join(home, "gh-token"), "utf8").trim()).toBe("github_pat_x");
    expect(run(gitHubSignOutScript(), { PATH: path }).ok).toBe(true);
    expect(existsSync(join(home, "gh-token"))).toBe(false);
    run(signIn, { PATH: path });
    writeFileSync(join(home, "gh-token"), "someone-else\n");
    expect(run(gitHubSignOutScript(), { PATH: path }).ok).toBe(true);
    expect(readFileSync(join(home, "gh-token"), "utf8").trim()).toBe("someone-else");
  });

  it("downloads a project once, keeps it the next time, and leaves another folder alone", () => {
    const source = join(home, "source");
    const git = (...args: string[]) => execFileSync("git", ["-C", source, ...args], { stdio: "pipe" });
    mkdirSync(source);
    git("init", "-q");
    writeFileSync(join(source, "readme"), "hi");
    git("add", ".");
    git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "one");
    // Stands in for github.com, so the script's own address is what gets cloned.
    execFileSync("git", [
      "config",
      "--file",
      join(home, ".gitconfig"),
      `url.${pathToFileURL(source).href}.insteadOf`,
      "https://github.com/Octo/App.git",
    ]);
    const first = run(cloneScript("Octo/App"));
    expect(first).toMatchObject({ ok: true });
    expect(existsSync(join(home, "projects", "App", "readme"))).toBe(true);
    writeFileSync(join(home, "projects", "App", "mine"), "work");
    // Git reports the address the person's rules turn it into, so the check needs the plain one.
    rmSync(join(home, ".gitconfig"));
    expect(run(cloneScript("Octo/App"))).toEqual(first);
    expect(existsSync(join(home, "projects", "App", "mine"))).toBe(true);
    expect(run(cloneScript("Someone/App"))).toMatchObject({ ok: false });
  });
});
