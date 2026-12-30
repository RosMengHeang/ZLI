import type { ListedProviderKind, ProjectBranchResult, RuntimeProjection, WorktreeProjection } from "@zli-v2/contracts";
import { type KeyboardEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { useSavedAccounts } from "../accounts/accounts.js";
import { pickableDiscoveries, useOffList } from "../agent/agentsOff.js";
import { listedDiscoveries, providerDisplayName } from "../agent/providers.js";
import { insertAtCaret, usePastedSecrets } from "../chat/PastedSecrets.js";
import { useRuntime, useRuntimeSelector, useThreadSteps } from "../runtime/RuntimeProvider.js";
import { entriesForThread, shallowArrayEqual } from "../runtime/runtimeStore.js";
import { Button } from "../ui/Button.js";
import { ChoiceSegmented, FormSection, ProviderOptions } from "../ui/Choice.js";
import { Dialog } from "../ui/Dialog.js";
import { Icon } from "../ui/Icon.js";
import { Switch } from "../ui/Switch.js";
import { type HandoffMessage, handoffMessage } from "./handoff.js";
import { viewHint, viewOptions } from "./NewAgentDialog.js";
import { readProjectBranch } from "./projectBranch.js";
import { type AgentSession, type SessionMode, sessionStarter, sessionStopCommands, sessionTitle } from "./sessions.js";

export type HandoffRequest = {
  provider: ListedProviderKind;
  mode: SessionMode;
  message: HandoffMessage;
  /** Stop the current agent and close its tile, so only one agent edits the files. */
  stopCurrent: boolean;
};

/** Hands a chat to another agent: a new session in the same worktree that starts from the conversation. */
export function HandoffDialog({
  projection,
  session,
  worktree,
  onClose,
  onSubmit,
}: {
  projection: RuntimeProjection;
  session: AgentSession;
  worktree: WorktreeProjection;
  onClose(): void;
  onSubmit(request: HandoffRequest): Promise<string | undefined>;
}) {
  const fromName = providerDisplayName(session.provider, projection.providers);
  const accounts = useSavedAccounts();
  const off = useOffList();
  const installed = useMemo(
    () =>
      listedDiscoveries(pickableDiscoveries(projection.providers, off, accounts)).filter(
        (entry) => entry.status === "found",
      ),
    [projection.providers, off, accounts],
  );
  const [provider, setProvider] = useState<ListedProviderKind | undefined>(
    () => (installed.find((entry) => entry.provider !== session.provider) ?? installed[0])?.provider,
  );
  const [mode, setMode] = useState<SessionMode>("chat");
  const [note, setNote] = useState("");
  const noteBox = useRef<HTMLTextAreaElement>(null);
  const pastedSecrets = usePastedSecrets({
    projectId: worktree.projectId,
    box: noteBox,
    onText: (pasted) => setNote((current) => insertAtCaret(noteBox.current, current, pasted)),
  });
  const canStop = sessionStopCommands(session).length > 0;
  const [stopCurrent, setStopCurrent] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submitting = useRef(false);
  const noteId = useId();
  const threadId = session.thread?.threadId;
  const messages = useMemo(
    () => (threadId ? (projection.messages ?? []).filter((message) => message.threadId === threadId) : []),
    [projection.messages, threadId],
  );
  const stepsReady = useThreadSteps(threadId ? [threadId] : []);
  const activities = useRuntimeSelector(
    useCallback(
      (value: RuntimeProjection | undefined) => (threadId ? entriesForThread(value?.activities, threadId) : []),
      [threadId],
    ),
    shallowArrayEqual,
  );
  // The branch and commit as git has them now, for the brief. The brief says so when git could not be read.
  const { dispatch } = useRuntime();
  const [git, setGit] = useState<ProjectBranchResult>();
  useEffect(() => {
    let live = true;
    void readProjectBranch(dispatch, worktree.projectId, worktree.worktreeId).then((result) => {
      if (live) setGit(result);
    });
    return () => {
      live = false;
    };
  }, [dispatch, worktree.projectId, worktree.worktreeId]);
  // A sub-agent handed to another agent stays its parent's sub-agent, so the new one knows who to report to.
  const starter = useMemo(
    () => sessionStarter(session, { threads: projection.threads, terminals: projection.terminals }),
    [session, projection.threads, projection.terminals],
  );
  const message = useMemo(
    () =>
      handoffMessage({
        title: sessionTitle(session, projection.messages, projection.providers),
        fromName,
        branch: worktree.branch,
        messages,
        activities,
        note,
        git,
        ...(starter
          ? {
              subAgent: {
                parentId: starter.id,
                ...(starter.name ? { parentName: starter.name } : {}),
                selfName: session.thread?.name ?? fromName,
              },
            }
          : {}),
      }),
    [
      session,
      projection.messages,
      projection.providers,
      fromName,
      worktree.branch,
      messages,
      activities,
      note,
      git,
      starter,
    ],
  );
  const toName = provider ? providerDisplayName(provider, projection.providers) : "another agent";

  const submit = async () => {
    if (!provider || !stepsReady || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const failure = await onSubmit({ provider, mode, message, stopCurrent: canStop && stopCurrent });
      if (failure) setError(failure);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The new agent could not start.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void submit();
    }
  };

  const carried = message.included === 1 ? "1 message" : `${message.included.toLocaleString()} messages`;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the shortcut applies anywhere inside the dialog.
    <div onKeyDown={onKeyDown}>
      <Dialog
        label="Continue with another agent"
        title="Continue with another agent"
        subtitle={
          <>
            Picks up from {fromName} in <span className="is-mono">{worktree.branch}</span>
          </>
        }
        className="handoff-dialog"
        onClose={() => {
          if (!busy) onClose();
        }}
      >
        <div className="dialog-body">
          <FormSection label="Agent">
            {installed.length === 0 ? (
              <p className="form-section-hint">No agent CLIs were found on this computer.</p>
            ) : (
              <ProviderOptions
                name="handoff-provider"
                entries={installed}
                value={provider}
                onChange={(next) => setProvider(next as ListedProviderKind)}
              />
            )}
          </FormSection>
          <FormSection label="View" hint={viewHint[mode]}>
            <ChoiceSegmented<SessionMode>
              name="handoff-mode"
              label="View"
              value={mode}
              options={viewOptions}
              onChange={setMode}
            />
          </FormSection>
          <FormSection label="Next step" htmlFor={noteId}>
            {pastedSecrets.notice}
            <textarea
              ref={noteBox}
              id={noteId}
              onPaste={pastedSecrets.hold}
              className="textarea"
              rows={2}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="Optional. Leave empty and the agent continues from the conversation."
            />
          </FormSection>
          <FormSection label="Opening message">
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the preview scrolls, so it needs to take focus for the keyboard. */}
            <section className="handoff-preview" tabIndex={0} aria-label="Opening message preview">
              <pre>{message.text}</pre>
            </section>
            <p className="handoff-file">
              <Icon name="fileText" size={13} />
              <span className="handoff-file-name">{message.transcript.name}</span>
              <span className="handoff-file-meta">
                {message.omitted > 0 ? `${carried}, ${message.omitted.toLocaleString()} older left out` : carried}
              </span>
            </p>
          </FormSection>
          {canStop ? (
            <Switch
              label={`Stop ${fromName} and close its tile`}
              hint="Two agents in one folder edit the same files. The chat stays in the sidebar."
              checked={stopCurrent}
              onChange={setStopCurrent}
            />
          ) : null}
          {error ? (
            <p className="inline-error" role="alert">
              <Icon name="alert" size={13} />
              <span>{error}</span>
            </p>
          ) : null}
        </div>
        <div className="dialog-footer">
          <span className="dialog-footer-note">
            {mode === "chat"
              ? "The conversation goes along as an attached file."
              : "The conversation is pasted after the message."}
          </span>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon="handoff"
            loading={busy}
            disabled={!provider || !stepsReady}
            shortcut="Mod+Enter"
            onClick={() => void submit()}
          >
            {busy ? "Starting" : `Continue with ${toName}`}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
