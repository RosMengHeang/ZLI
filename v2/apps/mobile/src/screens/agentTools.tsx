import { quietProjection, useLink, useMachine, useQuietProjection } from "../LinkContext.js";
import { changeTotals, reviewFor, spokenTotals } from "../lib/changes.js";
import { sendCommand } from "../lib/launch.js";
import type { RemoteLink } from "../lib/link.js";
import { newShellCommand } from "../lib/views.js";
import { type Navigation, useNavigation } from "../navigation.js";
import { newId } from "../platform.js";
import type { ToolAction } from "./ListActions.js";

type QuickTools = {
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

type Reach = {
  link: RemoteLink;
  navigation: Navigation;
  onError: (message: string | undefined) => void;
};

/** Uncommitted Changes (with live counts), Terminal (with whether a shell is already running), and Browser. */
function quickTools({ link, navigation, onError }: Reach, threadId: string): QuickTools {
  const { state } = link.getSnapshot();
  const projection = quietProjection(link);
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

/** `useAgentTools` for a list: reads a chat's tools when its menu opens, so rows do not each follow them. */
export function useToolsFor(onError: (message: string | undefined) => void): (threadId: string) => ToolAction[] {
  const link = useLink();
  const navigation = useNavigation();
  // A phone reaches only the chat on another machine, not its files, shells or browser.
  const elsewhere = useMachine() !== undefined;
  return (threadId) => (elsewhere ? [] : agentTools({ link, navigation, onError }, threadId));
}

/**
 * An agent's tools for its "..." menu, as the desktop tile's Environment popover lists them: the changes in its
 * worktree, and a shell there (the running one, or a new one).
 */
export function useAgentTools(threadId: string, onError: (message: string | undefined) => void): ToolAction[] {
  useQuietProjection();
  return useToolsFor(onError)(threadId);
}

function agentTools(reach: Reach, threadId: string): ToolAction[] {
  const quick = quickTools(reach, threadId);
  const projection = quietProjection(reach.link);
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
            tile: true,
            description: totals ? spokenTotals(totals) : `On ${worktree.branch}`,
            ...(totals && totals.files > 0 ? { note: spokenTotals(totals) } : {}),
            onPress: quick.changes.onPress,
          },
        ]
      : []),
    ...(quick.terminal
      ? [
          {
            label: "Terminal",
            icon: "terminal" as const,
            tile: true,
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
            tile: true,
            description: "View desktop browser tabs or open localhost on this device",
            onPress: quick.browser.onPress,
          },
        ]
      : []),
  ];
}
