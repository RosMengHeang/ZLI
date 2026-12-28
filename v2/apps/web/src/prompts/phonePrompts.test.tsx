// @vitest-environment jsdom

import { ProjectId } from "@zli-v2/contracts";
import { beforeEach, describe, expect, it } from "vitest";

import { phonePrompts } from "./phonePrompts.js";
import { savePersonalPrompt } from "./prompts.js";

const projectId = ProjectId.parse("40000000-0000-4000-8000-000000000001");

function answering(data: Record<string, unknown>) {
  return async (request: { command: { type: string } }) =>
    ({ accepted: true, result: data[request.command.type] }) as never;
}

describe("the prompts a phone lists", () => {
  beforeEach(() => window.localStorage.clear());

  it("joins the project's, the person's own, and the plugins'", async () => {
    savePersonalPrompt({ id: "own", name: "Tidy", prompt: "Tidy this up." });
    const dispatch = answering({
      "project.config": {
        status: "valid",
        config: { version: 1, prompts: [{ name: "Ship", prompt: "Ship it." }] },
      },
      "plugins.contributions": {
        prompts: [{ plugin: "notes", name: "Recap", description: "", prompt: "Recap the day." }],
        actions: [],
      },
    });
    const listed = await phonePrompts(dispatch as never, projectId);
    expect(new Map(listed.map((prompt) => [prompt.source, prompt.prompt]))).toEqual(
      new Map([
        ["shared", "Ship it."],
        ["personal", "Tidy this up."],
        ["plugin", "Recap the day."],
      ]),
    );
  });

  it("still lists the rest when the project's file cannot be read", async () => {
    const dispatch = async () => {
      throw new Error("offline");
    };
    const listed = await phonePrompts(dispatch as never, projectId);
    expect(listed.some((prompt) => prompt.source === "personal")).toBe(true);
    expect(listed.some((prompt) => prompt.source === "shared")).toBe(false);
  });
});
