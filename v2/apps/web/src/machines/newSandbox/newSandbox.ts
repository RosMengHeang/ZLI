import {
  type CloudProviderId,
  type CloudProviderStatus,
  type MoveAgentChoice,
  MoveId,
  type SandboxConnections,
  type SandboxPlan,
  type SandboxStart,
  sandboxAgentOf,
  type WorktreeId,
} from "@zli-v2/contracts";
import { createContext, useContext, useEffect, useState } from "react";

import type { MachineBridge } from "../../runtime/bridge.js";
import { makeCommandId } from "../../runtime/commandId.js";

export type SandboxApi = NonNullable<MachineBridge["sandbox"]>;
export type CloudApi = NonNullable<MachineBridge["cloud"]>;

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Asks whether agents may work in a project, once for each. The shell answers it; elsewhere nothing is asked. */
export const AgentTrustContext = createContext<(projectId: string) => Promise<boolean>>(async () => true);

/** Agents the person signs in on every sandbox themselves, by choice, so the window does not ask again. */
const SIGN_IN_THERE = "zli.sandbox.sign-in-there";

export function signsInThere(provider: string): boolean {
  try {
    return (JSON.parse(localStorage.getItem(SIGN_IN_THERE) ?? "[]") as unknown[]).includes(provider);
  } catch {
    return false;
  }
}

export function setSignsInThere(provider: string, there: boolean): void {
  try {
    const before = JSON.parse(localStorage.getItem(SIGN_IN_THERE) ?? "[]") as string[];
    const rest = before.filter((entry) => entry !== provider);
    localStorage.setItem(SIGN_IN_THERE, JSON.stringify(there ? [...rest, provider] : rest));
  } catch {
    // Without storage the window asks again next time.
  }
}

/** What a new sandbox needs, as it is saved now. */
export type SandboxNeeds = {
  connections: SandboxConnections;
  status: CloudProviderStatus | undefined;
  plan: SandboxPlan | undefined;
};

export async function readNeeds(
  sandbox: SandboxApi,
  cloud: CloudApi,
  folder: WorktreeId | undefined,
): Promise<SandboxNeeds> {
  const [connections, plan] = await Promise.all([
    sandbox.connections(),
    folder ? sandbox.plan(folder) : Promise.resolve(undefined),
  ]);
  const status = connections.provider ? await cloud.status(connections.provider) : undefined;
  return { connections, status, plan };
}

/** Whether a sandbox can start without asking the person anything first. */
export function isReady({ connections, status, plan }: SandboxNeeds, provider: string): boolean {
  const agent = sandboxAgentOf(provider);
  const signedIn = !agent || connections.signIns.some((entry) => entry.agent === agent) || signsInThere(provider);
  return status?.configured === true && signedIn && plan?.setup !== undefined;
}

export type NewChat = { text: string; agent: MoveAgentChoice; fast?: string | undefined };

export async function startSandbox(
  sandbox: SandboxApi,
  provider: CloudProviderId,
  worktreeId: WorktreeId,
  { text, agent, fast }: NewChat,
): Promise<SandboxStart> {
  return sandbox.start({
    startId: MoveId.parse(makeCommandId()),
    provider,
    worktreeId,
    agent,
    text,
    ...(fast ? { fast } : {}),
  });
}

/** The sandboxes on their way and the ones that stopped, kept current by the main process. */
export function useSandboxStarts(sandbox: SandboxApi | undefined): SandboxStart[] {
  const [starts, setStarts] = useState<SandboxStart[]>([]);
  useEffect(() => {
    if (!sandbox) return;
    let live = true;
    let heard = false;
    const off = sandbox.onChange((next) => {
      heard = true;
      setStarts(next);
    });
    void sandbox.list().then(
      (first) => {
        if (live && !heard) setStarts(first);
      },
      () => undefined,
    );
    return () => {
      live = false;
      off();
    };
  }, [sandbox]);
  return starts;
}

export const useAgentTrustQuestion = () => useContext(AgentTrustContext);
