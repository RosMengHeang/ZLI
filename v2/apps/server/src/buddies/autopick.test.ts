import type { ProviderDiscovery, TaskProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { candidatesFor, modelTier, pickEngine, profileJob, qualityFor, trackRecords } from "./autopick.js";

const providers: ProviderDiscovery[] = [
  {
    provider: "claude-code",
    displayName: "Claude Code",
    status: "found",
    path: "claude",
    models: [
      { id: "claude-haiku-5-5", label: "Haiku" },
      { id: "claude-sonnet-5-5", label: "Sonnet", reasoningEfforts: ["low", "medium", "high"], isDefault: true },
      { id: "claude-opus-5-5", label: "Opus", reasoningEfforts: ["low", "medium", "high"] },
    ],
  },
  {
    provider: "codex",
    displayName: "Codex",
    status: "found",
    path: "codex",
    models: [{ id: "gpt-5.2-codex", label: "GPT" }],
  },
  { provider: "gemini", displayName: "Gemini", status: "missing", reason: "not installed" },
];
const auto = { engine: { mode: "auto" as const }, permissionMode: "full-access" as const };
const now = "2026-11-15T09:00:00.000Z";

describe("profileJob", () => {
  it("reads the kind, size and risk of a job", () => {
    expect(profileJob({ goal: "Fix the typo in README.md" })).toMatchObject({ kind: "docs", size: "s", risk: "low" });
    expect(profileJob({ goal: "Fix the login crash" })).toMatchObject({ kind: "bugfix", risk: "high" });
    expect(profileJob({ goal: "Refactor every API route to the new client" })).toMatchObject({
      kind: "refactor",
      size: "l",
    });
    expect(profileJob({ goal: "anything", kind: "review" }).kind).toBe("review");
    expect(profileJob({ goal: "Why does the total load twice?" }).kind).toBe("question");
    for (const goal of ["Can you add dark mode?", "How about dark mode?", "Why not add dark mode?"])
      expect(profileJob({ goal }).kind, goal).toBe("feature");
    for (const goal of [
      "Review the open pull request",
      "Please review my diff",
      "Do a code review of the cart",
      "Give the login code a quick review",
      "Check my change",
      "Review the changes in the last commit",
    ])
      expect(profileJob({ goal }).kind, goal).toBe("review");
    // A read-only job could not do any of these.
    for (const goal of [
      "Fix cart.js and finish with a pull request for review.",
      "Add a CONTACT.md, then open a pull request for review.",
      "Add a page where customers review a product",
      "Do the login form, then ask for a review",
      "Do the login form and ask for a review",
      "Do the review page",
      "Review the cart code and make it faster",
      "Review the texts, then write better ones",
      "Look over the README and improve it",
      "Review the button colors. Change them to blue",
      "Review the cart and fix what is wrong",
    ])
      expect(profileJob({ goal }).kind, goal).not.toBe("review");
    expect(profileJob({ goal: "Make the settings page layout tidy" })).toMatchObject({
      kind: "ui",
      needsBrowser: true,
    });
  });
});

describe("pickEngine", () => {
  const candidates = candidatesFor(providers, auto);

  it("leaves out agents that are missing", () => {
    expect(candidates.some((candidate) => candidate.provider === "gemini")).toBe(false);
    expect(modelTier("claude-opus-5-5")).toBe(3);
    expect(modelTier("claude-haiku-5-5")).toBe(1);
  });

  it("uses a strong model for a big risky job and a light one for a typo", () => {
    const big = pickEngine({
      buddy: auto,
      profile: profileJob({ goal: "Rewrite the whole auth flow" }),
      candidates,
      records: new Map(),
      quality: "balanced",
      now,
    });
    expect(modelTier(big?.model)).toBe(3);
    expect(big?.effort).toBe("high");
    const small = pickEngine({
      buddy: auto,
      profile: profileJob({ goal: "Fix a typo in docs" }),
      candidates,
      records: new Map(),
      quality: "balanced",
      now,
    });
    expect(modelTier(small?.model)).toBe(1);
    expect(small?.reason).toMatch(/^Small docs/u);
  });

  it("drops an agent near its limit and excludes one past 95%", () => {
    const profile = profileJob({ goal: "Rewrite the whole auth flow" });
    const near = pickEngine({
      buddy: auto,
      profile,
      candidates,
      records: new Map(),
      quality: "balanced",
      used: new Map([["claude-code", 85]]),
      now,
    });
    expect(near?.provider).toBe("codex");
    const past = pickEngine({
      buddy: auto,
      profile,
      candidates,
      records: new Map(),
      quality: "balanced",
      used: new Map([
        ["claude-code", 96],
        ["codex", 96],
      ]),
      now,
    });
    expect(past).toBeUndefined();
  });

  it("lets a track record outweigh the starting table", () => {
    const profile = profileJob({ goal: "Add a settings toggle for dark mode" });
    const done = (index: number, model: string, status: TaskProjection["status"]): TaskProjection => ({
      taskId: `t${index}`,
      buddyId: "b",
      projectId: "p",
      kind: "job",
      goal: "x",
      origin: { kind: "chat" },
      picks: [],
      handoffDepth: 0,
      status,
      questions: [],
      revisions: [],
      reviews: [],
      profile,
      pick: { provider: "claude-code", model, permissionMode: "full-access", reason: "r", source: "auto", at: now },
      createdAt: now,
      updatedAt: now,
    });
    const tasks = [
      ...Array.from({ length: 8 }, (_, index) => done(index, "claude-sonnet-5-5", "failed")),
      ...Array.from({ length: 8 }, (_, index) => done(index + 10, "claude-haiku-5-5", "ready")),
    ];
    const pick = pickEngine({
      buddy: auto,
      profile,
      candidates,
      records: trackRecords(tasks),
      quality: "balanced",
      now,
    });
    expect(pick?.model).not.toBe("claude-sonnet-5-5");
  });

  it("keeps a locked buddy on its model and never raises the permission", () => {
    const locked = {
      engine: { mode: "locked" as const, provider: "codex" as const },
      permissionMode: "supervised" as const,
    };
    const pick = pickEngine({
      buddy: locked,
      profile: profileJob({ goal: "Rewrite the whole auth flow" }),
      candidates: candidatesFor(providers, locked),
      records: new Map(),
      quality: "best",
      now,
    });
    expect(pick).toMatchObject({ provider: "codex", source: "locked", permissionMode: "supervised" });
  });

  it("starts with the agent a buddy prefers, and has the others to fall back on", () => {
    const prefers = {
      engine: { mode: "prefer" as const, provider: "codex" as const },
      permissionMode: "full-access" as const,
    };
    const all = candidatesFor(providers, prefers);
    expect(new Set(all.map((candidate) => candidate.provider))).toEqual(new Set(["claude-code", "codex"]));
    const pick = (exclude?: string) =>
      pickEngine({
        buddy: prefers,
        // Claude Code's strong model would win this on its score.
        profile: profileJob({ goal: "Rewrite the whole auth flow" }),
        candidates: all,
        records: new Map(),
        quality: "best",
        exclude: (candidate) => candidate.provider === exclude,
        now,
      })?.provider;
    expect(pick()).toBe("codex");
    expect(pick("codex")).toBe("claude-code");
  });

  it("locks a buddy set to an agent's Default to the default model, not a scored pick", () => {
    const lockedDefault = {
      engine: { mode: "locked" as const, provider: "claude-code" as const },
      permissionMode: "full-access" as const,
    };
    const defaults = candidatesFor(providers, lockedDefault);
    expect(defaults.map((candidate) => candidate.model)).toEqual(["claude-sonnet-5-5"]);
    const pick = pickEngine({
      buddy: lockedDefault,
      profile: profileJob({ goal: "Fix a typo in docs" }),
      candidates: defaults,
      records: new Map(),
      quality: "balanced",
      now,
    });
    expect(pick?.model).toBe("claude-sonnet-5-5");
    expect(pick?.source).toBe("locked");
  });

  it("lets reviews pick freely again", () => {
    const review = pickEngine({
      buddy: auto,
      profile: profileJob({ goal: "x", kind: "review" }),
      candidates,
      records: new Map(),
      quality: "balanced",
      now,
    });
    expect(review?.permissionMode).toBe("read-only");
  });
});

describe("qualityFor", () => {
  it("uses the buddy's own Auto level, else the team's", () => {
    expect(qualityFor({ engine: { mode: "auto", quality: "best" } }, { quality: "save" })).toBe("best");
    expect(qualityFor({ engine: { mode: "auto" } }, { quality: "save" })).toBe("save");
    expect(qualityFor({ engine: { mode: "auto" } }, undefined)).toBe("balanced");
    expect(qualityFor({ engine: { mode: "prefer", provider: "codex" } }, { quality: "best" })).toBe("best");
  });
});
