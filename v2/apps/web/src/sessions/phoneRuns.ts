import type { PhoneRun, PhoneRunAction, PhoneRunAnswer, PhoneRunGroup, RuntimeProjection } from "@zli-v2/contracts";
import { useEffect, useRef } from "react";

import { isSelectableProvider, providerDisplayName } from "../agent/providers.js";
import { getBridge } from "../runtime/bridge.js";
import { isRemoteMachine } from "../runtime/machine.js";
import type { RuntimeStore } from "../runtime/runtimeStore.js";
import { keepRunCleanup, type RunGroup, runPosition, runReplied, runState } from "./bestOf.js";
import { type RunView, runViews } from "./runView.js";
import type { AgentSession } from "./sessions.js";

const PUBLISH_MS = 1_000;

function phoneRun(view: RunView, deletesBranch: boolean): PhoneRun {
  const { session, worktree, summary } = view;
  return {
    number: view.index,
    sessionId: view.sessionId,
    ...(view.threadId ? { threadId: view.threadId } : {}),
    state: view.state,
    ...(session ? { provider: session.provider } : {}),
    agent: view.name,
    ...(view.model ? { model: view.model } : {}),
    modelLabel: view.modelLabel,
    ...(worktree ? { worktreeId: worktree.worktreeId, branch: worktree.branch } : {}),
    deletesBranch,
    files: summary.files,
    additions: summary.additions,
    deletions: summary.deletions,
    ...(summary.checks ? { checks: summary.checks } : {}),
    ...(summary.costUsd !== undefined ? { costUsd: summary.costUsd } : {}),
    ...(view.tokens !== undefined ? { tokens: view.tokens } : {}),
    ...(view.approach ? { approach: view.approach } : {}),
    ...(summary.durationMs !== undefined && view.state !== "running" ? { durationMs: summary.durationMs } : {}),
  };
}

/** The best-of groups as a phone lists and compares them. */
export function phoneRunGroups(
  projection: RuntimeProjection,
  groups: readonly RunGroup[],
  sessions: readonly AgentSession[],
): PhoneRunGroup[] {
  if (groups.length === 0) return [];
  const members = new Set(groups.flatMap((group) => group.sessionIds));
  const threadIds = new Set<string>(
    sessions.flatMap((session) => (session.thread && members.has(session.sessionId) ? [session.thread.threadId] : [])),
  );
  const inRun = (entry: { threadId: string }) => threadIds.has(entry.threadId);
  // Each run reads these lists several times over, so they are cut to the runs' own entries once.
  const own: RuntimeProjection = {
    ...projection,
    messages: projection.messages?.filter(inRun),
    activities: projection.activities?.filter(inRun),
    checkpoints: projection.checkpoints?.filter(inRun),
    usage: projection.usage?.filter(inRun),
  };
  return groups.map((group) => {
    const source = sessions.find((session) => session.sessionId === group.sourceSessionId);
    // With no run kept, this is each run's own worktree unless another chat works in it too.
    const removable = new Set(
      keepRunCleanup(projection, sessions, group, "").flatMap(({ session, worktree }) =>
        worktree ? [session.sessionId] : [],
      ),
    );
    return {
      groupId: group.groupId,
      sourceSessionId: group.sourceSessionId,
      ...(source?.thread ? { sourceThreadId: source.thread.threadId } : {}),
      label: group.label,
      prompt: group.prompt.slice(0, 600),
      createdAt: group.createdAt,
      runs: runViews(own, group, sessions).map((view) => phoneRun(view, removable.has(view.sessionId))),
      ...(group.verdict
        ? {
            verdict: {
              text: group.verdict.text.slice(0, 4_000),
              ...(group.verdict.pickedSessionId ? { sessionId: group.verdict.pickedSessionId } : {}),
            },
          }
        : {}),
    };
  });
}

type Known = { projection: RuntimeProjection; groups: readonly RunGroup[]; sessions: readonly AgentSession[] };
type Refused = { error: string };
type StartAction = Extract<PhoneRunAction, { action: "start" }>;
type KeepAction = Extract<PhoneRunAction, { action: "keep" }>;

const chatOf = (sessions: readonly AgentSession[], threadId: string) =>
  sessions.find((session) => (session.threads ?? []).some((thread) => thread.threadId === threadId));

/** The chat a phone may start runs from, or why it may not. */
export function phoneRunSource(
  { projection, groups, sessions }: Known,
  action: StartAction,
): { source: AgentSession } | Refused {
  const source = chatOf(sessions, action.threadId);
  if (source?.mode !== "chat") return { error: "That chat is no longer on the computer." };
  if (runPosition(groups, source.sessionId)) {
    return { error: "This chat is a run itself. Keep one of its runs before starting more." };
  }
  const worktree = projection.worktrees.find((entry) => entry.worktreeId === source.worktreeId);
  const project = projection.projects.find((entry) => entry.projectId === worktree?.projectId);
  if (worktree?.status !== "ready" || !project) return { error: "The folder for this chat is not ready." };
  if (project.git === false) return { error: "Several runs need a Git repository, and this folder is not one." };
  for (const { provider } of action.runs) {
    const found = projection.providers?.find((entry) => entry.provider === provider);
    if (!isSelectableProvider(provider) || found?.status !== "found") {
      return { error: `${providerDisplayName(provider, projection.providers)} is not ready on the computer.` };
    }
  }
  return { source };
}

/** The run a phone may keep, or why it may not. As on the desktop, only a run that has stopped can be kept. */
export function phoneRunToKeep(
  { projection, groups, sessions }: Known,
  action: KeepAction,
): { group: RunGroup; kept: AgentSession } | Refused {
  const group = groups.find((entry) => entry.groupId === action.groupId);
  if (!group) return { error: "Those runs are gone. One may have been kept on the computer already." };
  const kept = chatOf(sessions, action.threadId);
  if (!kept || !group.sessionIds.includes(kept.sessionId)) return { error: "That chat is not one of these runs." };
  if (runState(kept, runReplied(projection.messages, kept.thread?.threadId)) === "running") {
    return { error: "That run is still working. Wait for it to finish, or stop it first." };
  }
  return { group, kept };
}

/** True while a run has not started or not got its message yet, which the window has to see through. */
export function runsLaunching(
  groups: readonly RunGroup[],
  pending: readonly { sessionId: string; errorMessage?: string | undefined }[],
  firstMessages: Readonly<Record<string, unknown>>,
): boolean {
  if (groups.length === 0) return false;
  const waiting = new Set([
    ...pending.flatMap((launch) => (launch.errorMessage ? [] : [launch.sessionId])),
    ...Object.keys(firstMessages),
  ]);
  return groups.some((group) => group.sessionIds.some((sessionId) => waiting.has(sessionId)));
}

export type PhoneRunActions = {
  /** Starts the runs without moving the window to them. Answers what went wrong. */
  start: (source: AgentSession, action: StartAction) => Promise<string | undefined>;
  keep: (group: RunGroup, kept: AgentSession) => Promise<string | undefined>;
};

/** Paired phones see the best-of runs and start and keep them here, also while the window is hidden in the tray. */
export function usePhoneRuns(
  store: RuntimeStore,
  shown: { groups: readonly RunGroup[]; sessions: readonly AgentSession[]; launching: boolean },
  actions: PhoneRunActions,
): void {
  const { groups, sessions, launching } = shown;
  const latest = useRef({ groups, sessions, actions });
  latest.current = { groups, sessions, actions };
  const changed = useRef<() => void>(undefined);

  useEffect(() => {
    const phones = getBridge()?.phoneRuns;
    if (!phones) return;
    // Phones show this computer's chats, whichever machine the window shows.
    if (isRemoteMachine()) {
      return phones.onRequest(() => ({
        error: "ZLI on the computer is showing another machine. Switch it back to this computer, then try again.",
      }));
    }

    let following = false;
    let published: string | undefined;
    let publishedAt = Number.NEGATIVE_INFINITY;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let releaseHidden: (() => void) | undefined;
    let steps: { key: string; release: () => void } | undefined;

    /** Checks are read from a chat's steps, which the window keeps only for chats someone looks at. */
    const hold = () => {
      const now = latest.current;
      const watching = following && now.groups.length > 0;
      if (watching) releaseHidden ??= store.followHidden();
      else {
        releaseHidden?.();
        releaseHidden = undefined;
      }
      const members = new Set(now.groups.flatMap((group) => group.sessionIds));
      const threadIds = watching
        ? now.sessions.flatMap((session) =>
            session.thread && members.has(session.sessionId) ? [session.thread.threadId] : [],
          )
        : [];
      const key = threadIds.join(" ");
      if (steps?.key === key) return;
      steps?.release();
      steps = { key, release: threadIds.length > 0 ? store.holdSteps(threadIds) : () => undefined };
    };
    const publish = () => {
      timer = undefined;
      const projection = store.getSnapshot();
      if (!following || !projection) return;
      publishedAt = Date.now();
      const next = phoneRunGroups(projection, latest.current.groups, latest.current.sessions);
      const text = JSON.stringify(next);
      if (text === published) return;
      published = text;
      void phones.publish(next).catch(() => {
        published = undefined;
      });
    };
    const change = () => {
      if (!following || timer !== undefined) return;
      // Without groups there is nothing a streamed word could change.
      if (latest.current.groups.length === 0 && published === "[]") return;
      timer = setTimeout(publish, Math.max(0, publishedAt + PUBLISH_MS - Date.now()));
    };
    changed.current = () => {
      hold();
      change();
    };

    const perform = async (action: PhoneRunAction): Promise<PhoneRunAnswer> => {
      const release = store.followHidden();
      try {
        // A hidden window catches up first, so what is checked and used below is what is there now.
        await new Promise((resolve) => setTimeout(resolve, 0));
        const projection = store.getSnapshot();
        if (!projection) return { error: "ZLI on the computer is still starting. Try again in a moment." };
        const { actions: act, ...known } = latest.current;
        let error: string | undefined;
        if (action.action === "start") {
          const found = phoneRunSource({ projection, ...known }, action);
          error = "error" in found ? found.error : await act.start(found.source, action);
        } else {
          const found = phoneRunToKeep({ projection, ...known }, action);
          error = "error" in found ? found.error : await act.keep(found.group, found.kept);
        }
        return error ? { error } : {};
      } catch (cause) {
        return { error: cause instanceof Error && cause.message ? cause.message : "That did not work." };
      } finally {
        release();
      }
    };

    const stops = [
      phones.onRequest(perform),
      phones.onFollow((next) => {
        following = next;
        hold();
        change();
      }),
      store.subscribe(change),
    ];
    return () => {
      changed.current = undefined;
      for (const stop of stops) stop();
      clearTimeout(timer);
      releaseHidden?.();
      steps?.release();
    };
  }, [store]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the effect above reads both through the ref.
  useEffect(() => changed.current?.(), [groups, sessions]);

  // Runs started from a phone go on after it is put away, so a hidden window still has to start their agents.
  useEffect(() => (launching && getBridge()?.phoneRuns ? store.followHidden() : undefined), [store, launching]);
}
