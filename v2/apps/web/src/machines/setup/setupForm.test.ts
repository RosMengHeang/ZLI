import type { SandboxSetup } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { draftOf, EMPTY_DRAFT, keptLimit, readDraft, type SetupDraft } from "./setupForm.js";

const saved: SandboxSetup = {
  repo: "octocat/hello",
  packages: [],
  commands: [],
  websites: [],
  secretNames: ["KEY"],
  hasGitHubToken: true,
};
const read = (patch: Partial<SetupDraft>) => readDraft({ ...EMPTY_DRAFT, repo: "octocat/hello", ...patch });

describe("readDraft", () => {
  it("reads a pasted GitHub address and tidies the lists", () => {
    expect(
      read({
        repo: " https://github.com/octocat/hello.git ",
        packages: "ripgrep, jq  jq",
        commands: "npm ci\r\n\r\n  npm run build ",
        limited: true,
        websites: "https://Docs.Example.com/a\n*.docs.example.com",
      }),
    ).toEqual({
      save: {
        repo: "octocat/hello",
        packages: ["ripgrep", "jq"],
        commands: ["npm ci", "npm run build"],
        websites: ["docs.example.com"],
        secrets: [],
      },
    });
  });

  it("sends a token only when typed, and null only when it is to be forgotten", () => {
    expect(read({ token: " github_pat_x " })).toMatchObject({ save: { githubToken: "github_pat_x" } });
    expect(read({ forgetToken: true })).toMatchObject({ save: { githubToken: null } });
    expect(read({})).not.toHaveProperty("save.githubToken");
  });

  it.each([
    [{ repo: "hello" }, "repo"],
    [{ packages: "Rip;grep" }, "packages"],
    [{ secrets: [{ key: 0, name: "1A", value: "x", saved: false }] }, "secrets"],
    [{ secrets: [{ key: 0, name: "PATH", value: "x", saved: false }] }, "secrets"],
    [{ secrets: [{ key: 0, name: "KEY", value: "", saved: false }] }, "secrets"],
    [
      {
        secrets: [
          { key: 0, name: "KEY", value: "a", saved: false },
          { key: 1, name: "KEY", value: "b", saved: false },
        ],
      },
      "secrets",
    ],
    [{ limited: true, websites: "localhost" }, "websites"],
    [{ commands: Array.from({ length: 31 }, () => "true").join("\n") }, "commands"],
  ] as const)("names the field to fix: %j", (patch, field) => {
    expect(read(patch as Partial<SetupDraft>)).toMatchObject({ problem: { field } });
  });

  it("keeps a saved secret whose value was not typed again", () => {
    expect(readDraft(draftOf(saved))).toMatchObject({ save: { secrets: [{ name: "KEY" }], websites: [] } });
  });

  it("keeps a saved website limit where the service has none, also when the repository was typed by hand", () => {
    const limited = { ...saved, websites: ["docs.example.com"] };
    const websites = { save: { websites: ["docs.example.com"] } };
    expect(readDraft(keptLimit(draftOf(limited), limited, false) ?? EMPTY_DRAFT)).toMatchObject(websites);
    const typed = { ...EMPTY_DRAFT, repo: "octocat/hello" };
    expect(readDraft(keptLimit(typed, limited, false) ?? EMPTY_DRAFT)).toMatchObject(websites);
    expect(keptLimit(typed, undefined, false)).toBeUndefined();
    expect(keptLimit(draftOf(limited), limited, true)).toBeUndefined();
  });
});
