import { describe, expect, it } from "vitest";

import {
  cleanProjectNotes,
  ProjectNotes,
  projectNotesContext,
  redactSecrets,
  sectionsWithSecrets,
  withProjectNotes,
} from "./projectNotes.js";

describe("project notes", () => {
  it("drops blank sections and removes the field when nothing is left", () => {
    expect(cleanProjectNotes({ tests: "  pnpm test  ", files: "   " })).toEqual({ tests: "pnpm test" });
    const project = { projectId: "p", notes: { tests: "old" } };
    expect(withProjectNotes(project, { tests: "" }, "2026-12-13T00:00:00.000Z")).toEqual({ projectId: "p" });
    expect(withProjectNotes(project, { tests: "new" }, "2026-12-13T00:00:00.000Z")).toEqual({
      projectId: "p",
      notes: { tests: "new", updatedAt: "2026-12-13T00:00:00.000Z" },
    });
  });

  it("refuses a section over the limit", () => {
    expect(ProjectNotes.safeParse({ tasks: "x".repeat(4_001) }).success).toBe(false);
  });

  it("removes credentials by shape and by name, and counts them", () => {
    const text = [
      "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "db: postgres://admin:hunter22@localhost/app",
      'password: "correct-horse"',
      "token = ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "Run pnpm test before pushing.",
    ].join("\n");
    const clean = redactSecrets(text);
    expect(clean.text).not.toMatch(/sk-proj|hunter22|correct-horse|ghp_/u);
    expect(clean.text).toContain("postgres://[secret removed]@localhost/app");
    expect(clean.text).toContain("Run pnpm test before pushing.");
    expect(clean.removed).toBe(4);
    expect(sectionsWithSecrets({ commands: text, tests: "pnpm test" })).toEqual(["commands"]);
  });

  it("reads to an agent in section order, with the edit date and how many values were left out", () => {
    const context = projectNotesContext({
      tasks: "Ship CSV export",
      architecture: "Server and web talk over a WebSocket.",
      commands: "API_TOKEN=abcd1234",
      updatedAt: "2026-12-01T10:00:00.000Z",
    });
    expect(context).toMatch(/^<project-notes>\n\n/u);
    expect(context).toContain("last edited on 2026-12-01");
    expect(context?.indexOf("## Architecture")).toBeLessThan(context?.indexOf("## Remaining tasks") ?? 0);
    expect(context).toContain("API_TOKEN=[secret removed]");
    expect(context).toContain("ZLI left out 1 value that looked like a credential.");
    expect(context?.endsWith("</project-notes>")).toBe(true);
    expect(projectNotesContext({ tasks: "  " })).toBeUndefined();
    expect(projectNotesContext(undefined)).toBeUndefined();
  });
});
