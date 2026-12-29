import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type { RuntimeClient } from "@zli-v2/client-runtime";
import { type ProjectId, ProjectRegisterResult, type RuntimeProjection, type ScratchAnswer } from "@zli-v2/contracts";

import { ensureScratchFolder } from "./ScratchFolder.js";

const WAIT_MS = 8_000;

function samePath(left: string, right: string): boolean {
  const [one, two] = [resolve(left), resolve(right)];
  return process.platform === "win32" ? one.toLowerCase() === two.toLowerCase() : one === two;
}

/** Makes the scratch folder when it is missing, adds it as a project, and answers once the project is listed. */
export async function ensureScratchProject(
  path: string,
  runtime: Pick<RuntimeClient, "command" | "projection" | "subscribe">,
  {
    folder = ensureScratchFolder,
    waitMs = WAIT_MS,
  }: { folder?: (path: string) => Promise<string>; waitMs?: number } = {},
): Promise<ScratchAnswer> {
  const root = await folder(path);
  const find = (projection: RuntimeProjection | undefined): ProjectId | undefined =>
    projection?.projects.find((project) => samePath(project.path, root))?.projectId;
  const known = find(runtime.projection());
  if (known) return { projectId: known };
  const response = await runtime.command({
    protocolVersion: 1,
    commandId: randomUUID(),
    command: { type: "project.register", path: root },
  });
  // The window can add it at the same moment, so a refusal counts only while the project is still missing.
  if (!response.accepted) {
    const added = find(runtime.projection());
    return added ? { projectId: added } : { error: response.error.message };
  }
  const registered = ProjectRegisterResult.safeParse(response.result);
  // A chat started for a project the gateway does not list yet is refused, so the answer waits until it is.
  const listed = await new Promise<ProjectId | undefined>((done) => {
    const finish = (projectId: ProjectId | undefined) => {
      clearTimeout(timer);
      stop();
      done(projectId);
    };
    const look = (projection: RuntimeProjection | undefined) =>
      registered.success
        ? projection?.projects.find((project) => project.projectId === registered.data.projectId)?.projectId
        : find(projection);
    const timer = setTimeout(() => finish(undefined), waitMs);
    const stop = runtime.subscribe((projection) => {
      const projectId = look(projection);
      if (projectId) finish(projectId);
    });
    const now = look(runtime.projection());
    if (now) finish(now);
  });
  return listed ? { projectId: listed } : { error: "The folder is still being added. Try again in a moment." };
}
