import {
  CloudProviderId,
  type MoveArrival,
  SandboxAgent,
  SandboxCopyInput,
  SandboxPlanInput,
  SandboxPlanSave,
  SandboxSignInSave,
  SandboxStartIdInput,
  SandboxStartInput,
  SandboxStartRetryInput,
} from "@zli-v2/contracts";
import * as z from "zod";

import type { CloudMachineManager } from "../cloud/CloudMachineManager.js";
import type { FetchLike } from "../cloud/CloudProvider.js";
import { gitHubUser } from "./github.js";
import type { SandboxConnectionStore } from "./SandboxConnectionStore.js";
import type { SandboxPlanner } from "./SandboxPlanner.js";
import type { SandboxStarter } from "./SandboxStarter.js";

export type SandboxIpcDeps = {
  starter: SandboxStarter;
  planner: SandboxPlanner;
  connections: SandboxConnectionStore;
  cloud: Pick<CloudMachineManager, "deleteCopy">;
  fetch: FetchLike;
};

type Handle = (channel: string, handler: (event: { sender: unknown }, input: unknown) => unknown) => void;

const ProviderInput = z.object({ provider: CloudProviderId });
const AgentInput = z.object({ agent: SandboxAgent });
const GitHubInput = z.object({ token: z.string().trim().min(1).max(400).optional() });
const KeepCopiesInput = z.object({ keepCopies: z.boolean() });

/** The window's side of new sandboxes: what is saved for them, a project's setup, and the ones on their way. */
export function registerSandboxIpc(
  handle: Handle,
  { starter, planner, connections, cloud, fetch }: SandboxIpcDeps,
  open: (event: { sender: unknown }, arrival: MoveArrival) => void,
): void {
  handle("zli:machine:sandbox:connections", () => connections.shown());
  handle("zli:machine:sandbox:set-provider", async (_event, input) => {
    await connections.setProvider(ProviderInput.parse(input).provider);
    return connections.shown();
  });
  handle("zli:machine:sandbox:save-sign-in", async (_event, input) => {
    await connections.saveSignIn(SandboxSignInSave.parse(input));
    return connections.shown();
  });
  handle("zli:machine:sandbox:remove-sign-in", async (_event, input) => {
    await connections.removeSignIn(AgentInput.parse(input).agent);
    return connections.shown();
  });
  handle("zli:machine:sandbox:save-github", async (_event, input) => {
    const { token } = GitHubInput.parse(input);
    await connections.setGitHub(token, token ? (await gitHubUser(fetch, token)).login : "");
    return connections.shown();
  });
  handle("zli:machine:sandbox:keep-copies", async (_event, input) => {
    await connections.setKeepCopies(KeepCopiesInput.parse(input).keepCopies);
    return connections.shown();
  });
  handle("zli:machine:sandbox:delete-copy", async (_event, input) => {
    const copy = SandboxCopyInput.parse(input);
    await cloud.deleteCopy(copy.provider, copy.copyId);
    await connections.removeCopy(copy);
    return connections.shown();
  });
  handle("zli:machine:sandbox:plan", (_event, input) => planner.plan(SandboxPlanInput.parse(input).worktreeId));
  handle("zli:machine:sandbox:save-plan", (_event, input) => planner.save(SandboxPlanSave.parse(input)));
  handle("zli:machine:sandbox:list", () => starter.list());
  handle("zli:machine:sandbox:start", (_event, input) => starter.start(SandboxStartInput.parse(input)));
  handle("zli:machine:sandbox:cancel", (_event, input) => starter.cancel(SandboxStartIdInput.parse(input).startId));
  handle("zli:machine:sandbox:retry", (_event, input) => {
    const { startId, skipSetup } = SandboxStartRetryInput.parse(input);
    starter.retry(startId, { skipSetup: skipSetup === true });
  });
  handle("zli:machine:sandbox:dismiss", (_event, input) => starter.dismiss(SandboxStartIdInput.parse(input).startId));
  handle("zli:machine:sandbox:text", (_event, input) => starter.text(SandboxStartIdInput.parse(input).startId));
  handle("zli:machine:sandbox:open", (event, input) => {
    const { startId } = SandboxStartIdInput.parse(input);
    const arrival = starter.arrival(startId);
    if (!arrival) throw new Error("There is no sandbox to open yet.");
    open(event, arrival);
    starter.opened(startId);
  });
}
