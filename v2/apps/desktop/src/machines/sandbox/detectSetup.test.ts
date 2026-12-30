import { describe, expect, it } from "vitest";

import { envValues, ownCommands, type ProjectFiles, parseEnv, suggestSetup } from "./detectSetup.js";

const project = (files: Record<string, string>): ProjectFiles => ({
  names: new Set(Object.keys(files)),
  text: (name) => files[name],
});

describe("suggestSetup", () => {
  it("installs with the package manager the lockfile belongs to, at the version the project pins", () => {
    const found = suggestSetup(
      project({ "pnpm-lock.yaml": "", "package.json": JSON.stringify({ packageManager: "pnpm@10.4.1+sha512.ab" }) }),
    );
    expect(found.commands).toEqual([
      "command -v pnpm >/dev/null || npm install -g pnpm@10.4.1",
      "pnpm install --frozen-lockfile",
    ]);
    expect(found.reasons).toEqual([{ file: "pnpm-lock.yaml", means: "Installs with pnpm" }]);
  });

  it("does not put a version from package.json into a command unless it is a plain version", () => {
    const { commands } = suggestSetup(
      project({ "pnpm-lock.yaml": "", "package.json": JSON.stringify({ packageManager: "pnpm@1.0.0; rm -rf ~" }) }),
    );
    expect(commands.join("\n")).not.toContain("rm -rf");
  });

  it("leaves the commands to zli.json when the project has its own", () => {
    const files = project({
      "zli.json": JSON.stringify({ version: 1, worktree: { setup: ["make deps"] } }),
      "package-lock.json": "{}",
    });
    expect(ownCommands(files)).toEqual(["make deps"]);
    expect(suggestSetup(files)).toMatchObject({ ownSetup: true, commands: [], packages: [] });
  });

  it("asks for values that look secret or empty, and says which this computer has", () => {
    const { secrets } = suggestSetup(
      project({
        ".env.example": "PORT=3000\nAPI_KEY=\nDATABASE_URL=postgres://localhost/dev\nSITE_NAME=<your site>\n",
        ".env": "API_KEY=abc\n",
      }),
    );
    expect(secrets).toEqual([
      { name: "API_KEY", inEnvFile: true },
      { name: "DATABASE_URL", inEnvFile: false },
      { name: "SITE_NAME", inEnvFile: false },
    ]);
  });

  it("combines languages, and suggests nothing for a folder it does not know", () => {
    const both = suggestSetup(project({ "package-lock.json": "{}", "requirements.txt": "" }));
    expect(both.packages).toEqual(["python3", "python3-venv"]);
    expect(both.commands[0]).toBe("npm ci");
    expect(suggestSetup(project({ "README.md": "" }))).toEqual({
      packages: [],
      commands: [],
      secrets: [],
      reasons: [],
      ownSetup: false,
    });
  });
});

describe("env files", () => {
  it("reads quotes, exports, and comments", () => {
    expect([...parseEnv(`export A="x # y"\nB='z' # note\nC=plain # note\n# D=1\nbad line\nE=a#b`)]).toEqual([
      ["A", "x # y"],
      ["B", "z"],
      ["C", "plain"],
      ["E", "a#b"],
    ]);
  });

  it("lets .env.local win over .env", () => {
    expect(envValues(project({ ".env": "A=1\nB=2", ".env.local": "A=3" }))).toEqual(
      new Map([
        ["A", "3"],
        ["B", "2"],
      ]),
    );
  });
});
