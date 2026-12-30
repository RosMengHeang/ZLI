import type { WorktreeId } from "@zli-v2/contracts";
import { type ReactNode, useState } from "react";

import { getBridge } from "../../runtime/bridge.js";
import { isRemoteMachine } from "../../runtime/machine.js";
import { NewSandboxDialog } from "./NewSandboxDialog.js";
import { isReady, messageOf, type NewChat, readNeeds, startSandbox, useAgentTrustQuestion } from "./newSandbox.js";

export type NewSandboxChoice = {
  /** False on another machine's page and on an older desktop app. */
  available: boolean;
  /** The next message starts a sandbox. */
  chosen: boolean;
  choose(): void;
  /** Back to this computer. */
  leave(): void;
  configure(): void;
};

/**
 * Lets a new chat run on a sandbox made for it. Picking it asks only for what is still missing; after that, sending
 * the message is all there is to do.
 */
export function useNewSandbox({
  folder,
  projectId,
  projectName,
  provider,
  agentName,
}: {
  /** The folder the chat would work in here, made ready first when it is not yet. */
  folder(): Promise<WorktreeId>;
  projectId: string | undefined;
  projectName: string | undefined;
  provider: string | undefined;
  agentName: string;
}): {
  choice: NewSandboxChoice;
  /** The settings window while it is open, and why it could not open. */
  dialog: ReactNode;
  problem: string | undefined;
  /** Starts the chat on a new sandbox. False keeps the message in its box. */
  start(chat: NewChat): Promise<boolean>;
} {
  const bridge = getBridge();
  const machine = bridge?.machine;
  const sandbox = machine?.sandbox;
  const cloud = machine?.cloud;
  const available =
    sandbox !== undefined && cloud !== undefined && machine?.frames !== undefined && !isRemoteMachine(bridge);
  const trust = useAgentTrustQuestion();
  const [chosen, setChosen] = useState(false);
  const [asking, setAsking] = useState<WorktreeId>();
  const [problem, setProblem] = useState<string>();

  const settle = async (always: boolean) => {
    if (!sandbox || !cloud || !provider) return;
    setProblem(undefined);
    try {
      const worktreeId = await folder();
      if (always || !isReady(await readNeeds(sandbox, cloud, worktreeId), provider)) setAsking(worktreeId);
    } catch (error) {
      setProblem(messageOf(error));
    }
  };

  const start = async (chat: NewChat): Promise<boolean> => {
    if (!sandbox || !cloud) return false;
    setProblem(undefined);
    try {
      const worktreeId = await folder();
      const needs = await readNeeds(sandbox, cloud, worktreeId);
      const service = needs.connections.provider;
      if (!service || !isReady(needs, chat.agent.provider)) {
        setAsking(worktreeId);
        return false;
      }
      if (projectId && !(await trust(projectId))) return false;
      await startSandbox(sandbox, service, worktreeId, chat);
      return true;
    } catch (error) {
      setProblem(messageOf(error));
      return false;
    }
  };

  return {
    choice: {
      available,
      chosen: available && chosen,
      choose: () => {
        setChosen(true);
        void settle(false);
      },
      leave: () => {
        setChosen(false);
        setProblem(undefined);
      },
      configure: () => void settle(true),
    },
    dialog:
      asking && sandbox && cloud && provider ? (
        <NewSandboxDialog
          sandbox={sandbox}
          cloud={cloud}
          target={{ folder: asking, projectName, provider, agentName }}
          onSaved={() => {
            setAsking(undefined);
            setChosen(true);
          }}
          onClose={() => setAsking(undefined)}
        />
      ) : null,
    problem,
    start,
  };
}
