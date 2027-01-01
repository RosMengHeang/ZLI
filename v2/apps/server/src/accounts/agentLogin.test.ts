import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { jwtClaims, parseCursorStatus, readAgentLogin } from "./agentLogin.js";

const jwt = (claims: Record<string, unknown>) =>
  ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");

describe("readAgentLogin", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "zli-login-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("reads Claude Code's account email and plan, and says signed out when there is none", async () => {
    expect(await readAgentLogin("claude-code", { home, env: {} })).toEqual({ status: "signed-out" });
    await mkdir(join(home, ".claude"));
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "kim@example.com" } }));
    await writeFile(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "secret", subscriptionType: "max" } }),
    );
    const login = await readAgentLogin("claude-code", { home, env: {} });
    expect(login).toEqual({ status: "signed-in", method: "subscription", email: "kim@example.com", plan: "max" });
    expect(JSON.stringify(login)).not.toContain("secret");
  });

  it("reads a file saved with a byte order mark, as PowerShell does", async () => {
    await writeFile(join(home, ".claude.json"), `\uFEFF${JSON.stringify({ primaryApiKey: "k" })}`);
    expect(await readAgentLogin("claude-code", { home, env: {} })).toEqual({ status: "signed-in", method: "api-key" });
  });

  it("takes an Anthropic API key as signed in", async () => {
    expect(await readAgentLogin("claude-code", { home, env: { ANTHROPIC_API_KEY: "k" } })).toEqual({
      status: "signed-in",
      method: "api-key",
    });
  });

  it("takes a token from `claude setup-token` as the plan's sign-in", async () => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k" };
    expect(await readAgentLogin("claude-code", { home, env })).toEqual({
      status: "signed-in",
      method: "subscription",
    });
  });

  it("reads Codex's ChatGPT account from its id token, and an API key without one", async () => {
    const codex = join(home, ".codex");
    await mkdir(codex);
    expect(await readAgentLogin("codex", { home, env: {} })).toEqual({ status: "signed-out" });
    await writeFile(
      join(codex, "auth.json"),
      JSON.stringify({
        tokens: {
          id_token: jwt({ email: "kim@example.com", "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } }),
          access_token: "secret",
        },
      }),
    );
    expect(await readAgentLogin("codex", { home, env: {} })).toEqual({
      status: "signed-in",
      method: "subscription",
      email: "kim@example.com",
      plan: "plus",
    });
    await writeFile(join(codex, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-1" }));
    expect(await readAgentLogin("codex", { home, env: {} })).toEqual({ status: "signed-in", method: "api-key" });
  });

  it("does not guess when Codex keeps its login in the keychain or CODEX_HOME moves it", async () => {
    const elsewhere = join(home, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
    expect(await readAgentLogin("codex", { home, env: { CODEX_HOME: elsewhere } })).toBeUndefined();
  });

  it("reads Gemini's active Google account and leaves other agents unknown", async () => {
    expect(await readAgentLogin("gemini", { home, env: {} })).toBeUndefined();
    await mkdir(join(home, ".gemini"));
    await writeFile(join(home, ".gemini", "google_accounts.json"), JSON.stringify({ active: "kim@example.com" }));
    expect(await readAgentLogin("gemini", { home, env: {} })).toEqual({
      status: "signed-in",
      email: "kim@example.com",
    });
    expect(await readAgentLogin("copilot", { home, env: {} })).toBeUndefined();
  });

  it("reads Droid, OpenCode, and Kimi Code from the files they keep", async () => {
    expect(await readAgentLogin("droid", { home, env: {} })).toEqual({ status: "signed-out" });
    await mkdir(join(home, ".factory"));
    await writeFile(join(home, ".factory", "auth.v2.keyring"), "x");
    expect(await readAgentLogin("droid", { home, env: {} })).toEqual({ status: "signed-in", method: "subscription" });
    // FACTORY_HOME_OVERRIDE moves the folder Droid keeps .factory in.
    const moved = join(home, "moved");
    expect(await readAgentLogin("droid", { home, env: { FACTORY_HOME_OVERRIDE: moved } })).toEqual({
      status: "signed-out",
    });

    expect(await readAgentLogin("opencode", { home, env: {} })).toBeUndefined();
    const data = join(home, ".local", "share", "opencode");
    await mkdir(data, { recursive: true });
    await writeFile(join(data, "auth.json"), JSON.stringify({ openrouter: { type: "api", key: "secret" } }));
    expect(await readAgentLogin("opencode", { home, env: {} })).toEqual({ status: "signed-in", method: "api-key" });
    await writeFile(join(data, "auth.json"), "{}");
    expect(await readAgentLogin("opencode", { home, env: {} })).toEqual({ status: "signed-out" });

    expect(await readAgentLogin("kimi", { home, env: {} })).toEqual({ status: "signed-out" });
    const credentials = join(home, ".kimi-code", "credentials");
    await mkdir(credentials, { recursive: true });
    await writeFile(join(credentials, "kimi-code.json"), JSON.stringify({ access_token: "secret" }));
    // A token whose sign-in never set the account up (config.toml still empty) cannot run.
    await writeFile(join(home, ".kimi-code", "config.toml"), "# This file starts empty.\n");
    expect(await readAgentLogin("kimi", { home, env: {} })).toEqual({ status: "signed-out" });
    await writeFile(
      join(home, ".kimi-code", "config.toml"),
      '[providers.managed]\ntype = "kimi"\n\n[models.kimi-k2]\nprovider = "managed"\n',
    );
    const kimi = await readAgentLogin("kimi", { home, env: {} });
    expect(kimi).toEqual({ status: "signed-in", method: "subscription" });
    expect(JSON.stringify(kimi)).not.toContain("secret");
    await writeFile(join(home, ".kimi-code", "config.toml"), '[providers.moonshot]\napi_key = "sk-key"\n');
    expect(await readAgentLogin("kimi", { home, env: {} })).toEqual({ status: "signed-in", method: "api-key" });
  });

  it("reads Grok's account email from GROK_HOME, falling back to XAI_API_KEY", async () => {
    expect(await readAgentLogin("grok", { home, env: {} })).toEqual({ status: "signed-out" });
    expect(await readAgentLogin("grok", { home, env: { XAI_API_KEY: "xai-1" } })).toEqual({
      status: "signed-in",
      method: "api-key",
    });
    const account = join(home, "accounts", "work");
    await mkdir(account, { recursive: true });
    await writeFile(
      join(account, "auth.json"),
      JSON.stringify({ "https://auth.x.ai::id": { email: "kim@example.com", refresh_token: "secret", key: "secret" } }),
    );
    expect(await readAgentLogin("grok", { home, env: {} })).toEqual({ status: "signed-out" });
    const grok = await readAgentLogin("grok", { home, env: { GROK_HOME: account } });
    expect(grok).toEqual({ status: "signed-in", method: "subscription", email: "kim@example.com" });
    expect(JSON.stringify(grok)).not.toContain("secret");
  });

  it("reads Qwen Code, Goose, GitHub Copilot, and Gemini's keychain sign-in", async () => {
    const home = await mkdtemp(join(tmpdir(), "zli-login-more-"));
    expect(await readAgentLogin("qwen", { home, env: {} })).toBeUndefined();
    await mkdir(join(home, ".qwen"), { recursive: true });
    await writeFile(
      join(home, ".qwen", "subscription_credentials.json"),
      JSON.stringify({ tokens: { access_token: "t" } }),
    );
    expect(await readAgentLogin("qwen", { home, env: {} })).toEqual({ status: "signed-in", method: "subscription" });

    expect(await readAgentLogin("goose", { home, env: {} })).toBeUndefined();
    await mkdir(join(home, ".config", "goose"), { recursive: true });
    await writeFile(join(home, ".config", "goose", "config.yaml"), "GOOSE_PROVIDER: anthropic\nGOOSE_MODEL: x\n");
    expect(await readAgentLogin("goose", { home, env: {} })).toEqual({ status: "signed-in", method: "api-key" });

    expect(await readAgentLogin("copilot", { home, env: {} })).toBeUndefined();
    expect(await readAgentLogin("copilot", { home, env: { GH_TOKEN: "gho_x" } })).toEqual({
      status: "signed-in",
      method: "subscription",
    });
    await mkdir(join(home, ".copilot"), { recursive: true });
    await writeFile(join(home, ".copilot", "config.json"), JSON.stringify({ logged_in_users: [{ login: "kim" }] }));
    expect(await readAgentLogin("copilot", { home, env: {} })).toEqual({ status: "signed-in", method: "subscription" });

    expect(await readAgentLogin("devin", { home, env: {} })).toBeUndefined();
    expect(await readAgentLogin("devin", { home, env: { WINDSURF_API_KEY: "k" } })).toEqual({
      status: "signed-in",
      method: "api-key",
    });
    const appData = join(home, "AppData", "Roaming");
    await mkdir(join(appData, "devin"), { recursive: true });
    await writeFile(join(appData, "devin", "credentials.toml"), "");
    expect(await readAgentLogin("devin", { home, env: { APPDATA: appData } })).toEqual({
      status: "signed-in",
      method: "subscription",
    });
    // Without APPDATA set, the default Windows folder under home is still found.
    expect(await readAgentLogin("devin", { home, env: {} })).toEqual({ status: "signed-in", method: "subscription" });
    await mkdir(join(home, ".local", "share", "devin"), { recursive: true });
    await writeFile(join(home, ".local", "share", "devin", "credentials.toml"), "");
    expect(await readAgentLogin("devin", { home, env: {} })).toEqual({ status: "signed-in", method: "subscription" });

    // Mistral Vibe: a key in the keyring leaves no file, so nothing on disk means ZLI cannot tell.
    expect(await readAgentLogin("vibe", { home, env: {} })).toBeUndefined();
    expect(await readAgentLogin("vibe", { home, env: { MISTRAL_API_KEY: "k" } })).toEqual({
      status: "signed-in",
      method: "api-key",
    });
    await mkdir(join(home, ".vibe"), { recursive: true });
    await writeFile(join(home, ".vibe", ".env"), "# set by vibe --setup\nMISTRAL_API_KEY='abc'\n");
    expect(await readAgentLogin("vibe", { home, env: {} })).toEqual({ status: "signed-in", method: "api-key" });
    const vibeHome = join(home, "vibe-account");
    await mkdir(vibeHome, { recursive: true });
    // Current Vibe keeps the key in the keyring and only records how it signs in.
    await writeFile(join(vibeHome, "auth_mechanism.json"), '{"version":1,"mechanism":"api_key","source":"explicit"}');
    expect(await readAgentLogin("vibe", { home, env: { VIBE_HOME: vibeHome } })).toEqual({
      status: "signed-in",
      method: "api-key",
    });
    await writeFile(join(vibeHome, "auth_mechanism.json"), '{"version":1,"mechanism":"oidc","source":"explicit"}');
    expect(await readAgentLogin("vibe", { home, env: { VIBE_HOME: vibeHome } })).toEqual({
      status: "signed-in",
      method: "subscription",
    });

    // Encrypted storage moves Gemini's token to the keychain; the chosen sign-in stays in settings.json.
    await mkdir(join(home, ".gemini"), { recursive: true });
    expect(await readAgentLogin("gemini", { home, env: {} })).toBeUndefined();
    await writeFile(
      join(home, ".gemini", "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }),
    );
    expect(await readAgentLogin("gemini", { home, env: {} })).toEqual({ status: "signed-in" });
  });

  it("reads structured Cursor status without trusting a saved but unusable login", () => {
    expect(parseCursorStatus('{"isAuthenticated":true,"email":"kim@example.com"}')).toEqual({
      status: "signed-in",
      method: "subscription",
      email: "kim@example.com",
    });
    expect(parseCursorStatus('{"isAuthenticated":false}')).toEqual({ status: "signed-out" });
    expect(
      parseCursorStatus('{"isAuthenticated":true,"message":"Logged in (unable to fetch user details)"}'),
    ).toBeUndefined();
    expect(parseCursorStatus('{"message":"Logged in"')).toBeUndefined();
  });

  it("reads what cursor-agent status prints", () => {
    expect(parseCursorStatus("\u001b[32m✓ Login successful!\nLogged in as kim@example.com\n")).toEqual({
      status: "signed-in",
      method: "subscription",
      email: "kim@example.com",
    });
    // Seen when the session could not be used at all, so it is not taken as signed in.
    expect(parseCursorStatus("Logged in (unable to fetch user details)")).toBeUndefined();
    expect(parseCursorStatus("Not logged in. Run cursor-agent login.")).toEqual({ status: "signed-out" });
    expect(parseCursorStatus("something else")).toBeUndefined();
  });

  it("ignores a malformed token", () => {
    expect(jwtClaims("not-a-jwt")).toBeUndefined();
    expect(jwtClaims("a.%%%.c")).toBeUndefined();
  });
});
