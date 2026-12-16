import { type AccountSignIn, BACKGROUND_SIGN_IN, type ListedProviderKind } from "@zli-v2/contracts";
import { grokBuildSignIn, grokBuildSignOut } from "@zli-v2/provider-cursor-agent";
import { spawnCli } from "@zli-v2/shared";

import { IN_HOST_BUNDLE } from "../remote/hostBundle.js";
import type { PtyFactory } from "../terminal/TerminalService.js";
import { loginStamp, signInStatus } from "./accountEnv.js";

/** How each agent starts its browser sign-in. Grok asks for its browser login over its device code. */
const LOGIN_ARGS: Partial<Record<ListedProviderKind, readonly string[]>> = {
  codex: ["login"],
  "claude-code": ["auth", "login", "--claudeai"],
  grok: ["login", "--oauth"],
  kimi: ["login"],
  copilot: ["login"],
  droid: [],
};

/**
 * Agents whose login lives only in their own full-screen app, so ZLI runs it in a hidden terminal and picks
 * the menu entry for it. Droid 1.29 shows "> Login" first and then prints its device page and code.
 */
const SCREEN_LOGINS: Partial<Record<ListedProviderKind, { prompt: RegExp; answer: string }>> = {
  droid: { prompt: /> Login\b/u, answer: "\r" },
};
/** Droid also prints the code beside the page it opens itself. */
const SHOWS_CODE: ReadonlySet<ListedProviderKind> = new Set(["droid"]);
/** An app that is already signed in never shows its login menu; this long after starting, ZLI calls it done. */
const SIGNED_IN_SCREEN_MS = 45_000;
const SCREEN_COLS = 200;
const SCREEN_ROWS = 50;

/** Long enough to sign in from a password manager or another browser. */
const SIGN_IN_TIMEOUT_MS = 600_000;
/** Some logins keep running after the credentials land; this long after, ZLI ends them. */
const AFTER_CREDENTIALS_MS = 3_000;
const CREDENTIALS_POLL_MS = 1_000;
const MAX_OUTPUT = 8_000;

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal color codes start with ESC.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/gu;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The sign-in page in a login's output: the first full https link that is not the login's own local page. */
export function signInUrl(output: string): string | undefined {
  const plain = output.replace(ANSI, "");
  // Trailing whitespace shows the link has arrived whole rather than split across two chunks.
  for (const match of plain.matchAll(/(https:\/\/[^\s"'<>]+)\s/gu)) {
    try {
      const url = new URL(match[1] ?? "");
      if (!LOCAL_HOSTS.has(url.hostname)) return url.toString();
    } catch {
      // Not a link; keep looking.
    }
  }
  return undefined;
}

/** A one-time code such as ABCD-1234 that the person enters on the sign-in page. */
export function signInCode(output: string): string | undefined {
  const plain = output.replace(ANSI, "").replace(/https?:\/\/\S+/gu, " ");
  return /\b([A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})+)\b/u.exec(plain)?.[1];
}

type Session = {
  state: AccountSignIn;
  stop(): void;
};

/** A running login, whether it runs with pipes or in a hidden terminal. */
type LoginProcess = {
  onOutput(listener: (text: string) => void): void;
  onClose(listener: (code: number | null) => void): void;
  onError(listener: (error: Error) => void): void;
  write(text: string): void;
  kill(): void;
};

export type AccountSignInsOptions = {
  onGrokBuildChange?(accountId: string): Promise<void>;
  /** The agent CLI's path, or undefined when it is not installed. */
  resolveCli(provider: ListedProviderKind): Promise<string | undefined>;
  /** The account's provider, environment, and folder, or an error message. */
  resolveAccount(
    accountId: string,
  ): Promise<{ provider: ListedProviderKind; env: Record<string, string>; dir: string }>;
  /** Called when a sign-in finishes, so account and plan readings can refresh. */
  onDone?(accountId: string): void;
  env?: NodeJS.ProcessEnv;
  spawn?: typeof spawnCli;
  /** Runs the agents that sign in only on their own screen. Without it they sign in in a terminal. */
  pty?: PtyFactory;
  timeoutMs?: number;
};

/**
 * Runs an agent's own login with the account's folder, hidden, and reports the page it opens, so Sign in
 * goes straight to the browser instead of a terminal. One sign-in runs per account at a time.
 */
export class AccountSignIns {
  private readonly sessions = new Map<string, Session>();
  /** Starts for one account run one after another, so two quick clicks never leave a login nobody tracks. */
  private readonly starting = new Map<string, Promise<unknown>>();
  /** Bumped by every start and cancel: a start that finishes after a newer one, or a cancel, stops its login. */
  private readonly generations = new Map<string, number>();
  private disposed = false;

  constructor(private readonly options: AccountSignInsOptions) {}

  /** Undefined when this agent signs in only in a terminal. */
  async start(accountId: string): Promise<AccountSignIn | undefined> {
    const generation = this.bump(accountId);
    const previous = this.starting.get(accountId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.launch(accountId, generation));
    this.starting.set(accountId, next);
    try {
      return await next;
    } finally {
      if (this.starting.get(accountId) === next) this.starting.delete(accountId);
    }
  }

  private async launch(accountId: string, generation: number): Promise<AccountSignIn | undefined> {
    const account = await this.options.resolveAccount(accountId);
    if (account.provider === "cursor-agent" && !IN_HOST_BUNDLE) {
      if (this.disposed || generation !== this.generations.get(accountId)) return undefined;
      this.sessions.get(accountId)?.stop();
      return this.startGrokBuild(accountId, account.dir);
    }
    const kind = BACKGROUND_SIGN_IN[account.provider];
    const args = LOGIN_ARGS[account.provider];
    const screen = SCREEN_LOGINS[account.provider];
    if (!kind || !args || (screen && !this.options.pty)) return undefined;
    this.sessions.get(accountId)?.stop();
    const file = await this.options.resolveCli(account.provider);
    const opensBrowser = kind === "browser";
    const showsCode = kind === "code" || SHOWS_CODE.has(account.provider);
    const state: AccountSignIn = { accountId, state: "waiting", opensBrowser };
    if (!file) {
      return this.remember(accountId, {
        ...state,
        state: "failed",
        message: "This agent is not installed. Install it, then sign in again.",
      });
    }
    const [before, stampBefore] = await Promise.all([
      signInStatus(account.provider, account.dir),
      loginStamp(account.provider, account.dir),
    ]);
    const env = { ...(this.options.env ?? process.env), ...account.env };
    let output = "";
    let child: LoginProcess;
    try {
      child =
        screen && this.options.pty
          ? await screenLogin(this.options.pty, file, args, env, account.dir)
          : pipedLogin(
              (this.options.spawn ?? spawnCli)(file, args, {
                env,
                cwd: account.dir,
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
              }),
            );
    } catch (error) {
      return this.remember(accountId, {
        ...state,
        state: "failed",
        message: error instanceof Error ? error.message : "The sign-in did not start.",
      });
    }
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let poll: ReturnType<typeof setInterval> | undefined;
    let credentialsLanded = false;
    let answered = false;
    const session: Session = {
      state,
      stop: () => {
        if (session.state.state !== "waiting") return;
        finish({ state: "cancelled" });
        child.kill();
      },
    };
    const finish = (patch: Partial<AccountSignIn>) => {
      if (session.state.state !== "waiting") return;
      session.state = { ...session.state, ...patch };
      for (const timer of timers) clearTimeout(timer);
      if (poll) clearInterval(poll);
      if (session.state.state === "done") this.options.onDone?.(accountId);
    };
    child.onOutput((text) => {
      output = `${output}${text}`.slice(-MAX_OUTPUT);
      if (session.state.state !== "waiting") return;
      if (screen && !answered && screen.prompt.test(output.replace(ANSI, ""))) {
        answered = true;
        child.write(screen.answer);
      }
      const url = session.state.url ?? signInUrl(output);
      const code = session.state.code ?? (showsCode ? signInCode(output) : undefined);
      session.state = { ...session.state, ...(url ? { url } : {}), ...(code ? { code } : {}) };
    });
    child.onError((error) => finish({ state: "failed", message: error.message }));
    child.onClose((code) => {
      if (code === 0 || credentialsLanded) {
        finish({ state: "done" });
        return;
      }
      const said = output.replace(ANSI, "").trim().split(/\r?\n/u).slice(-4).join("\n").trim();
      finish({ state: "failed", message: said || `The sign-in stopped (exit code ${code ?? "unknown"}).` });
    });
    timers.push(
      setTimeout(() => {
        finish({ state: "failed", message: "The sign-in took too long. Try again." });
        child.kill();
      }, this.options.timeoutMs ?? SIGN_IN_TIMEOUT_MS),
    );
    if (screen && before === "signed-in") {
      timers.push(
        setTimeout(() => {
          if (answered) return;
          finish({ state: "done" });
          child.kill();
        }, SIGNED_IN_SCREEN_MS),
      );
    }
    // Codex and others can keep running once the credentials are written; ZLI ends them after a moment.
    // An agent with a login stamp is also watched when it was signed in already, so signing in again lands too.
    if (before !== "signed-in" || stampBefore !== undefined) {
      let polling = false;
      poll = setInterval(() => {
        if (polling || credentialsLanded || session.state.state !== "waiting") return;
        polling = true;
        void Promise.all([signInStatus(account.provider, account.dir), loginStamp(account.provider, account.dir)])
          .then(([now, stamp]) => {
            if (now !== "signed-in" || credentialsLanded || session.state.state !== "waiting") return;
            if (before === "signed-in" && stamp === stampBefore) return;
            credentialsLanded = true;
            if (poll) clearInterval(poll);
            timers.push(
              setTimeout(() => {
                finish({ state: "done" });
                child.kill();
              }, AFTER_CREDENTIALS_MS),
            );
          })
          .catch(() => undefined)
          .finally(() => {
            polling = false;
          });
      }, CREDENTIALS_POLL_MS);
    }
    this.sessions.set(accountId, session);
    // Cancelled, or asked again, while it was starting: this login is not wanted any more.
    if (this.disposed || this.generations.get(accountId) !== generation) session.stop();
    return session.state;
  }
  private startGrokBuild(accountId: string, dir: string): AccountSignIn {
    const controller = new AbortController();
    const finish = (state: AccountSignIn["state"], message?: string) => {
      if (session.state.state !== "waiting") return;
      clearTimeout(timer);
      session.state = { accountId, opensBrowser: false, state, ...(message ? { message } : {}) };
      if (state === "done") this.options.onDone?.(accountId);
    };
    const session: Session = {
      state: { accountId, state: "waiting", opensBrowser: false },
      stop: () => {
        finish("cancelled");
        controller.abort();
      },
    };
    this.sessions.set(accountId, session);
    const timer = setTimeout(() => {
      finish("failed", "The sign-in took too long.");
      controller.abort();
    }, this.options.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
    void grokBuildSignIn(dir, controller.signal, (url) => {
      if (!controller.signal.aborted) session.state = { ...session.state, url };
    })
      .then(async () => {
        if (controller.signal.aborted) return;
        await this.options.onGrokBuildChange?.(accountId);
        finish("done");
      })
      .catch(() => finish("failed", "Grok Build could not finish signing in."));
    return session.state;
  }

  async signOut(accountId: string): Promise<void> {
    this.cancel(accountId);
    const account = await this.options.resolveAccount(accountId);
    if (account.provider !== "cursor-agent") throw new Error("This account does not support signing out here.");
    await grokBuildSignOut(account.dir);
    this.sessions.delete(accountId);
    await this.options.onGrokBuildChange?.(accountId);
  }

  private bump(accountId: string): number {
    const generation = (this.generations.get(accountId) ?? 0) + 1;
    this.generations.set(accountId, generation);
    return generation;
  }

  status(accountId: string): AccountSignIn | undefined {
    return this.sessions.get(accountId)?.state;
  }

  cancel(accountId: string): AccountSignIn | undefined {
    this.bump(accountId);
    this.sessions.get(accountId)?.stop();
    return this.status(accountId);
  }

  /** Ends every running sign-in, as when ZLI quits. */
  dispose(): void {
    this.disposed = true;
    for (const session of this.sessions.values()) session.stop();
  }

  private remember(accountId: string, state: AccountSignIn): AccountSignIn {
    this.sessions.set(accountId, { state, stop: () => undefined });
    return state;
  }
}

function pipedLogin(child: ReturnType<typeof spawnCli>): LoginProcess {
  return {
    onOutput: (listener) => {
      child.stdout?.on("data", (chunk: Buffer) => listener(chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer) => listener(chunk.toString()));
    },
    onClose: (listener) => child.on("close", (code: number | null) => listener(code)),
    onError: (listener) => child.on("error", listener),
    write: (text) => child.stdin?.write(text),
    kill: () => child.kill(),
  };
}

/** The login in a hidden terminal, wide enough that the page's link is never wrapped. */
async function screenLogin(
  pty: PtyFactory,
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<LoginProcess> {
  const terminal = await pty.spawn({ shell: file, args: [...args], env, cwd, cols: SCREEN_COLS, rows: SCREEN_ROWS });
  let exited = false;
  return {
    onOutput: (listener) => void terminal.onData(listener),
    onClose: (listener) =>
      void terminal.onExit(({ code }) => {
        exited = true;
        listener(code);
      }),
    onError: () => undefined,
    write: (text) => terminal.write(text),
    kill: () => {
      if (!exited) terminal.kill(true);
    },
  };
}
