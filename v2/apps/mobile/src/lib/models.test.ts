import { describe, expect, it } from "vitest";

import { type FoundProvider, filterModelOptions, modelOptionsFor } from "./models.js";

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
