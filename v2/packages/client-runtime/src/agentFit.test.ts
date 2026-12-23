import type { ProviderDiscovery } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { agentFit, readyAgents } from "./agentFit.js";

const claude = (extra: object = {}): ProviderDiscovery =>
  ({
    provider: "claude-code",
    displayName: "Claude Code",
    status: "found",
    path: "/usr/bin/claude",
    login: { status: "signed-in" },
    models: [{ id: "opus", label: "Opus", reasoningEfforts: ["low", "high"] }],
    ...extra,
  }) as ProviderDiscovery;
const missing = {
  provider: "codex",
  displayName: "Codex",
  status: "missing",
  reason: "Not found",
} as ProviderDiscovery;
const at = "2026-12-23T00:00:00.000Z";
const wanted = { provider: "claude-code", model: "opus", reasoningEffort: "high" as const };

describe("agentFit", () => {
  it.each([
    ["the same agent is signed in with the model", [claude()], { kind: "ready", loginUnknown: false }],
    ["the agent is not installed", [missing], { kind: "missing" }],
    ["the machine never heard of the agent", [], { kind: "missing" }],
    ["it is signed out", [claude({ login: { status: "signed-out" } })], { kind: "signed-out" }],
    [
      "its last run said it was signed out, though its files say otherwise",
      [claude({ problem: { kind: "signed-out", message: "Expired", at } })],
      { kind: "signed-out" },
    ],
    [
      "its account has no plan",
      [claude({ problem: { kind: "no-plan", message: "No credits", at } })],
      { kind: "no-plan", message: "No credits" },
    ],
    ["the sign-in cannot be read", [claude({ login: undefined })], { kind: "ready", loginUnknown: true }],
    [
      "the model is not there",
      [claude({ models: [{ id: "sonnet", label: "Sonnet" }] })],
      { kind: "model-missing", model: "opus" },
    ],
    ["it does not list models", [claude({ models: undefined })], { kind: "ready", loginUnknown: false }],
    [
      "the reasoning level is not there",
      [claude({ models: [{ id: "opus", label: "Opus", reasoningEfforts: ["low"] }] })],
      { kind: "ready", loginUnknown: false, effortDropped: "high" },
    ],
  ])("when %s", (_name, providers, expected) => {
    expect(agentFit(wanted, providers as ProviderDiscovery[])).toEqual(expected);
  });

  it("offers only agents that can start", () => {
    const signedOut = claude({ provider: "droid", login: { status: "signed-out" } });
    expect(readyAgents([missing, signedOut, claude()]).map((entry) => entry.provider)).toEqual(["claude-code"]);
  });
});
