import { type Account, type ProviderDiscovery, withoutRoutes } from "@zli-v2/contracts";
import { THEME_IDS, THEMES } from "@zli-v2/ui/themes";
import { describe, expect, it } from "vitest";

import {
  buildModelCatalog,
  hideRoutes,
  loginNames,
  matchModels,
  type ModelRoute,
  mentionText,
  modelSpans,
  nameSpans,
  revealRoutes,
} from "./modelMentions.js";

/** The web package has no Node types, and Vitest hands CSS imports over empty. */
const nodeImport = (name: string) => import(/* @vite-ignore */ name);
const readStyles = async () => {
  const fs = (await nodeImport("node:fs")) as { readFileSync(path: URL, encoding: string): string };
  return fs.readFileSync(new URL("./modelMentions.css", import.meta.url), "utf8");
};

const providers = [
  {
    provider: "claude-code",
    displayName: "Claude Code",
    status: "found",
    models: [
      { id: "default", label: "Default (recommended)" },
      { id: "sonnet", label: "Claude Sonnet 5" },
      { id: "opus", label: "Claude Opus 5.6", isDefault: true },
    ],
  },
  {
    provider: "codex",
    displayName: "Codex",
    status: "found",
    models: [
      { id: "gpt-6.3", label: "GPT-6.3" },
      { id: "gpt-6.3-astra", label: "GPT-6.3-Astra" },
    ],
  },
  {
    provider: "cursor-agent",
    displayName: "Cursor",
    status: "found",
    models: [
      { id: "auto", label: "Auto" },
      { id: "claude-opus-5-6", label: "Claude Opus 5.6" },
    ],
  },
  { provider: "gemini", displayName: "Gemini CLI", status: "missing" },
] as unknown as ProviderDiscovery[];

const catalog = buildModelCatalog(providers, "codex");
const found = (text: string) => modelSpans(text, catalog).map((span) => text.slice(span.start, span.end));

describe("model names in messages", () => {
  it("lists each model once, the chat's own agent first, without the automatic choices", () => {
    expect(catalog.models.map((model) => model.label)).toEqual([
      "GPT-6.3",
      "GPT-6.3-Astra",
      "Claude Sonnet 5",
      "Claude Opus 5.6",
    ]);
    expect(catalog.models.at(-1)?.routes).toEqual([
      { provider: "claude-code", model: "opus", agent: "Claude Code", accountId: "usual", account: undefined },
      { provider: "cursor-agent", model: "claude-opus-5-6", agent: "Cursor", accountId: "usual", account: undefined },
    ]);
  });

  it("lists a model once when agents write its name differently, and reads either name", () => {
    const list = (provider: string, displayName: string, ...labels: string[]) =>
      ({
        provider,
        displayName,
        status: "found",
        models: labels.map((label) => ({ id: label, label })),
      }) as unknown as ProviderDiscovery;
    const real = [
      list("cursor-agent", "Grok Build", "claude-opus-5-6", "claude-opus-5-5"),
      list("claude-code", "Claude Code", "Opus 5.6", "Opus 5.5"),
      list("opencode", "OpenCode", "anthropic/claude-opus-5-6", "openrouter/anthropic/claude-opus-5-6"),
    ];
    // Whichever agent the chat runs on, the list and the sent message must agree.
    for (const own of ["cursor-agent", "claude-code", "opencode"]) {
      const { models } = buildModelCatalog(real, own);
      expect(models.map((model) => model.label).sort()).toEqual([
        "Opus 5.5",
        "Opus 5.6",
        "openrouter/anthropic/claude-opus-5-6",
      ]);
      expect(models.find((model) => model.label === "Opus 5.6")?.routes).toHaveLength(3);
    }
    const text =
      "@Opus 5.6 · Grok Build [cursor-agent/usual/claude-opus-5-6] or @claude-opus-5-6 · Claude Code [claude-code/usual/opus]";
    expect(modelSpans(text, buildModelCatalog(real)).map((span) => [span.model.label, span.route])).toEqual([
      ["Opus 5.6", " · Grok Build [cursor-agent/usual/claude-opus-5-6]"],
      ["claude-opus-5-6", " · Claude Code [claude-code/usual/opus]"],
    ]);
  });

  it("offers only the logins that can run", () => {
    const work = { id: "acct-work", provider: "droid", label: "Work", kind: "api-key" } as Account;
    const droid = { provider: "droid", displayName: "Droid", status: "found" } as ProviderDiscovery;
    const signedOut = { ...droid, login: { status: "signed-out" } } as ProviderDiscovery;
    const off = (accounts: string[]) => ({ agents: [], accounts });
    const usual = { id: "usual" };
    const saved = { id: "acct-work", name: "Work" };
    expect(loginNames(droid, [], off([]))).toEqual([usual]);
    expect(loginNames(droid, [work], off([]))).toEqual([{ ...usual, name: "Usual login" }, saved]);
    expect(loginNames(droid, [work], off(["droid:acct-work"]))).toEqual([usual]);
    expect(loginNames(droid, [work], off(["droid:usual"]))).toEqual([saved]);
    expect(loginNames(signedOut, [work], off([]))).toEqual([saved]);
    expect(loginNames(signedOut, [], off([]))).toEqual([]);
    // Two accounts can share a name, even the usual login's.
    const twins = [work, { ...work, id: "acct-2" }, { ...work, id: "acct-3", label: "Usual login" }];
    const named = [...twins.slice(0, 2), { ...work, id: "acct-4", label: "Work (1)" }];
    expect(loginNames(droid, named, off(["droid:usual"])).map((login) => login.name)).toEqual([
      "Work (2)",
      "Work (3)",
      "Work (1)",
    ]);
    expect(loginNames(droid, twins, off([])).map((login) => login.name)).toEqual([
      "Usual login (1)",
      "Work (1)",
      "Work (2)",
      "Usual login (2)",
    ]);
  });

  it("takes the route from its ids, whatever the account is called or typed after it", () => {
    const model = catalog.models.find((entry) => entry.label === "Claude Opus 5.6");
    if (!model) throw new Error("Expected the model.");
    for (const account of ["Work", "Work · EU", "Work [old]", "a@b.co", "@home", "Usual login"]) {
      const text = mentionText(model, {
        provider: "droid",
        model: "a/opus[1m]",
        agent: "Droid",
        accountId: "acct-1",
        account,
      });
      const [span, ...others] = modelSpans(`Ask ${text} 2 things`, catalog);
      expect(others).toEqual([]);
      expect([span?.start, span?.end], account).toEqual([4, 4 + text.length]);
      expect(span?.route).toMatch(/ \[droid\/acct-1\/a%2Fopus%5B1m%5D\]$/u);
      expect(withoutRoutes(`Ask ${text} 2 things`)).toBe("Ask @Claude Opus 5.6 2 things");
    }
    // A name with the mark in it does not end early.
    const odd = mentionText({ ...model, label: "Claude · Pro" }, { ...model.routes[0], account: "Work" } as ModelRoute);
    expect(withoutRoutes(odd)).toBe("@Claude - Pro");
    // Words alone are not a pick from the list.
    expect(modelSpans("@Claude Opus 5.6 · Droid · Work", catalog).map((span) => span.route)).toEqual([""]);
    // A model no agent lists any more still reads as one.
    expect(modelSpans("@Old One · Droid [droid/usual/old]", buildModelCatalog(undefined))[0]?.model.label).toBe(
      "Old One",
    );
  });

  it("reads a pick after another mention, and nothing that only looks like one", () => {
    const pick = "@Claude Opus 5.6 · Droid · Work [droid/acct-1/opus]";
    expect(withoutRoutes(`@Bob · please ask ${pick}`)).toBe("@Bob · please ask @Claude Opus 5.6");
    for (const text of ["See @team · docs [src/main]", "See @team · docs [src/main/app]", "@a · b [droid/usual/%zz]"])
      expect(withoutRoutes(text)).toBe(text);
  });

  it("reads a long text without a route in a straight line", () => {
    const time = (length: number) => {
      const text = "@a · ".repeat(length);
      const start = performance.now();
      withoutRoutes(text);
      return performance.now() - start;
    };
    time(2_000);
    expect(time(80_000)).toBeLessThan(500);
  });

  it("hides each route in the message box without moving a letter, and gives every one back", () => {
    const text =
      "Ask @Claude Opus 5.6 · Claude Code [claude-code/usual/opus] and @Claude Opus 5.6 · Cursor [cursor-agent/usual/claude-opus-5-6], not @GPT-6.3";
    const shown = hideRoutes(text, nameSpans(text, modelSpans(text, catalog), new Set()));
    expect(shown).toHaveLength(text.length);
    expect(shown.replace(/[\ufe00-\ufe0f]/gu, "")).toBe("Ask @Claude Opus 5.6 and @Claude Opus 5.6, not @GPT-6.3");
    expect(shown.indexOf("not")).toBe(text.indexOf("not"));
    expect(revealRoutes(shown)).toBe(text);
    expect(hideRoutes(revealRoutes(shown), nameSpans(text, modelSpans(text, catalog), new Set()))).toBe(shown);
    // An emoji's own selector is left alone.
    expect(revealRoutes("ok \u2764\ufe0f")).toBe("ok \u2764\ufe0f");
  });

  it("drops the route of a name that was edited, and keeps the others", () => {
    const text =
      "Ask @Claude Opus 5.6 · Claude Code [claude-code/usual/opus] and @GPT-6.3 · Codex [codex/usual/gpt-6.3] now";
    const shown = hideRoutes(text, nameSpans(text, modelSpans(text, catalog), new Set()));
    const edited = shown.replace("Opus", "Sonnet");
    const draft = "Ask @Claude Sonnet 5.6 and @GPT-6.3 · Codex [codex/usual/gpt-6.3] now";
    expect(revealRoutes(edited)).toBe(draft);
    // Undo brings the name back, and its route with it.
    expect(revealRoutes(shown)).toBe(text);
  });

  it("leaves a tag alone when its model id is not one an agent could be given", () => {
    for (const id of ["%20", "%0Aopus", "opus%20", "a".repeat(201), "%zz"]) {
      const text = `Ask @Something · Droid [droid/usual/${id}]`;
      expect(withoutRoutes(text), id).toBe(text);
    }
  });

  it("leaves where a model runs out of a title", () => {
    expect(withoutRoutes("Get @Claude Opus 5.6 · Cursor [cursor-agent/usual/claude-opus-5-6] to review")).toBe(
      "Get @Claude Opus 5.6 to review",
    );
    expect(withoutRoutes("Docs · Cursor [a/b]")).toBe("Docs · Cursor [a/b]");
  });

  it("finds whole names only, the longest that fits", () => {
    expect(found("Get @Claude Opus 5.6 to review, then @GPT-6.3-Astra.\n(@GPT-6.3)")).toEqual([
      "@Claude Opus 5.6",
      "@GPT-6.3-Astra",
      "@GPT-6.3",
    ]);
    expect(found("@Claude Opus 5.61 @GPT-6.3.1 @GPT-6.3-Mini me@GPT-6.3 Claude Opus 5.6 @Auto")).toEqual([]);
    expect(modelSpans("@GPT-6.3", buildModelCatalog(undefined))).toEqual([]);
  });

  it("matches the start of any word, with or without the spaces", () => {
    const labels = (query: string) => matchModels(query, catalog.models).map((model) => model.label);
    expect(labels("opus")).toEqual(["Claude Opus 5.6"]);
    expect(labels("opus5.6")).toEqual(["Claude Opus 5.6"]);
    expect(labels("claude")).toEqual(["Claude Sonnet 5", "Claude Opus 5.6"]);
    expect(labels("claude.md")).toEqual([]);
    expect(labels("pus")).toEqual([]);
    // Nothing typed: one for each agent, its default when it says.
    expect(labels("")).toEqual(["GPT-6.3", "Claude Opus 5.6"]);
  });

  it.each(THEME_IDS)("keeps names readable on every surface in %s", async (id) => {
    const inks = [...(await readStyles()).matchAll(/--mention-ink: light-dark\((#\w{6}), (#\w{6})\)/gu)];
    expect(inks).toHaveLength(2);
    const { scheme, tokens } = THEMES[id];
    for (const [, light, dark] of inks) {
      const ink = (scheme === "dark" ? dark : light) ?? "";
      for (const surface of ["--zli-canvas", "--zli-surface", "--zli-raised", "--zli-overlay"])
        expect(contrast(ink, tokens[surface] ?? ""), `${ink} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
    const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [low = 0, high = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

describe("skills and links in messages", () => {
  const skills = new Set(["review"]);
  const names = (text: string) =>
    nameSpans(text, modelSpans(text, catalog), skills).map((span) => [span.kind, text.slice(span.start, span.end)]);

  it("finds models, known skills, and links in order, and leaves prices, variables, and unknown names as text", () => {
    expect(names("$review https://a.com/x, with @GPT-6.3 for $5 in $HOME or $reviewer. https://")).toEqual([
      ["skill", "$review"],
      ["link", "https://a.com/x"],
      ["model", "@GPT-6.3"],
    ]);
  });

  it("holds a skill and a link at the same length, and gives the words behind them back", () => {
    const text = "$review https://a.com/x and http://localhost:3000";
    const shown = hideRoutes(text, nameSpans(text, [], skills));
    expect(shown).toHaveLength(text.length);
    expect(shown.replace(/[\ufe00-\ufe0f]/gu, "")).toBe("\uff04review htta.com/x and httlocalhost:3000");
    expect(revealRoutes(shown)).toBe(text);
  });
});
