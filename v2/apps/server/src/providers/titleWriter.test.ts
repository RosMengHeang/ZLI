import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentSettings, ProviderDiscovery } from "@zli-v2/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ProviderQuestion } from "./ProviderService.js";
import { agentTitleWriter, smallModel, type TitleWriterOptions } from "./titleWriter.js";

const model = (id: string, more: object = {}) => ({ id, label: id, ...more });
const agent = (provider: string, models: ReturnType<typeof model>[] = []) =>
  ({ provider, displayName: provider, status: "found", path: `/bin/${provider}`, models }) as ProviderDiscovery;

const agents = [
  agent("claude-code"),
  agent("droid", [
    model("gpt-6-sol"),
    model("gpt-5.4-mini"),
    model("glm-5.3-flash", { reasoningEfforts: ["high", "off"] }),
  ]),
  agent("kimi", [model("kimi-k3", { isDefault: true })]),
];

let cwd: string;
beforeAll(async () => {
  cwd = await mkdtemp(join(tmpdir(), "zli-titles-"));
});
afterAll(() => rm(cwd, { recursive: true, force: true }));

function setup(
  answers: Array<string | Error>,
  options: { setting?: AgentSettings["chatTitles"]; resolveAccount?: TitleWriterOptions["resolveAccount"] } = {},
) {
  const asked: ProviderQuestion[] = [];
  const claude: unknown[] = [];
  const next = () => {
    const answer = answers.shift() ?? new Error("Nothing more to answer.");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const write = agentTitleWriter({
    setting: () => options.setting,
    discover: async () => agents,
    resolveAccount:
      options.resolveAccount ??
      (async (_provider, accountId) => (accountId ? { accountId, env: { HOME_OF: accountId } } : undefined)),
    ask: async (question) => {
      asked.push(question);
      return next();
    },
    askClaude: async (question) => {
      claude.push(question);
      return next();
    },
    cwd,
  });
  return { write, asked, claude };
}

describe("agentTitleWriter", () => {
  it("asks the chat's own agent, on the chat's account, with a small model and little reasoning", async () => {
    const { write, asked, claude } = setup(["Fix Safari sign-in"]);
    expect(await write({ message: "login broke", provider: "droid", model: "gpt-6-sol", accountId: "work" })).toBe(
      "Fix Safari sign-in",
    );
    expect(claude).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      provider: "droid",
      cwd,
      model: "glm-5.3-flash",
      reasoningEffort: "off",
      account: { accountId: "work" },
    });
    expect(asked[0]?.text).toContain("<message>\nlogin broke\n</message>");
  });

  it("tries the chat's own model when the small one fails, and never another agent", async () => {
    const { write, asked, claude } = setup([new Error("Model not on your plan"), "Fix Safari sign-in"]);
    expect(await write({ message: "hi", provider: "droid", model: "gpt-6-sol" })).toBe("Fix Safari sign-in");
    expect(asked.map((question) => question.model)).toEqual(["glm-5.3-flash", "gpt-6-sol"]);

    const failing = setup([new Error("Not signed in"), new Error("No credits")]);
    await expect(failing.write({ message: "hi", provider: "droid", model: "gpt-6-sol" })).rejects.toThrow(
      "glm-5.3-flash: Not signed in | gpt-6-sol: No credits",
    );
    expect(failing.claude).toEqual([]);
    expect(claude).toEqual([]);
  });

  it("asks once when the agent has no small model or the chat already runs one", async () => {
    const kimi = setup([new Error("no")]);
    await expect(kimi.write({ message: "hi", provider: "kimi" })).rejects.toThrow("default model: no");
    expect(kimi.asked).toHaveLength(1);
    expect(kimi.asked[0]).not.toHaveProperty("model");

    const mini = setup([new Error("no")]);
    await expect(mini.write({ message: "hi", provider: "droid", model: "gpt-5.4-mini" })).rejects.toThrow();
    expect(mini.asked.map((question) => question.model)).toEqual(["gpt-5.4-mini"]);
  });

  it("asks Claude Code directly with Haiku, then with the chat's model", async () => {
    const { write, asked, claude } = setup([new Error("Not logged in"), "Fix login"]);
    expect(
      await write({ message: "hi", provider: "claude-code", model: "claude-opus-5-5", accountId: "personal" }),
    ).toBe("Fix login");
    expect(asked).toEqual([]);
    expect(claude).toMatchObject([
      { model: "haiku", account: { accountId: "personal" } },
      { model: "claude-opus-5-5", account: { accountId: "personal" } },
    ]);
  });

  it("takes an answer to the message as a failure", async () => {
    const { write, asked } = setup(["Sure, I can help with that. ".repeat(6), "Fix login"]);
    expect(await write({ message: "hi", provider: "droid", model: "gpt-6-sol" })).toBe("Fix login");
    expect(asked).toHaveLength(2);
  });

  it("follows the setting: off, or one agent for every chat on its default account", async () => {
    const off = setup(["x"], { setting: { mode: "off" } });
    expect(await off.write({ message: "hi", provider: "droid" })).toBeUndefined();
    expect(off.asked).toEqual([]);

    const picked = setup([new Error("no"), "Fix login"], {
      setting: { mode: "agent", provider: "droid", model: "gpt-5.4-mini" },
    });
    await picked.write({ message: "hi", provider: "claude-code", model: "claude-opus-5-5", accountId: "personal" });
    expect(picked.claude).toEqual([]);
    expect(picked.asked.map((question) => [question.provider, question.model, question.account])).toEqual([
      ["droid", "gpt-5.4-mini", undefined],
      ["droid", undefined, undefined],
    ]);
  });

  it("does not fall back to the usual login when the chat's account was removed", async () => {
    const { write, asked } = setup(["x"], {
      resolveAccount: async () => {
        throw new Error("The account for this agent was removed.");
      },
    });
    await expect(write({ message: "hi", provider: "droid", accountId: "gone" })).rejects.toThrow("was removed");
    expect(asked).toEqual([]);
  });

  it("says when the agent is not installed", async () => {
    await expect(setup([]).write({ message: "hi", provider: "codex" })).rejects.toThrow("codex was not found.");
  });
});

describe("smallModel", () => {
  const pick = (provider: string, ids: string[], current?: string) =>
    smallModel({ provider: provider as "codex", models: ids.map((id) => model(id)) }, current);

  it("finds a small model by a name that stands alone", () => {
    expect(pick("codex", ["gpt-6-sol", "gpt-6-luna", "gpt-5.4-mini"])).toBe("gpt-6-luna");
    expect(pick("gemini", ["gemini-3-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"])).toBe("gemini-2.5-flash-lite");
    expect(pick("kimi", ["gemini-3-pro", "MiniMax-M3", "kimi-k3"])).toBeUndefined();
    expect(pick("codex", ["gpt-5-nano-image", "gpt-6-sol"])).toBeUndefined();
  });

  it("stays with the service the person uses when one agent reaches several", () => {
    const ids = ["openai/gpt-5-nano", "anthropic/claude-opus", "anthropic/claude-haiku"];
    expect(pick("opencode", ids, "anthropic/claude-opus")).toBe("anthropic/claude-haiku");
    expect(pick("opencode", ids, "zai/glm-5")).toBeUndefined();
    expect(pick("opencode", ids)).toBeUndefined();
  });
});
