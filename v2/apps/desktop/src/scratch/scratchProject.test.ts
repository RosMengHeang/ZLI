import type { ProjectId, RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { ensureScratchProject } from "./scratchProject.js";

const scratchId = "0d3c1f8a-6b1e-4a35-9c2f-4f6e2c1a9b99" as ProjectId;
const folder = "C:/Users/demo/.zli/Scratch";

type Runtime = Parameters<typeof ensureScratchProject>[1];

/** A runtime that lists what it is told, and answers project.register the way asked. */
function fakeRuntime(known: { projectId: string; path: string }[], answer: "list" | "refuse" | "silent" = "list") {
  const commands: { type: string; path?: string }[] = [];
  const listeners = new Set<(projection: RuntimeProjection | undefined) => void>();
  let projection = { projects: known } as RuntimeProjection;
  const runtime = {
    projection: () => projection,
    subscribe: (listener: (projection: RuntimeProjection | undefined) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    command: async (request: { command: { type: string; path?: string } }) => {
      const command = request.command;
      commands.push(command);
      if (command.type !== "project.register" || !command.path) {
        return { commandId: "c1", accepted: false, error: { code: "invalid_request", message: "Unknown command." } };
      }
      if (answer === "refuse") {
        return { commandId: "c1", accepted: false, error: { code: "conflict", message: "That path is taken." } };
      }
      if (answer === "list") {
        projection = {
          ...projection,
          projects: [...projection.projects, { projectId: scratchId, path: command.path, name: "Scratch" }],
        };
      }
      return { commandId: "c1", accepted: true, result: { projectId: scratchId } };
    },
  };
  return { runtime: runtime as unknown as Runtime, commands };
}

describe("ensureScratchProject", () => {
  it("answers the project it already has without sending anything", async () => {
    const { runtime, commands } = fakeRuntime([{ projectId: scratchId, path: folder }]);
    await expect(ensureScratchProject(folder, runtime, { folder: async (path) => path })).resolves.toEqual({
      projectId: scratchId,
    });
    expect(commands).toEqual([]);
  });

  it("registers the folder it makes and waits until the project is listed", async () => {
    const { runtime, commands } = fakeRuntime([]);
    await expect(
      ensureScratchProject("C:/Users/demo/.zli", runtime, { folder: async (path) => `${path}/Scratch` }),
    ).resolves.toEqual({ projectId: scratchId });
    expect(commands).toEqual([{ type: "project.register", path: folder }]);
  });

  it("keeps the runtime's own refusal when the project is still missing", async () => {
    const { runtime } = fakeRuntime([], "refuse");
    await expect(ensureScratchProject(folder, runtime, { folder: async (path) => path })).resolves.toEqual({
      error: "That path is taken.",
    });
  });

  it("says to try again when the runtime never lists the project", async () => {
    const { runtime } = fakeRuntime([], "silent");
    await expect(
      ensureScratchProject(folder, runtime, { folder: async (path) => path, waitMs: 5 }),
    ).resolves.toMatchObject({ error: expect.stringContaining("Try again") });
  });
});
