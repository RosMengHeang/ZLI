import { describe, expect, it } from "vitest";

import { type FoundProvider, filterModelOptions, modelOptionsFor, providerAccountsFromReadings } from "./models.js";

const codex: FoundProvider = {
  provider: "codex",
  displayName: "Codex",
  status: "found",
  path: "/usr/bin/codex",
  models: [
    { id: "gpt-5.4", label: "GPT-5.4", isDefault: true },
    { id: "o4-mini", label: "o4 mini" },
  ],
};

const claude: FoundProvider = {
  provider: "claude-code",
  displayName: "Claude Code",
  status: "found",
  path: "/usr/bin/claude",
  models: [
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
  ],
};

describe("modelOptionsFor", () => {
  it("adds Default model only when the provider did not flag a default", () => {
    expect(modelOptionsFor(codex).map((option) => option.label)).toEqual(["GPT-5.4", "o4 mini"]);
    expect(modelOptionsFor(claude).map((option) => option.label)).toEqual([
      "Default model",
      "Claude Sonnet 4.6",
      "Claude Opus 4.6",
    ]);
  });
});

describe("filterModelOptions", () => {
  it("lists only the active provider when the search query is empty", () => {
    expect(filterModelOptions([codex, claude], "codex", "").map((option) => option.id)).toEqual(["gpt-5.4", "o4-mini"]);
  });

  it("searches across all providers by label, id, and provider name", () => {
    expect(filterModelOptions([codex, claude], "codex", "sonnet").map((option) => option.id)).toEqual([
      "claude-sonnet-4-6",
    ]);
    expect(filterModelOptions([codex, claude], "claude-code", "codex mini").map((option) => option.id)).toEqual([
      "o4-mini",
    ]);
  });
});

describe("providerAccountsFromReadings", () => {
  const readings = [
    { provider: "codex", accountId: "usual" },
    { provider: "codex", accountId: "8d1f", plan: "Pro" },
    { provider: "codex", accountId: "8d1f", plan: "Pro" },
    { provider: "droid", accountId: "77ab" },
  ] as const;

  it("lists each login once, under the name the desktop gives it", () => {
    const names = [
      { id: "8d1f", label: "Work" },
      { id: "77ab", label: "Client A" },
    ];
    expect(providerAccountsFromReadings(readings, names)).toEqual([
      { provider: "codex", accountId: "usual", label: "Usual login" },
      { provider: "codex", accountId: "8d1f", label: "Work", plan: "Pro" },
      { provider: "droid", accountId: "77ab", label: "Client A" },
    ]);
  });

  it("never shows an ID when the desktop does not send the names", () => {
    expect(providerAccountsFromReadings(readings, []).map((account) => account.label)).toEqual([
      "Usual login",
      "Saved login",
      "Saved login",
    ]);
  });
});
