import {
  type PermissionMode,
  type RuntimeProjection,
  startingPermission,
  type WorktreeProjection,
} from "@zli-v2/contracts";
import { useState } from "react";

import { useAccounts } from "../accounts/accounts.js";
import { agentUsable, chatAgentStatus } from "../agent/agentStatus.js";
import { pickableDiscoveries, useOffList } from "../agent/agentsOff.js";
import { providerDisplayName } from "../agent/providers.js";
import { useKnownPlanLimits } from "../limits/limits.js";
import { useNewSandbox } from "../machines/newSandbox/useNewSandbox.js";
import { RunOnButton } from "../machines/runOn/RunOnButton.js";
import type { ChatPlace } from "../sessions/launch.js";
import type { PendingLaunch } from "../sessions/sessions.js";
import { Icon } from "../ui/Icon.js";
import { AgentUnavailableNotice } from "./AgentUnavailableNotice.js";
import { accountChoices, accountPlan, otherAgents, ownLogin } from "./agentModels.js";
import { chatBranch } from "./branches.js";
import { ChatStart } from "./ChatView.js";
import { Composer, type ComposerAttachment } from "./Composer.js";
import { readDraft } from "./drafts.js";
import { fastFor, reasoningLevels, startingReasoningLevel } from "./reasoning.js";
import { WorkspaceBar } from "./WorkspaceBar.js";

/** What a draft chat's settings can change to before its first message. */
export type DraftChange = {
  provider?: string;
  model?: string | undefined;
  /** The login the picked agent runs under. Missing for the agent's default one. */
  accountId?: string | undefined;
  permissionMode?: PermissionMode;
  isolate?: boolean;
};

export type DraftMessage = {
  text: string;
  attachments: ComposerAttachment[];
  reasoningEffort: string | undefined;
  /** The model's fast value when fast is on. */
  fast?: string | undefined;
};

const NO_CAPABILITIES = {};

/**
 * A chat before its first message. Nothing runs yet: the agent, model, effort, permission, folder, and branch
 * are settings on the draft, so changing any of them is instant. Sending starts the agent with them and the
 * message goes out as soon as it is up.
 */
export function DraftChat({
  projection,
  launch,
  worktree,
  active,
  onChange,
  onMove,
  onAddFolder,
  onSend,
}: {
  projection: RuntimeProjection;
  launch: PendingLaunch;
  worktree: WorktreeProjection;
  active: boolean;
  onChange(change: DraftChange): void;
  onMove(place: ChatPlace): Promise<string | undefined>;
  onAddFolder?: ((path?: string) => Promise<string | undefined>) | undefined;
  /** Resolves with a message when the agent could not start. */
  onSend(message: DraftMessage): Promise<string | undefined>;
}) {
  const [chosenEffort, setChosenEffort] = useState<string>();
  const [error, setError] = useState<string>();
  const provider = launch.provider;
  const discovery = projection.providers?.find((entry) => entry.provider === provider);
  // A draft on a saved account runs with that account, so only an install problem holds it back.
  const status = chatAgentStatus(discovery, launch.accountId);
  const { accounts } = useAccounts();
  const readings = useKnownPlanLimits();
  const login = ownLogin(
    accounts,
    readings,
    provider,
    launch.accountId,
    discovery?.status === "found" ? discovery.login?.email : undefined,
  );
  const off = useOffList();
  const others = accountChoices(otherAgents(pickableDiscoveries(projection.providers, off, accounts), ""), {
    accounts,
    readings,
    providers: projection.providers,
    current: { provider, accountId: login?.id },
    accountsOff: off.accounts,
  });
  const models = discovery?.status === "found" ? discovery.models : undefined;
  const reasoning = reasoningLevels(models, launch.model, NO_CAPABILITIES, discovery);
  const startingEffort = startingReasoningLevel(reasoning.levels);
  const reasoningEffort =
    (chosenEffort && reasoning.levels.includes(chosenEffort) ? chosenEffort : undefined) ?? startingEffort;
  const [fastOn, setFastOn] = useState(false);
  const fastValue = fastFor(models, launch.model);
  const project = projection.projects.find((candidate) => candidate.projectId === worktree.projectId);
  const name = providerDisplayName(provider, projection.providers);
  const [branch] = useState(() => chatBranch(launch.sessionId));
  const [clearRequest, setClearRequest] = useState(0);
  const permissionMode = startingPermission(provider, launch.permissionMode ?? "supervised");
  const agent = {
    provider,
    permissionMode,
    ...(launch.model ? { model: launch.model } : {}),
    ...(launch.accountId ? { accountId: launch.accountId } : {}),
  };
  const sandbox = useNewSandbox({
    folder: async () => worktree.worktreeId,
    projectId: project?.projectId,
    projectName: project?.name,
    provider,
    agentName: name,
  });
  const failure = error ?? sandbox.problem;

  return (
    <div className="chat-view has-start-glow">
      <div className="chat-log" role="log" aria-label="Agent conversation">
        <div className="chat-column">
          {branch ? (
            <p className="chat-branched" role="note">
              <Icon name="branch" size={12} />
              <span>
                Branched from <span className="chat-branched-from">{branch.from}</span>. Any agent you pick gets that
                conversation with your first message.
              </span>
            </p>
          ) : null}
          <ChatStart provider={provider} folder={project?.name} projectId={project?.projectId} />
        </div>
      </div>
      <div className="chat-dock">
        <div className="chat-column">
          {failure ? (
            <p className="inline-error" role="alert">
              {failure}
            </p>
          ) : null}
          {sandbox.dialog}
          <Composer
            displayName={name}
            provider={provider}
            branch={worktree.branch}
            workspace={
              <WorkspaceBar
                project={project}
                projects={projection.projects}
                worktree={worktree}
                worktrees={projection.worktrees}
                git={project?.git !== false}
                onMove={onMove}
                onAddFolder={onAddFolder}
                isolate={launch.isolate === true}
                onIsolateChange={(isolate) => onChange({ isolate })}
                machine={
                  <RunOnButton
                    text={() => readDraft(launch.sessionId)}
                    folder={async () => worktree.worktreeId}
                    agent={agent}
                    providers={projection.providers}
                    sandbox={sandbox.choice}
                    onSent={() => setClearRequest((times) => times + 1)}
                  />
                }
              />
            }
            disabled={false}
            blocked={
              // A sandbox has its own agent and sign-in, so a problem with the one here does not hold it back.
              sandbox.choice.chosen || agentUsable(status) ? undefined : (
                <AgentUnavailableNotice name={name} provider={provider} status={status} />
              )
            }
            models={models}
            model={launch.model}
            modelLocked={false}
            onModelChange={(model) => onChange({ model })}
            agentName={name}
            agentPlan={login?.plan ?? (discovery?.status === "found" ? accountPlan(discovery.login) : undefined)}
            agentAccount={login}
            otherAgents={others}
            onAgentChange={(next, model, accountId) => onChange({ provider: next, model, accountId })}
            reasoningLevels={reasoning.levels}
            defaultReasoning={startingEffort ?? reasoning.defaultLevel}
            reasoningEffort={reasoningEffort}
            onReasoningEffortChange={setChosenEffort}
            fast={fastValue ? fastOn : undefined}
            onFastChange={setFastOn}
            permissionMode={permissionMode}
            onPermissionModeChange={(next) => onChange({ permissionMode: next })}
            projectId={worktree.projectId}
            worktreeId={worktree.worktreeId}
            onSubmit={async (text, attachments) => {
              setError(undefined);
              if (sandbox.choice.chosen) {
                if (attachments.length > 0) {
                  setError("Attachments cannot go to a new sandbox. Remove them, or run this chat on this computer.");
                  return false;
                }
                return sandbox.start({
                  text,
                  agent: { ...agent, ...(reasoningEffort ? { reasoningEffort } : {}) },
                  ...(fastOn && fastValue ? { fast: fastValue } : {}),
                });
              }
              const failure = await onSend({
                text,
                attachments,
                reasoningEffort,
                ...(fastOn && fastValue ? { fast: fastValue } : {}),
              });
              if (failure) setError(failure);
              return !failure;
            }}
            active={active}
            draftKey={launch.sessionId}
            clearRequest={clearRequest || undefined}
          />
        </div>
      </div>
    </div>
  );
}
