import { useLink, useLinkStatus, useQuietProjection } from "../LinkContext.js";
import { changeTotals, reviewFor, spokenTotals } from "../lib/changes.js";
import { sendCommand } from "../lib/launch.js";
import { newShellCommand } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { newId } from "../platform.js";
import type { ToolAction } from "./ListActions.js";

export type QuickTools = {
  changes?:
    | {
        files: number;
        added: number;
        removed: number;
        onPress: () => void;
      }
    | undefined;
  terminal?:
    | {
        running: boolean;
        onPress: () => void;
      }
    | undefined;
  browser?:
    | {
        onPress: () => void;
      }
    | undefined;
};

/**
 * Structured quick tools for the chat screen's tool strip: uncommitted Changes (with live counts) and Terminal
 * (with whether a shell is already running).
 */
export function useAgentQuickTools(threadId: string, onError: (message: string | undefined) => void): QuickTools {
  const navigation = useNavigation();
  const link = useLink();
  const { state } = useLinkStatus();
  const projection = useQuietProjection();
  const thread = projection?.threads.find((candidate) => candidate.threadId === threadId);
  const worktree = projection?.worktrees.find((candidate) => candidate.worktreeId === thread?.worktreeId);
  if (!projection || !thread || !worktree || worktree.status !== "ready") return {};

  const online = state.kind === "online";
  const hasGit = projection.projects.some(
    (project) => project.projectId === worktree.projectId && project.git !== false,
  );
  const review = reviewFor(projection, worktree.worktreeId);
  const totals = review ? changeTotals(review.files) : undefined;
  const shell = projection.terminals.find(
    (terminal) =>
      terminal.worktreeId === worktree.worktreeId &&
      terminal.kind !== "agent" &&
      (terminal.status === "running" || terminal.status === "starting"),
  );

  const openTerminal = async () => {
    if (shell) {
      navigation.push({ name: "terminal", terminalId: shell.terminalId, threadId });
      return;
    }
    onError(undefined);
    const terminalId = newId();
    const outcome = await sendCommand(link, newShellCommand(worktree, terminalId), "The shell could not start.");
    if (outcome.ok) navigation.push({ name: "terminal", terminalId, threadId });
    else onError(outcome.error);
  };

  return {
    ...(hasGit
      ? {
          changes: {
            files: totals?.files ?? 0,
            added: totals?.additions ?? 0,
            removed: totals?.deletions ?? 0,
            onPress: () => navigation.push({ name: "changes", worktreeId: worktree.worktreeId, threadId }),
          },
        }
      : {}),
    ...(shell || online
      ? {
          terminal: {
            running: shell !== undefined,
            onPress: () => void openTerminal(),
          },
        }
      : {}),
    ...(online
      ? {
          browser: {
            onPress: () => navigation.push({ name: "browser", worktreeId: worktree.worktreeId, threadId }),
          },
        }
      : {}),
  };
}

/**
 * An agent's tools for its "..." menu, as the desktop tile's Environment popover lists them: the changes in its
 * worktree, and a shell there (the running one, or a new one).
 */
export function useAgentTools(threadId: string, onError: (message: string | undefined) => void): ToolAction[] {
  const quick = useAgentQuickTools(threadId, onError);
  const projection = useQuietProjection();
  const thread = projection?.threads.find((candidate) => candidate.threadId === threadId);
  const worktree = projection?.worktrees.find((candidate) => candidate.worktreeId === thread?.worktreeId);
  if (!projection || !thread || !worktree) return [];
  const review = reviewFor(projection, worktree.worktreeId);
  const totals = review ? changeTotals(review.files) : undefined;
  const shell = projection.terminals.find(
    (terminal) =>
      terminal.worktreeId === worktree.worktreeId &&
      terminal.kind !== "agent" &&
      (terminal.status === "running" || terminal.status === "starting"),
  );

  return [
    ...(quick.changes
      ? [
          {
            label: "Changes",
            icon: "diff" as const,
            description: totals ? spokenTotals(totals) : `On ${worktree.branch}`,
            onPress: quick.changes.onPress,
          },
        ]
      : []),
    ...(quick.terminal
      ? [
          {
            label: "Terminal",
            icon: "terminal" as const,
            description: shell ? `${shell.title || "Shell"} is running` : "Start a shell in this worktree",
            onPress: quick.terminal.onPress,
          },
        ]
      : []),
    ...(quick.browser
      ? [
          {
            label: "Browser",
            icon: "monitor" as const,
            description: "View desktop browser tabs or open localhost on this device",
            onPress: quick.browser.onPress,
          },
        ]
      : []),
  ];
}
