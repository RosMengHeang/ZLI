import type {
  Account,
  BuddyProjection,
  MachineChat,
  ProjectProjection,
  PullRequestInfo,
  RuntimeProjection,
  WorktreeProjection,
} from "@zli-v2/contracts";
import {
  buddyChatRule,
  canRecoverWorktreeSetup,
  managedOf,
  mutedAs,
  ownChat,
  type ThreadProjection,
  threadOccupiesWorktree,
  watches,
} from "@zli-v2/contracts";
import {
  type CSSProperties,
  Fragment,
  type KeyboardEvent,
  type MouseEvent,
  memo,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { accountLabel, sessionAccountId } from "../accounts/accounts.js";
import { providerDisplayName } from "../agent/providers.js";
import { isAgentHandoffMessage } from "../chat/agentHandoff.js";
import { ChatBackdrop } from "../chat/ChatBackdrop.js";
import { CHAT_DRAG_TYPE, chatTranscript } from "../chat/chatDrag.js";
import { isCompactionRequest } from "../chat/compaction.js";
import { sideDraftKey, useFilledDrafts, writeDraft } from "../chat/drafts.js";
import { reportDoneChats } from "../chat/idleCompact.js";
import { needsLogin } from "../chat/SubAgents.js";
import { NO_PROJECT } from "../chat/scratchPlace.js";
import { limitKey } from "../limits/limits.js";
import { useRemoteMachineChats } from "../machines/frames/useRemoteMachineChats.js";
import { MachineIcon, machineKindLabel } from "../machines/MachineIcon.js";
import { machineStatus } from "../machines/machineStatus.js";
import { projectStats, removalDetail } from "../projects/removal.js";
import { trackDescription, trackText } from "../review/branches.js";
import { ConfirmDialog } from "../review/ConfirmDialog.js";
import { changeTotals } from "../review/changes.js";
import {
  cachedChatPullRequests,
  chatLinksIn,
  linksByThread,
  useChatPullRequestsVersion,
} from "../review/chatPullRequests.js";
import { ChatPullRequestMark } from "../review/PullRequestStack.js";
import { type PullRequestEntry, usePullRequestEntries } from "../review/pullRequestStore.js";
import { recordShippedPullRequest, useShippedPullRequests } from "../review/shippedPullRequests.js";
import type { MachineBridge } from "../runtime/bridge.js";
import { useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { shallowArrayEqual } from "../runtime/runtimeStore.js";
import type { RunGroup, RunState } from "../sessions/bestOf.js";
import { runStateLabel } from "../sessions/bestOf.js";
import { useChatTitlesVersion } from "../sessions/chatTitles.js";
import { isCheckoutWorktree } from "../sessions/launch.js";
import {
  type AgentSession,
  conversationThreads,
  relativeTime,
  sessionAgentName,
  sessionParents,
  sessionRenameCommand,
  sessionStatusLabel,
  sessionTitle,
} from "../sessions/sessions.js";
import { groupFinished } from "../sessions/useRunStates.js";
import { updateAppSettings, useAppSettings } from "../settings/appSettings.js";
import type { SettingsSection } from "../settings/SettingsDialog.js";
import { type ChatDetail, type ChatPart, chatLines, toolbarLines } from "../settings/sidebarCustom.js";
import { setupBadge, setupRetryLabel, worktreeSetup } from "../setup/setup.js";
import { useShortcut } from "../shell/keybindings.js";
import { BuddyAvatar } from "../teammates/BuddyAvatar.js";
import { assignChatBuddies } from "../teammates/chatBuddies.js";
import { lookOf } from "../teammates/pixelBuddies.js";
import { useActiveTheme } from "../theme/applyTheme.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { Menu, type MenuAction, MenuButton, type MenuItem, type MenuRequest } from "../ui/Menu.js";
import { ZliLogo } from "../ui/ZliLogo.js";
import { AgentStack, chatAgents } from "./AgentStack.js";
import { type ActivityChat, activityGroups, canSettle, chatSettled } from "./activity.js";
import { BranchesView } from "./BranchesView.js";
import {
  ActivityState,
  BranchName,
  besideTitle,
  ChangedLines,
  ChatMeta,
  ChatRowLines,
  MachineTag,
  WorktreePrBadge,
} from "./ChatRow.js";
import { chatPullRequest, settleKey } from "./chatPullRequest.js";
import { type MessageMatch, newestMatches } from "./chatSearch.js";
import { DraftCard } from "./DraftCard.js";
import { ProjectMark } from "./ProjectMark.js";
import { ProjectRail } from "./ProjectRail.js";
import {
  folderKey,
  isRemoteItem,
  linkIsDown,
  MachineScope,
  machineNote,
  type RemoteItem,
  RemotePullRequests,
  remoteItem,
  remoteMatches,
  remotePullRequest,
} from "./remoteChats.js";
import { SidebarToolbar, shownTools } from "./SidebarToolbar.js";
import { SidebarPlanLimits } from "./SidebarUsageStrip.js";
import { AskLine, LiveMark, LiveStep, ReplyPreview } from "./sessionLines.js";
import {
  SIDEBAR_STYLE,
  type SidebarStyle,
  useBranchesProject,
  useSettledChoices,
  useSidebarCollapsed,
} from "./sidebarLayout.js";
import { sidebarLookClass, sidebarLookStyle } from "./sidebarLook.js";
import { agentNote, sessionIsLive, sessionNeedsPerson } from "./sidebarStages.js";
import { useUnread } from "./unread.js";
import "./sidebar.css";

export type WorktreeAction = "retry" | "cancel" | "remove";

/** Board actions for one project's agents. An action is missing when it would change nothing. */
export type ProjectAgentActions = {
  focus?: (() => void) | undefined;
  open?: (() => void) | undefined;
  close?: (() => void) | undefined;
};

/** Whether any of a session's chats is one the rule names, see buddyChatRule and buddyWorkRule. */
export function sessionMatches(session: AgentSession, rule: (thread: ThreadProjection) => boolean): boolean {
  const threads = session.threads?.length ? session.threads : session.thread ? [session.thread] : [];
  return threads.some(rule);
}

const inProgress = new Set<WorktreeProjection["status"]>(["queued", "fetching", "creating", "bootstrapping"]);

/** Commits to push and pull, from the status lookup the sidebar already polls for pull requests. */
function WorktreeTrack({ entry, branch }: { entry: PullRequestEntry | undefined; branch: string }) {
  const upstream = entry?.status?.branch === branch ? entry.status.upstream : undefined;
  const text = upstream?.gone ? "" : trackText(upstream);
  if (!text) return null;
  return (
    <span className="worktree-track" title={trackDescription(upstream)}>
      <span aria-hidden="true">{text}</span>
      <span className="sr-only">{trackDescription(upstream)}</span>
    </span>
  );
}

const worktreeStatusLabel: Record<WorktreeProjection["status"], string> = {
  queued: "Queued",
  fetching: "Fetching",
  creating: "Creating",
  bootstrapping: "Preparing",
  ready: "Ready",
  failed: "Failed",
  cancelling: "Cancelling",
  cancelled: "Cancelled",
};

type Props = {
  projection: RuntimeProjection | undefined;
  sessions: readonly AgentSession[];
  /** New chats never sent. Those holding typed text are listed as drafts, so leaving one does not lose it. */
  draftSessions?: readonly AgentSession[] | undefined;
  activeSessionId: string | undefined;
  /** Running sessions without a tile on the board. */
  backgroundSessionIds: ReadonlySet<string>;
  activeWorktreeId: string | undefined;
  /** The project the person is working in. Its New agent button stays in view. */
  currentProjectId?: string | undefined;
  /** A project the person just added. The sidebar opens its folder and scrolls it into view. */
  selectedProjectId?: string | undefined;
  onSelectSession(session: AgentSession): void;
  onDeleteSession(session: AgentSession): void;
  /** Opens the dialog that names or renames a started agent. */
  onRenameSession?: ((session: AgentSession) => void) | undefined;
  /** Hands a chat to a buddy or a group, which reads it and carries on. */
  onHandToBuddy?: ((session: AgentSession) => void) | undefined;
  /** Absent where chats cannot go to another machine. */
  onMoveToMachine?: ((session: AgentSession) => void) | undefined;
  /** Takes a chat out of what the Primary reports on, or puts it back. */
  onMuteChat?: ((threadId: string, muted: boolean) => void) | undefined;
  /** Gives a chat to the Primary to run, or takes it back. */
  onManageChat?: ((threadId: string, given: boolean) => void) | undefined;
  onSelectWorktree(worktree: WorktreeProjection): void;
  onNewAgent(project?: ProjectProjection): void;
  /** Opens the issue picker for the project, to start a chat from an issue. */
  onStartFromIssue?: ((project: ProjectProjection) => void) | undefined;
  onOpenProject(): void;
  /** Removes a project from ZLI, leaving its folder on disk. Resolves to what went wrong, if anything. */
  onRemoveProject(projectId: string): Promise<string | undefined>;
  onRenameProject(projectId: string, name: string): void;
  onWorktreeAction(worktree: WorktreeProjection, action: WorktreeAction): void;
  onReviewSetup(worktree: WorktreeProjection): void;
  onShowSetupOutput(worktree: WorktreeProjection): void;
  onRetrySetup?: ((worktree: WorktreeProjection) => void) | undefined;
  onContinueSetup?: ((worktree: WorktreeProjection) => void) | undefined;
  /** Opens Settings, at `section` when given. */
  onOpenSettings(section?: SettingsSection): void;
  onOpenUsage(): void;
  /** New versions of ZLI and its agents, shown above the footer while there are any. */
  updateCard?: ReactNode;
  /** Desktop machine bridge, whose other machines' chats are listed among the ones here. */
  machine?: MachineBridge | undefined;
  /** Remote machine currently open in the main area. */
  openMachineId?: string | undefined;
  /** Opens a remote machine or one of its chats in the main area. */
  onOpenMachine?: ((machineId: string, threadId?: MachineChat["threadId"]) => void) | undefined;
  /** Best-of runs still being compared; their sessions list under the chat they came from. */
  runGroups?: readonly RunGroup[];
  runStates?: ReadonlyMap<string, RunState>;
  onCompareRuns?(group: RunGroup): void;
  /** Undefined until the saved accounts have loaded. */
  accounts?: readonly Account[] | undefined;
  /** Shows, opens, or closes all of a project's tiles at once. Without it project rows offer none of these. */
  projectAgentActions?: ((projectId: string) => ProjectAgentActions) | undefined;
  /** Opens the Buddies panel, on one buddy when given. Without it the sidebar lists no buddies. */
  onOpenBuddies?: ((buddyId?: string) => void) | undefined;
  /** Opens the pull requests page: every pull request on the left, the chosen one on the right. */
  onOpenPullRequests?: (() => void) | undefined;
  pullRequestsOpen?: boolean | undefined;
  /** The buddy whose chat is open, or "team" for the buddies' home. */
  activeBuddyId?: string | undefined;
  /** Hides the sidebar from the parked Project rail style, which has no window bar of its own. */
  onHideSidebar?: (() => void) | undefined;
  /** The tree unless a test asks for a parked style. */
  sidebarStyle?: SidebarStyle;
  /** Opens the command palette from the Project rail strip. */
  onOpenSearch?: (() => void) | undefined;
  /** Starts a branch from the parked styles' + buttons. Without it they start a new chat. */
  onCreateWorktree?: ((project?: ProjectProjection) => void) | undefined;
  /** The folder scratch chats run in, once it is a project. Listed first, as No project. */
  scratchProjectId?: string | undefined;
};

/** What the sidebar calls the scratch folder: its chats belong to no project of the person's. */
const SCRATCH_NAME = NO_PROJECT;

const noGroups: readonly RunGroup[] = [];
const noSessions: readonly AgentSession[] = [];
const noWorktrees: readonly WorktreeProjection[] = [];
const noAncestors: ReadonlySet<string> = new Set();
const SCOPE_KEY = "zli.sidebar.scope";
const noStates: ReadonlyMap<string, RunState> = new Map();

/** How many projects without agents it takes before they fold into one row. */
const FOLD_QUIET_PROJECTS = 3;
/** How long Undo stays after a chat is marked done. */
const UNDO_MS = 8_000;

/** A project lists this many chats; quiet ones past it fold into one row, so old chats never bury new ones. */
const RECENT_CHATS = 5;
/** A chat found on another machine names its folder and branch, whatever the view's own rows show. */
const FOUND_LINES = chatLines({}, "activity");
const noOlder: ReadonlySet<string> = new Set();

/** Every chat row the keyboard walks, in the order they show: the list, Working included, then the Done row. */
const chatRows = ".sidebar-scroll .session-row, .sidebar-settled .session-row";

export const Sidebar = memo(function Sidebar({
  projection: givenProjection,
  sessions: allSessions,
  draftSessions = noSessions,
  activeSessionId,
  backgroundSessionIds,
  activeWorktreeId,
  currentProjectId,
  selectedProjectId,
  onSelectSession,
  onDeleteSession,
  onRenameSession,
  onHandToBuddy,
  onMoveToMachine,
  onMuteChat,
  onManageChat,
  onSelectWorktree,
  onNewAgent,
  onStartFromIssue,
  onOpenProject,
  onRemoveProject,
  onRenameProject,
  onWorktreeAction,
  onReviewSetup,
  onShowSetupOutput,
  onRetrySetup,
  onContinueSetup,
  onOpenSettings,
  onOpenUsage,
  updateCard,
  machine,
  openMachineId,
  onOpenMachine,
  runGroups = noGroups,
  runStates = noStates,
  onCompareRuns = () => undefined,
  accounts,
  projectAgentActions,
  onOpenBuddies,
  activeBuddyId,
  onOpenPullRequests,
  pullRequestsOpen = false,
  onHideSidebar,
  sidebarStyle = SIDEBAR_STYLE,
  onOpenSearch,
  onCreateWorktree,
  scratchProjectId,
}: Props) {
  // Every list here names the scratch folder the same way, so it is renamed once, before anything reads it.
  const projection = useMemo(
    () =>
      givenProjection && scratchProjectId
        ? {
            ...givenProjection,
            projects: givenProjection.projects.map((project) =>
              project.projectId === scratchProjectId ? { ...project, name: SCRATCH_NAME } : project,
            ),
          }
        : givenProjection,
    [givenProjection, scratchProjectId],
  );
  const { remotes, remoteChats, focus } = useRemoteMachineChats(machine);
  const remoteItems = useMemo(() => remoteChats.map(remoteItem), [remoteChats]);
  const remoteFolders = useMemo(() => {
    const folders = new Map<string, { name: string; items: RemoteItem[] }>();
    for (const item of remoteItems) {
      const name = item.remote.chat.project;
      const folder = folders.get(folderKey(name));
      if (folder) folder.items.push(item);
      else folders.set(folderKey(name), { name: name ?? SCRATCH_NAME, items: [item] });
    }
    return folders;
  }, [remoteItems]);
  const newAgentShortcut = useShortcut("newAgent");
  const settingsShortcut = useShortcut("settings");
  const sidebarShortcut = useShortcut("toggleSidebar");
  const paletteShortcut = useShortcut("palette");
  const [confirmRemoveId, setConfirmRemoveId] = useState<string>();
  const [contextMenu, setContextMenu] = useState<MenuRequest>();
  const [confirmRemoveProjectId, setConfirmRemoveProjectId] = useState<string>();
  const [removingProjectId, setRemovingProjectId] = useState<string>();
  const [removeProjectProblem, setRemoveProjectProblem] = useState<{
    projectId: string;
    message: string;
  }>();
  const [renamingProjectId, setRenamingProjectId] = useState<string>();
  const layout = useSidebarCollapsed();
  // Chats whose work is over sink to the Settled row at the foot of the sidebar. It starts folded.
  const settledChoices = useSettledChoices();
  const [settledOpen, setSettledOpen] = useState(false);
  /** The Working row under Needs input starts open, so running chats are in view until the person folds them. */
  const [workingOpen, setWorkingOpen] = useState(true);
  // The chat just settled from its row, offered back for a few seconds.
  const [justSettled, setJustSettled] = useState<{
    sessionId: string;
    title: string;
    byKeyboard: boolean;
    undo(): void;
  }>();
  useEffect(() => {
    if (!justSettled) return;
    const timer = setTimeout(() => setJustSettled(undefined), UNDO_MS);
    return () => clearTimeout(timer);
  }, [justSettled]);
  // A buddy's own conversation lives on the Buddies page. Its jobs do not: they are real agent chats on their own
  // branches, so they are listed here with the other chats.
  const sessions = useMemo(() => {
    const isBuddyChat = buddyChatRule({ buddies: projection?.buddies, tasks: projection?.tasks });
    return allSessions.filter((session) => !sessionMatches(session, isBuddyChat));
  }, [allSessions, projection?.buddies, projection?.tasks]);
  const filledDrafts = useFilledDrafts();
  const unsentDrafts = draftSessions.filter((session) => filledDrafts.has(session.sessionId));
  /**
   * The chat holds unsent text in its message box or its side question. The open chat is never marked: its text is
   * in front of the person, so the mark appears only once they switch away.
   */
  const holdsDraft = (session: AgentSession) => {
    if (session.sessionId === activeSessionId) return false;
    const key = session.thread ? (session.thread.sessionId ?? session.thread.threadId) : session.sessionId;
    return filledDrafts.has(key) || filledDrafts.has(sideDraftKey(key));
  };
  // An agent brought into a chat answers inside that chat, so its replies are read there, not flagged here.
  const ownChats = useMemo(() => sessions.filter((session) => !session.thread?.joins), [sessions]);
  // Every chat gets a buddy the first time it is listed, picked so the chats around it look different.
  const chatOrder = [...sessions]
    .sort((left, right) => (left.createdAt ?? "").localeCompare(right.createdAt ?? ""))
    .map((session) => session.sessionId)
    .join(" ");
  useEffect(() => {
    if (chatOrder) assignChatBuddies(chatOrder.split(" "));
  }, [chatOrder]);
  const { unread, clear: clearUnread } = useUnread(ownChats, activeSessionId, projection !== undefined);
  /** Projects whose older chats the person unfolded. */
  const [olderOpen, setOlderOpen] = useState<ReadonlySet<string>>(noOlder);
  useChatTitlesVersion();
  const [now, setNow] = useState(() => Date.now());
  const prEntries = usePullRequestEntries();
  const shippedPullRequests = useShippedPullRequests();
  const projects = projection?.projects ?? [];
  // Chats without a project first, then pinned projects; the sort is stable, so each group keeps its order.
  const rank = (project: ProjectProjection) =>
    project.projectId === scratchProjectId ? 2 : Number(layout.pinned(project.projectId));
  const orderedProjects = [...projects].sort((left, right) => rank(right) - rank(left));
  const worktrees = projection?.worktrees ?? [];
  // Built once per projection, so search and the rows look a chat's worktree and project up without a scan each.
  const worktreeById = useMemo(
    () =>
      new Map<string, WorktreeProjection>(
        (projection?.worktrees ?? []).map((worktree) => [worktree.worktreeId, worktree]),
      ),
    [projection?.worktrees],
  );
  const worktreesByProject = useMemo(() => {
    const byProject = new Map<string, WorktreeProjection[]>();
    for (const worktree of projection?.worktrees ?? [])
      byProject.set(worktree.projectId, [...(byProject.get(worktree.projectId) ?? []), worktree]);
    return byProject;
  }, [projection?.worktrees]);
  const projectById = useMemo(
    () => new Map((projection?.projects ?? []).map((project) => [project.projectId, project])),
    [projection?.projects],
  );
  // The project each folder name stands for here, so a chat in the same folder on another machine joins it.
  const projectsByFolder = useMemo(() => {
    const byFolder = new Map<string, ProjectProjection>();
    for (const project of projection?.projects ?? [])
      if (!byFolder.has(folderKey(project.name))) byFolder.set(folderKey(project.name), project);
    return byFolder;
  }, [projection?.projects]);
  // The pull requests each chat's agents linked, as the rows' stacks last read them.
  const linksPerThread = useMemo(() => linksByThread(projection?.messages), [projection?.messages]);
  const linkedReadVersion = useChatPullRequestsVersion();
  const linkedPullRequests = (session: AgentSession): readonly PullRequestInfo[] =>
    session.thread
      ? cachedChatPullRequests(
          session.worktreeId,
          chatLinksIn(
            (threadId) => linksPerThread.get(threadId),
            conversationThreads(session.thread, session.threads).map((thread) => thread.threadId),
          ),
        )
      : [];
  /**
   * A chat's own pull request, see chatPullRequest: kept after the folder moves on or is removed. The project's
   * checkout is shared, so its branch's pull request does not speak for a chat there; the ones it linked still do.
   */
  const pullRequestOfChat = (session: AgentSession): PullRequestInfo | undefined => {
    const shipped = shippedPullRequests.get(session.sessionId);
    const linked = linkedPullRequests(session);
    const worktree = worktreeById.get(session.worktreeId);
    const shared = !worktree || isCheckoutWorktree(worktree, projectById.get(worktree.projectId));
    const current = shared ? undefined : prEntries.get(worktree.worktreeId)?.status?.pullRequest;
    return chatPullRequest(session, current, shipped, linked);
  };
  // A chat's own merged or closed pull request is kept with it, so it stays Settled after a restart, before the links
  // are read again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pullRequestOfChat reads exactly these.
  useEffect(() => {
    for (const session of sessions) {
      if (session.mode !== "chat") continue;
      const own = pullRequestOfChat(session);
      if (own && own.state !== "OPEN") recordShippedPullRequest(session.sessionId, own);
    }
  }, [sessions, prEntries, shippedPullRequests, linksPerThread, linkedReadVersion, worktreeById, projectById]);
  // When the person last wrote in each thread. Compacting and handed-over notes are not them asking for more work.
  const askedAtByThread = useMemo(() => {
    const asked = new Map<string, string>();
    for (const message of projection?.messages ?? []) {
      if (message.role !== "user" || !message.createdAt) continue;
      const latest = asked.get(message.threadId);
      if (latest && Date.parse(latest) >= Date.parse(message.createdAt)) continue;
      if (isCompactionRequest(message) || isAgentHandoffMessage(message)) continue;
      asked.set(message.threadId, message.createdAt);
    }
    return asked;
  }, [projection?.messages]);
  const settleChat = (session: AgentSession, settled: boolean) =>
    settledChoices.choose(session.sessionId, settled, settleKey(pullRequestOfChat(session)));
  /** Whether a chat belongs in Settled. */
  const isSettled = (session: AgentSession) => {
    const pullRequest = pullRequestOfChat(session);
    // A chat that went on in a new thread was last written to in the newest one.
    const askedAt = session.thread ? askedAtByThread.get(session.thread.threadId) : undefined;
    return chatSettled({
      // What the row shows: a chat whose sub-agent still runs or waits is not done.
      status: placeStatus(session),
      pullRequestState: pullRequest?.state,
      choice: settledChoices.choice(session.sessionId, settleKey(pullRequest), askedAt),
      unread: unread.has(session.sessionId),
      askedAt,
      closedAt: pullRequest?.closedAt,
      since: settledChoices.since,
    });
  };
  const settleRemote = (item: RemoteItem, settled: boolean) =>
    settledChoices.choose(item.sessionId, settled, settleKey(remotePullRequest(item, prEntries, true)));
  const isRemoteSettled = (item: RemoteItem) => {
    const pullRequest = remotePullRequest(item, prEntries, true);
    const { askedAt } = item.remote.chat;
    return chatSettled({
      status: item.status,
      pullRequestState: pullRequest?.state,
      choice: settledChoices.choice(item.sessionId, settleKey(pullRequest), askedAt),
      unread: false,
      askedAt,
      closedAt: pullRequest?.closedAt,
      since: settledChoices.since,
    });
  };
  const threads = projection?.threads ?? [];
  const activeSession = sessions.find((session) => session.sessionId === activeSessionId);
  // The open chat as it was when opened. The activity list keeps it there, so it does not move while being read.
  const heldChat = useRef<ActivityChat | undefined>(undefined);
  const activeRemote =
    focus && focus.machineId === openMachineId
      ? remoteItems.find(
          ({ remote }) => remote.machine.machineId === focus.machineId && remote.chat.threadId === focus.threadId,
        )
      : undefined;
  const openChat: ActivityChat | undefined = activeRemote ?? activeSession;
  if (heldChat.current?.sessionId !== openChat?.sessionId) {
    heldChat.current = openChat && {
      sessionId: openChat.sessionId,
      status: openChat.status,
      updatedAt: openChat.updatedAt,
      createdAt: openChat.createdAt,
    };
  }
  const runIds = new Set(runGroups.flatMap((group) => group.sessionIds));
  const groupsBySource = new Map<string, RunGroup[]>();
  for (const group of runGroups) {
    groupsBySource.set(group.sourceSessionId, [...(groupsBySource.get(group.sourceSessionId) ?? []), group]);
  }
  const parents = sessionParents(sessions);
  const nativeOwners = useRuntimeSelector(
    (state) =>
      state?.activities?.filter((step) => step.subAgent && step.status === "running").map((step) => step.threadId) ??
      [],
    shallowArrayEqual,
  );
  const workingTree = new Set<string>();
  const blockedTree = new Map<string, string>();
  for (const session of sessions) {
    const reason = session.thread?.usageLimit
      ? "Limit reached"
      : needsLogin(session.thread)
        ? "Sign in required"
        : session.status === "waiting" && parents.has(session.sessionId)
          ? "Needs input"
          : undefined;
    if (reason) {
      let ancestor: AgentSession | undefined = session;
      const seen = new Set<string>();
      while (ancestor && !seen.has(ancestor.sessionId)) {
        const id = ancestor.sessionId;
        seen.add(id);
        const previous = blockedTree.get(id);
        blockedTree.set(id, previous && previous !== reason ? "Needs attention" : reason);
        ancestor = parents.get(id);
      }
    }
    const native =
      session.thread &&
      nativeOwners.length > 0 &&
      conversationThreads(session.thread, session.threads).some(
        (thread) => thread.status !== "stopped" && thread.status !== "failed" && nativeOwners.includes(thread.threadId),
      );
    if (!native && session.status !== "working" && session.status !== "starting") continue;
    if (!native && !parents.has(session.sessionId)) continue;
    let current: AgentSession | undefined = session;
    while (current && !workingTree.has(current.sessionId)) {
      workingTree.add(current.sessionId);
      current = parents.get(current.sessionId);
    }
  }
  const attentionLabel = (session: AgentSession) => {
    const reason = blockedTree.get(session.sessionId);
    if (!reason) return undefined;
    if (session.status === "waiting" && !session.thread?.usageLimit) return "Needs input";
    if (workingTree.has(session.sessionId) || session.status === "working" || session.status === "starting")
      return session.thread?.usageLimit || session.status === "failed"
        ? "Needs attention"
        : "Working · Needs attention";
    return reason;
  };
  const displayStatus = (session: AgentSession) =>
    session.status !== "waiting" && session.status !== "failed" && workingTree.has(session.sessionId)
      ? "working"
      : session.status;
  /** What a chat's row says it is doing: a chat whose sub-agent runs or needs the person counts as doing so itself. */
  const shownStatus = (session: AgentSession) =>
    blockedTree.has(session.sessionId) ? "waiting" : displayStatus(session);
  /** Where a chat belongs. Compacting is not work, so a chat keeps its place while its row says Working. */
  const placeStatus = (session: AgentSession) =>
    session.compacted && session.status === "working" && !workingTree.has(session.sessionId)
      ? "ready"
      : shownStatus(session);
  const doneThreadIds = sessions.flatMap((session) =>
    session.thread && isSettled(session) ? [session.thread.threadId] : [],
  );
  const doneKey = doneThreadIds.join(" ");
  // The runtime leaves these alone when it compacts long chats the person stepped away from.
  // biome-ignore lint/correctness/useExhaustiveDependencies: doneKey stands for the list.
  useEffect(() => {
    if (projection) reportDoneChats(doneThreadIds);
  }, [doneKey, projection !== undefined]);
  const subAgentsOf = new Map<string, AgentSession[]>();
  for (const session of [...sessions].sort((left, right) =>
    (left.createdAt ?? "").localeCompare(right.createdAt ?? ""),
  )) {
    const parent = parents.get(session.sessionId);
    if (!parent || runIds.has(session.sessionId)) continue;
    subAgentsOf.set(parent.sessionId, [...(subAgentsOf.get(parent.sessionId) ?? []), session]);
  }
  /** Every agent a chat started, and the ones those started. Agents brought into a chat talk inside it. */
  const agentsUnder = (session: AgentSession): AgentSession[] => {
    const found = new Map<string, AgentSession>();
    const collect = (sessionId: string) => {
      for (const child of subAgentsOf.get(sessionId) ?? []) {
        if (child.sessionId === session.sessionId || child.thread?.joins || found.has(child.sessionId)) continue;
        found.set(child.sessionId, child);
        collect(child.sessionId);
      }
    };
    collect(session.sessionId);
    return [...found.values()];
  };

  // Once several projects sit empty beside ones in use, as after setup adds every folder found, the empty
  // ones fold into one row. Pinned and selected projects stay listed; a short list is left as it is.
  const [moreOpen, setMoreOpen] = useState(false);
  const worked = new Set(
    worktrees
      .filter(
        (worktree) =>
          worktree.kind === "worktree" ||
          worktree.status !== "ready" ||
          sessions.some((session) => session.worktreeId === worktree.worktreeId) ||
          unsentDrafts.some((session) => session.worktreeId === worktree.worktreeId),
      )
      .map((worktree) => worktree.projectId),
  );
  const listed = (project: ProjectProjection) =>
    worked.has(project.projectId) ||
    remoteFolders.has(folderKey(project.name)) ||
    layout.pinned(project.projectId) ||
    [
      selectedProjectId,
      currentProjectId,
      renamingProjectId,
      removingProjectId,
      removeProjectProblem?.projectId,
    ].includes(project.projectId);
  const quiet = orderedProjects.filter((project) => !listed(project));
  const fold = quiet.length >= FOLD_QUIET_PROJECTS && quiet.length < orderedProjects.length;
  const listedProjects = fold ? orderedProjects.filter(listed) : orderedProjects;
  const quietProjects = fold ? quiet : [];

  const asideRef = useRef<HTMLElement>(null);
  const {
    tintProjects,
    chatTint,
    compactChats,
    sidebarView,
    sidebarLook,
    sidebarCustom,
    layout: windowLayout,
  } = useAppSettings();
  const theme = useActiveTheme();
  const [branchesProjectId, chooseBranchesProject] = useBranchesProject();
  const branchesProject = projects.find((project) => project.projectId === branchesProjectId);
  // Which chats the activity list shows: all of them, or one project's. Remembered in this browser.
  const [scope, setScope] = useState<string>(() => {
    try {
      return window.localStorage.getItem(SCOPE_KEY) ?? "all";
    } catch {
      return "all";
    }
  });
  const pickScope = (next: string) => {
    setScope(next);
    try {
      window.localStorage.setItem(SCOPE_KEY, next);
    } catch {
      // Blocked storage: the choice lasts until the window closes.
    }
  };
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const { expandProject } = layout;
  useEffect(() => {
    if (!selectedProjectId) return;
    expandProject(selectedProjectId);
    [...(asideRef.current?.querySelectorAll<HTMLElement>(".sidebar-project") ?? [])]
      .find((section) => section.dataset.projectId === selectedProjectId)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [selectedProjectId, expandProject]);

  // Relative times only need minute precision.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const renderGroup = (group: RunGroup, projectWorktrees: readonly WorktreeProjection[]) => {
    const finished = groupFinished(group, runStates);
    const count = group.sessionIds.length;
    const doneCount = group.sessionIds.filter((sessionId) => runStates.get(sessionId) !== "running").length;
    return (
      <fieldset className="run-group" aria-label={`Best of ${count} from ${group.label}`}>
        <div className="run-group-head">
          <Icon name="split" size={11} />
          <span className="run-group-title" title={group.prompt}>
            Best of {count}
          </span>
          {finished ? (
            <Button variant="ghost" size="xs" className="run-group-compare" onClick={() => onCompareRuns(group)}>
              Compare
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="xs"
              className="run-group-progress"
              aria-label={`Watch the runs, ${doneCount} of ${count} done`}
              onClick={() => onCompareRuns(group)}
            >
              {doneCount} of {count} done
            </Button>
          )}
        </div>
        <ul className="session-list run-list">
          {group.sessionIds.map((sessionId, index) => {
            const run = sessions.find((session) => session.sessionId === sessionId);
            return run ? renderSession(run, projectWorktrees, undefined, index + 1) : null;
          })}
        </ul>
      </fieldset>
    );
  };

  /** Everything a worktree row or an agent's branch line needs to say about its worktree. */
  const worktreeInfo = (worktree: WorktreeProjection) => {
    const live = threads.some(
      (thread) => thread.worktreeId === worktree.worktreeId && threadOccupiesWorktree(thread.status),
    );
    const changed = projection?.reviews?.find((review) => review.worktreeId === worktree.worktreeId)?.files.length;
    const setup = worktreeSetup(projection, worktree.worktreeId);
    const badge = setupBadge(worktree, setup);
    const needsApproval = setup?.status === "waiting";
    const canRetrySetup = canRecoverWorktreeSetup(setup);
    const setupPaused = canRetrySetup && !setup?.continued;
    const setupProblem =
      setup && (setup.status === "invalid" || setupPaused)
        ? (setup.errorMessage ?? (setup.status === "interrupted" ? "Setup was interrupted." : "Setup failed."))
        : undefined;
    const dotClass =
      badge?.tone === "attention"
        ? "status-waiting"
        : badge?.tone === "danger"
          ? "status-failed"
          : `status-${worktree.status}`;
    const statusClass = badge
      ? badge.tone === "danger"
        ? " is-danger"
        : badge.tone === "attention"
          ? " is-attention"
          : ""
      : worktree.status === "ready"
        ? " is-ready"
        : worktree.status === "failed"
          ? " is-danger"
          : "";
    return {
      live,
      changed,
      checkout: worktree.kind === "checkout",
      setup,
      badge,
      setupProblem,
      needsApproval,
      canRetrySetup,
      setupPaused,
      dotClass,
      statusClass,
      statusText: badge?.label ?? worktreeStatusLabel[worktree.status],
      needsAttention: worktree.status === "failed" || Boolean(setupProblem) || needsApproval,
      /** What went wrong, in words, when there are any. The note under the row shows them. */
      problem: (worktree.status === "failed" ? worktree.errorMessage : undefined) ?? setupProblem,
    };
  };

  /** What the "..." menu on a worktree row offers. Fixes that need the person also show in the row. */
  const worktreeMenuItems = (worktree: WorktreeProjection, info: ReturnType<typeof worktreeInfo>): MenuItem[] => {
    const busy = inProgress.has(worktree.status);
    const items: MenuItem[] = [];
    if (info.needsApproval)
      items.push({
        label: "Review setup",
        icon: "check",
        run: () => onReviewSetup(worktree),
      });
    if (info.canRetrySetup && info.setup && onRetrySetup)
      items.push({
        label: setupRetryLabel(info.setup),
        icon: "reload",
        run: () => onRetrySetup(worktree),
      });
    if (info.setup?.terminalId)
      items.push({
        label: "Setup output",
        icon: "terminal",
        run: () => onShowSetupOutput(worktree),
      });
    if (info.setupPaused && onContinueSetup)
      items.push({
        label: "Continue anyway",
        icon: "play",
        run: () => onContinueSetup(worktree),
      });
    if (worktree.status === "failed")
      items.push({
        label: "Retry",
        icon: "reload",
        run: () => onWorktreeAction(worktree, "retry"),
      });
    if (busy)
      items.push({
        label: "Cancel",
        icon: "x",
        run: () => onWorktreeAction(worktree, "cancel"),
      });
    // A checkout never touches disk when removed, so it can go even while it is stuck.
    if (!busy || info.checkout) {
      if (items.length > 0) items.push({ separator: true });
      items.push({
        label: info.checkout ? "Forget checkout" : "Delete worktree",
        icon: "trash",
        tone: "danger",
        disabled: info.live,
        title: info.live
          ? "Stop the agents in this worktree first"
          : info.checkout
            ? "Remove from ZLI. Files stay on disk."
            : "Delete this worktree and its folder",
        run: () => setConfirmRemoveId(worktree.worktreeId),
      });
    }
    return items;
  };

  /** Fixes that need the person, and the delete confirm, shown in the flow under the row. */
  const renderWorktreeFixes = (worktree: WorktreeProjection, info: ReturnType<typeof worktreeInfo>) => {
    const confirming = confirmRemoveId === worktree.worktreeId;
    if (!confirming && !info.needsAttention) return null;
    return (
      <div className="worktree-actions">
        {confirming ? (
          <>
            <Button
              variant="ghost"
              size="xs"
              className="is-danger"
              onClick={() => {
                setConfirmRemoveId(undefined);
                onWorktreeAction(worktree, "remove");
              }}
            >
              {info.checkout ? "Forget checkout" : "Delete worktree"}
            </Button>
            <Button variant="ghost" size="xs" onClick={() => setConfirmRemoveId(undefined)}>
              Keep
            </Button>
          </>
        ) : (
          <>
            {info.needsApproval ? (
              <Button variant="ghost" size="xs" icon="check" onClick={() => onReviewSetup(worktree)}>
                Review setup
              </Button>
            ) : null}
            {info.setupPaused && info.setup && onRetrySetup ? (
              <Button variant="ghost" size="xs" icon="reload" onClick={() => onRetrySetup(worktree)}>
                {setupRetryLabel(info.setup)}
              </Button>
            ) : null}
            {info.setup?.terminalId ? (
              <Button variant="ghost" size="xs" icon="terminal" onClick={() => onShowSetupOutput(worktree)}>
                Setup output
              </Button>
            ) : null}
            {info.setupPaused && onContinueSetup ? (
              <Button variant="ghost" size="xs" onClick={() => onContinueSetup(worktree)}>
                Continue anyway
              </Button>
            ) : null}
            {worktree.status === "failed" ? (
              <Button variant="ghost" size="xs" icon="reload" onClick={() => onWorktreeAction(worktree, "retry")}>
                Retry
              </Button>
            ) : null}
          </>
        )}
      </div>
    );
  };
  /** What went wrong with a worktree, in words, under the row that shows it. */
  const worktreeNote = (worktree: WorktreeProjection, info: ReturnType<typeof worktreeInfo>) =>
    worktree.status === "failed" && worktree.errorMessage ? (
      <p className="sidebar-note is-error" role="status">
        {worktree.errorMessage}
      </p>
    ) : info.setupProblem ? (
      <p className="sidebar-note is-error" role="status">
        {info.setupProblem}
      </p>
    ) : null;

  /** Board actions for the project's agents. Each is off when it would change nothing. */
  const projectAgentItems = (project: ProjectProjection): MenuItem[] => {
    if (!projectAgentActions) return [];
    const actions = projectAgentActions(project.projectId);
    const hasAgents = sessions.some((session) =>
      worktrees.some(
        (worktree) => worktree.worktreeId === session.worktreeId && worktree.projectId === project.projectId,
      ),
    );
    const item = (
      label: string,
      icon: MenuAction["icon"],
      run: (() => void) | undefined,
      title: string,
      unchanged: string,
    ): MenuItem => ({
      label,
      icon,
      disabled: !run,
      title: !hasAgents ? "This project has no agents yet." : run ? title : unchanged,
      run: run ?? (() => undefined),
    });
    return [
      { separator: true },
      item(
        "Show only this project",
        "eye",
        actions.focus,
        "Hide other projects' agents and bring back this project's tiles.",
        "Only this project's agents are on the board.",
      ),
      item("Open all agents", "grid", actions.open, "Open a tile for every agent here.", "All agents here are open."),
      item(
        "Close all agents",
        "minimize",
        actions.close,
        "Hide their tiles. The agents keep running.",
        "No agents here are open.",
      ),
    ];
  };

  /** What a project's "..." menu, and a right-click on its row, offers. */
  const projectMenuItems = (project: ProjectProjection): MenuItem[] => [
    { label: "New chat", icon: "squarePen", run: () => onNewAgent(project) },
    ...(onStartFromIssue
      ? [{ label: "Start from issue", icon: "issue" as const, run: () => onStartFromIssue(project) }]
      : []),
    ...projectAgentItems(project),
    { separator: true },
    {
      label: "Remove project",
      icon: "trash",
      tone: "danger",
      title: "Remove from ZLI. The folder stays on disk.",
      run: () => {
        setRemoveProjectProblem(undefined);
        setConfirmRemoveProjectId(project.projectId);
      },
    },
  ];

  /** A right-click on a project's row adds pinning and renaming to its "..." menu. */
  const projectContextItems = (project: ProjectProjection): MenuItem[] => [
    {
      label: layout.pinned(project.projectId) ? "Unpin" : "Pin",
      icon: "pin",
      run: () => layout.togglePinned(project.projectId),
    },
    {
      label: "Edit",
      icon: "pencil",
      title: "Rename this project",
      run: () => setRenamingProjectId(project.projectId),
    },
    { separator: true },
    ...projectMenuItems(project),
  ];

  const renderProjectRename = (project: ProjectProjection) => (
    <input
      className="project-rename"
      aria-label={`Rename ${project.name}`}
      defaultValue={project.name}
      // biome-ignore lint/a11y/noAutofocus: the field opens because the person chose Edit.
      autoFocus
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.currentTarget.value = project.name;
        if (event.key === "Enter" || event.key === "Escape") event.currentTarget.blur();
      }}
      onBlur={(event) => {
        setRenamingProjectId(undefined);
        const name = event.currentTarget.value.trim();
        if (name && name !== project.name) onRenameProject(project.projectId, name);
      }}
    />
  );

  const removeProject = async (project: ProjectProjection) => {
    setRemovingProjectId(project.projectId);
    setRemoveProjectProblem(undefined);
    const problem = await onRemoveProject(project.projectId);
    setRemovingProjectId(undefined);
    if (problem) {
      setRemoveProjectProblem({
        projectId: project.projectId,
        message: problem,
      });
      return;
    }
    setConfirmRemoveProjectId(undefined);
  };

  /** Removing takes two clicks on purpose: the menu only asks, and this dialog confirms. */
  const renderProjectConfirm = () => {
    const project = projects.find((entry) => entry.projectId === confirmRemoveProjectId);
    if (!project) return null;
    const problem = removeProjectProblem?.projectId === project.projectId ? removeProjectProblem.message : undefined;
    return (
      <ConfirmDialog
        label="Remove project"
        title={`Remove ${project.name} from ZLI?`}
        detail={
          <>
            {removalDetail(projectStats(projection, project))}
            {problem ? (
              <span className="project-confirm-problem" role="alert">
                {problem}
              </span>
            ) : null}
          </>
        }
        confirmLabel="Remove"
        busy={removingProjectId === project.projectId}
        onConfirm={() => void removeProject(project)}
        onCancel={() => setConfirmRemoveProjectId(undefined)}
      />
    );
  };

  /** A worktree no agent runs in: selectable, and removable from its hover actions. */
  const renderWorktree = (worktree: WorktreeProjection) => {
    const info = worktreeInfo(worktree);
    const active = activeWorktreeId === worktree.worktreeId;
    return (
      <li className="worktree-entry" key={worktree.worktreeId}>
        <button
          className={`worktree-row${active ? " is-active" : ""}`}
          type="button"
          onClick={() => onSelectWorktree(worktree)}
          title={[worktree.path, worktree.status === "failed" ? worktree.errorMessage : undefined, info.setupProblem]
            .filter(Boolean)
            .join("\n")}
          data-live-agent={info.live ? "true" : "false"}
          aria-current={active ? "true" : undefined}
        >
          <span className={`status-dot ${info.dotClass}`} aria-hidden="true" />
          <span className="worktree-name">{worktree.branch}</span>
          <span className="worktree-meta">
            <WorktreeTrack entry={prEntries.get(worktree.worktreeId)} branch={worktree.branch} />
            <WorktreePrBadge pullRequest={prEntries.get(worktree.worktreeId)?.status?.pullRequest} />
            {/* Ready goes without saying; screen readers still hear it. Anything else shows. */}
            <span
              className={`worktree-status${info.statusClass}${worktree.status === "ready" && !info.setupProblem ? " sr-only" : ""}`}
            >
              {info.statusText}
            </span>
            {info.changed ? (
              <span className="count" title={`${info.changed} changed files`}>
                {info.changed}
              </span>
            ) : null}
          </span>
        </button>
        <span className="row-more">
          <MenuButton
            label="Worktree actions"
            tooltip="More"
            size="xs"
            items={() => worktreeMenuItems(worktree, info)}
          />
        </span>
        {worktreeNote(worktree, info)}
        {renderWorktreeFixes(worktree, info)}
      </li>
    );
  };

  /** Opens a menu at the pointer. Shift+F10 or the Menu key fire this with no pointer position, so it opens under the row. */
  const openContextMenu = (event: MouseEvent<HTMLElement>, label: string, items: () => MenuItem[]) => {
    event.preventDefault();
    const row = event.currentTarget.getBoundingClientRect();
    const fromKeyboard = event.clientX === 0 && event.clientY === 0;
    setContextMenu({
      x: fromKeyboard ? row.left : event.clientX,
      y: fromKeyboard ? row.bottom : event.clientY,
      label,
      items: items(),
    });
  };

  /** Marks a chat the Primary runs. */
  const withPrimary = (session: AgentSession) => {
    if (!projection?.managed?.length || !session.thread || !managedOf(projection, session.thread)) return null;
    const primary = projection.buddies?.find((buddy) => buddy.role === "primary" && !buddy.archived);
    return primary ? <span className="session-with">With {primary.name}</span> : null;
  };

  /** What the "..." menu on an agent row offers. */
  const sessionMenuItems = (session: AgentSession, worktree: WorktreeProjection | undefined): MenuItem[] => {
    const items: MenuItem[] = [];
    if (onRenameSession && session.mode !== "chat" && sessionRenameCommand(session, null)) {
      const label = sessionAgentName(session) ? "Rename agent" : "Name agent";
      items.push({ label, icon: "pencil", run: () => onRenameSession(session) });
    }
    if (onHandToBuddy && (session.thread || session.terminal))
      items.push({
        label: "Hand to a buddy",
        icon: "users",
        title: "A buddy or group reads this chat and carries on",
        run: () => onHandToBuddy(session),
      });
    if (onMoveToMachine && session.thread && !session.thread.move)
      items.push({
        label: "Move to another machine",
        icon: "monitor",
        title: "The chat and its files go on there",
        run: () => onMoveToMachine(session),
      });
    const watch = projection?.buddySettings?.watch;
    const primary = projection?.buddies?.find((buddy) => buddy.role === "primary" && !buddy.archived);
    const { thread } = session;
    if (onManageChat && thread && primary && ownChat(thread)) {
      const given = projection && managedOf(projection, thread) !== undefined;
      items.push({
        label: given ? `Take back from ${primary.name}` : `Give to ${primary.name}`,
        icon: "users",
        title: given ? undefined : `${primary.name} runs it until it is done, and asks you about big steps`,
        run: () => onManageChat(thread.threadId, !given),
      });
    }
    if (
      onMuteChat &&
      thread &&
      watch &&
      primary &&
      watches({ buddySettings: { watch: { ...watch, muted: [] } } }, thread)
    ) {
      const muted = watch.muted.includes(mutedAs(thread));
      items.push({
        label: muted ? `Report to ${primary.name}` : `Don't report to ${primary.name}`,
        icon: "bell",
        run: () => onMuteChat(thread.threadId, !muted),
      });
    }
    const pinned = layout.chatPinned(session.sessionId);
    items.push({
      label: pinned ? "Unpin chat" : "Pin chat",
      icon: "pin",
      title: pinned ? undefined : "Keep this chat at the top of its project",
      run: () => layout.toggleChatPinned(session.sessionId),
    });
    const settled = isSettled(session);
    items.push({
      label: settled ? "Move back to chats" : "Mark as done",
      icon: "check",
      title: settled ? "Move this chat back up with the others" : "Move this chat to Done at the bottom of the list",
      run: () => settleChat(session, !settled),
    });
    if (worktree) {
      const { branch } = worktree;
      items.push({
        label: "Copy branch name",
        icon: "copy",
        run: () => void navigator.clipboard?.writeText(branch),
      });
    }
    if (items.length > 0) items.push({ separator: true });
    items.push({
      label: "Delete agent",
      icon: "trash",
      tone: "danger",
      run: () => onDeleteSession(session),
    });
    return items;
  };
  /** What an agent's rail row says under its title. Only a lead answers for the branch's pull request. */
  const noteOf = (session: AgentSession) =>
    agentNote(
      session,
      projection?.requests,
      parents.has(session.sessionId) ? undefined : prEntries.get(session.worktreeId)?.status?.pullRequest,
    );
  // What each chat shows and where, from Settings. Search results keep their own rows, which show what matched.
  const rowLines = chatLines(sidebarCustom, sidebarView);
  const besides = besideTitle(rowLines);
  const prShown = rowLines.some((line) => line.includes("pr"));
  /** One detail of a chat. The branch is the folder's, so chats that share a folder say the same. */
  const renderDetail = (session: AgentSession, detail: ChatDetail): ReactNode => {
    const worktree = worktreeById.get(session.worktreeId);
    if (detail === "time")
      return <span className="session-time activity-time">{relativeTime(session.updatedAt, now)}</span>;
    if (detail === "agent")
      return (
        <span className="session-agents" aria-hidden="true">
          <AgentStack providers={chatAgents(session, subAgentsOf.get(session.sessionId))} size={13} />
        </span>
      );
    if (detail === "project") {
      const project = projectOf(session);
      return project ? (
        <span className="activity-project">
          <ProjectMark project={project} projection={projection} size={12} />
          <span>{project.name}</span>
        </span>
      ) : null;
    }
    if (detail === "changes") {
      // Known once ZLI has read the folder's changes.
      const files = projection?.reviews?.find((review) => review.worktreeId === session.worktreeId)?.files;
      return <ChangedLines {...changeTotals(files ?? [])} />;
    }
    if (!worktree) return null;
    if (detail === "branch") return <BranchName branch={worktree.branch} />;
    return (
      <WorktreePrBadge
        pullRequest={
          isCheckoutWorktree(worktree, projectById.get(worktree.projectId))
            ? (prEntries.get(worktree.worktreeId)?.status?.pullRequest ?? pullRequestOfChat(session))
            : pullRequestOfChat(session)
        }
      />
    );
  };
  const renderSession = (
    session: AgentSession,
    projectWorktrees: readonly WorktreeProjection[],
    groups: readonly RunGroup[] | undefined,
    runIndex?: number,
    /** Set on the first agent of a worktree that needs attention, so its fix shows once. */
    showWorktreeAlert = false,
    /** Sessions above this one in the sub-agent tree, so bad data can't nest a row inside itself. */
    ancestors = noAncestors,
    /** The row sits under its worktree's branch row, which already says where it works. */
    grouped = false,
    /** Listed outside its project, as in search results, so the row names the project. */
    withProject = false,
  ) => {
    const worktree = projectWorktrees.find((entry) => entry.worktreeId === session.worktreeId);
    const info = worktree ? worktreeInfo(worktree) : undefined;
    const title = sessionTitle(session, projection?.messages, projection?.providers);
    const account = accountLabel(accounts, sessionAccountId(session));
    const provider = providerDisplayName(session.provider, projection?.providers);
    const providerName = account ? `${provider} (${account})` : provider;
    const runStatus = runIndex === undefined ? undefined : (runStates.get(session.sessionId) ?? "running");
    const shownStatus = displayStatus(session);
    const status = runStatus ? runStateLabel[runStatus] : sessionStatusLabel[shownStatus];
    const showWorking = shownStatus === "working" && workingTree.has(session.sessionId);
    const attention =
      attentionLabel(session) ??
      (sidebarStyle === "tree" && runIndex === undefined && session.status === "waiting" ? "Needs input" : undefined);
    const delegatedStatus = attention ? (
      <span className="session-status is-waiting">{attention}</span>
    ) : showWorking ? (
      <span className="session-status is-working">Working</span>
    ) : null;
    const active = session.sessionId === activeSessionId;
    const background = backgroundSessionIds.has(session.sessionId);
    const agentName = sessionAgentName(session);
    const runName = runIndex === undefined ? title : `Run ${runIndex}`;
    const name = agentName ? `${agentName}, ${runName}` : runName;
    // The project's own folder needs no branch; a chat in a worktree of its own names it on its second line,
    // except in the folder view, which keeps to chats.
    const branchLine =
      sidebarStyle !== "tree" && runIndex === undefined && !grouped && worktree && worktree.kind !== "checkout" && info;
    // A live agent says what it is doing, or what it asked, on a line of its own.
    const live =
      runIndex === undefined && session.thread && (session.status === "working" || session.status === "waiting")
        ? session.thread
        : undefined;
    const isUnread = unread.has(session.sessionId);
    const failure =
      session.status === "failed" ? (session.thread?.errorMessage ?? session.pending?.errorMessage) : undefined;
    const parent = parents.get(session.sessionId);
    const parentName = parent
      ? (sessionAgentName(parent) ?? sessionTitle(parent, projection?.messages, projection?.providers))
      : undefined;
    const subAgents = (subAgentsOf.get(session.sessionId) ?? []).filter(
      (child) => child.sessionId !== session.sessionId && !ancestors.has(child.sessionId),
    );
    const below = subAgents.length > 0 ? new Set([...ancestors, session.sessionId]) : ancestors;
    // Agents brought into the chat talk inside it, so they show as a count on its card rather than rows of their own.
    const guests = subAgents.filter((child) => child.thread?.joins !== undefined);
    const helpers = subAgents.filter((child) => child.thread?.joins === undefined);
    // In Branches a sub-agent on another branch is that branch's row, so it nests only on its own branch.
    const nestedAgents =
      sidebarStyle === "branches" ? helpers.filter((child) => child.worktreeId === session.worktreeId) : helpers;
    // The folder view lists no sub-agents. Their chat's row speaks for them: it says when one works or needs the
    // person, opens the one that does, and lists them all in its menu.
    const folderView = sidebarStyle === "tree" && sidebarView === "projects" && !withProject;
    const hidden = folderView && runIndex === undefined ? agentsUnder(session) : [];
    const asking =
      session.status === "waiting"
        ? undefined
        : hidden.find((child) => child.status === "waiting" || child.thread?.usageLimit || needsLogin(child.thread));
    const lit = active || hidden.some((child) => child.sessionId === activeSessionId);
    const agentTitle = (child: AgentSession) =>
      sessionAgentName(child) ?? sessionTitle(child, projection?.messages, projection?.providers);
    const rowMenu = (): MenuItem[] => [
      ...hidden.map((child) => ({
        label: `Open ${agentTitle(child)}`,
        title: sessionStatusLabel[child.status],
        run: () => onSelectSession(child),
      })),
      ...(hidden.length > 0 ? [{ separator: true } as const] : []),
      ...sessionMenuItems(session, runIndex === undefined ? worktree : undefined),
    ];
    const note = sidebarStyle === "rail" && runIndex === undefined && !live && !failure ? noteOf(session) : undefined;
    // The card's second line says what matters now: what the chat is doing, what it asks, why it failed, or
    // the last thing it said.
    const lastWord =
      !live && !failure && runIndex === undefined && isUnread && session.thread ? session.thread : undefined;
    // In search results, a chat found by what was said in it shows those words.
    const found = withProject && runIndex === undefined ? messageMatchOf(session) : undefined;
    // One line, title and time, unless the chat has something to say now; Appearance can show every second line.
    // A chat in a worktree of its own keeps its branch line: where it works is part of what it is.
    // In the project view a chat is one line, title and time, and its mark on the left says what it is doing.
    const twoLine =
      runIndex === undefined &&
      !(sidebarView === "projects" && !withProject) &&
      (!compactChats || !!found || !!live || !!failure || !!lastWord || !!note || !!branchLine);
    // Under a project, a one-line chat takes the details the person picked. The heading already names the project.
    const picks = sidebarView === "projects" && sidebarStyle === "tree" && !withProject && runIndex === undefined;
    const inProject = (parts: readonly ChatPart[]) => parts.filter((part) => part !== "project");
    const pick = (part: ChatDetail) => <Fragment key={part}>{renderDetail(session, part)}</Fragment>;
    const second = picks
      ? rowLines
          .slice(1)
          .map(inProject)
          .filter((line) => line.length > 0)
      : [];
    const meta = second.length > 0 ? <ChatMeta lines={second} part={(part) => renderDetail(session, part)} /> : null;
    return (
      <li className={`session-entry${runIndex === undefined ? "" : " is-run"}`} key={session.sessionId}>
        <button
          className={`session-row${twoLine ? " is-two-line" : runIndex === undefined ? " is-one-line" : ""}${meta ? " has-meta" : ""}${lit ? " is-active" : ""}${isUnread ? " is-unread" : ""}`}
          type="button"
          aria-label={`${name}, ${providerName}, ${note?.text ?? status}${asking ? `, opens ${agentTitle(asking)}, which needs you` : ""}${background ? ", in the background" : ""}${isUnread ? ", unread" : ""}${holdsDraft(session) ? ", unsent draft" : ""}`}
          aria-current={active ? "true" : undefined}
          onClick={() => onSelectSession(asking && asking.sessionId !== activeSessionId ? asking : session)}
          // A chat dragged onto a message box goes along with the next message as context.
          draggable={session.mode === "chat" && session.thread ? true : undefined}
          onDragStart={
            session.mode === "chat" && session.thread
              ? (event) => {
                  const chain = new Set(
                    conversationThreads(session.thread as NonNullable<typeof session.thread>, session.threads).map(
                      (entry) => entry.threadId,
                    ),
                  );
                  const said = (projection?.messages ?? []).filter((message) => chain.has(message.threadId));
                  event.dataTransfer.setData(
                    CHAT_DRAG_TYPE,
                    JSON.stringify({ title, transcript: chatTranscript(title, said) }),
                  );
                  event.dataTransfer.setData("text/plain", title);
                  event.dataTransfer.effectAllowed = "copy";
                }
              : undefined
          }
          onContextMenu={(event) => openContextMenu(event, "Agent actions", rowMenu)}
          title={`${agentName ? `${agentName}\n` : ""}${worktree ? `${title}\n${worktree.branch} · ${worktree.path}` : title}${account ? `\nAccount: ${account}` : ""}${parentName ? `\nStarted by ${parentName}` : ""}${failure ? `\n${failure}` : ""}`}
        >
          <span className="session-face">
            <LiveMark
              session={{ status: asking ? "waiting" : shownStatus, thread: session.thread }}
              unread={isUnread}
              quietStart={session.mode === "chat"}
            />
          </span>
          <span className="session-copy">
            <span className="session-line">
              {runIndex === undefined ? (
                <>
                  {layout.chatPinned(session.sessionId) ? (
                    <Icon name="pin" size={11} className="session-pin" aria-label="Pinned" />
                  ) : null}
                  {picks ? besides.before.filter((part) => part !== "project").map(pick) : null}
                  {/* One line keeps the agent's own name, before the title, as the second line would. */}
                  {!twoLine && agentName ? <span className="session-name">{agentName}</span> : null}
                  <span className="session-title">{title}</span>
                  {guests.length > 0 ? (
                    <span
                      className="session-guests"
                      title={`With ${guests.map((guest) => sessionAgentName(guest) ?? "an agent").join(", ")}`}
                    >
                      +{guests.length}
                    </span>
                  ) : null}
                  {holdsDraft(session) ? <span className="session-draft-tag">Draft</span> : null}
                  {twoLine ? null : withPrimary(session)}
                </>
              ) : (
                <>
                  <span className="run-badge">Run {runIndex}</span>
                  <span className="session-title">{worktree?.branch ?? provider}</span>
                </>
              )}
              {withProject && runIndex === undefined ? (
                <span className="session-project">{projectOf(session)?.name}</span>
              ) : null}
            </span>
            {twoLine ? (
              // The second line says one thing: what the chat is doing or asks, why it failed, what it last
              // said, or else where it works.
              <span className="session-sub">
                {agentName ? <span className="session-name">{agentName}</span> : null}
                {withPrimary(session)}
                {found ? (
                  <span className="session-state is-said session-found">
                    {found.snippet.slice(0, found.start)}
                    <mark>{found.snippet.slice(found.start, found.start + found.length)}</mark>
                    {found.snippet.slice(found.start + found.length)}
                  </span>
                ) : live ? (
                  <span className={`session-state is-${session.status}`}>
                    {session.status === "waiting" ? (
                      <AskLine threadId={live.threadId} provider={session.provider} />
                    ) : (
                      <span className="shimmer-text">
                        <LiveStep threadId={live.threadId} turnId={live.activeTurnId} />
                      </span>
                    )}
                  </span>
                ) : failure ? (
                  <span className="session-state is-failed">{failure}</span>
                ) : lastWord ? (
                  <span className="session-state is-said">
                    <ReplyPreview threadId={lastWord.threadId} />
                  </span>
                ) : note ? (
                  <span className={`session-state session-note is-${note.tone}`}>{note.text}</span>
                ) : branchLine ? (
                  <span className="session-branch">
                    <Icon name="branch" size={11} />
                    <span className="worktree-name">{worktree.branch}</span>
                    <WorktreeTrack entry={prEntries.get(worktree.worktreeId)} branch={worktree.branch} />
                    <WorktreePrBadge pullRequest={prEntries.get(worktree.worktreeId)?.status?.pullRequest} />
                    {worktree.status === "ready" && !info.badge ? null : (
                      <span className={`worktree-status${info.statusClass}`}>{info.statusText}</span>
                    )}
                    {info.changed ? (
                      <span className="count" title={`${info.changed} changed files`}>
                        {info.changed}
                      </span>
                    ) : null}
                  </span>
                ) : (
                  <span className="session-via">
                    {background ? `${providerName} · in the background` : providerName}
                  </span>
                )}
              </span>
            ) : null}
            {meta}
          </span>
          {runIndex === undefined && !twoLine ? (
            <span className="session-side">
              {picks ? (
                <>
                  {delegatedStatus}
                  {besides.after
                    .filter((part) => part !== "project" && (!delegatedStatus || part !== "time"))
                    .map(pick)}
                </>
              ) : (
                <>{delegatedStatus ?? <span className="session-time">{relativeTime(session.updatedAt, now)}</span>}</>
              )}
            </span>
          ) : runIndex === undefined ? (
            // Time on the first line, the agent's mark on the second, like the lines they sit beside.
            <span className="session-side is-stacked">
              <>{delegatedStatus ?? <span className="session-time">{relativeTime(session.updatedAt, now)}</span>}</>
              <span className="session-agent" aria-hidden="true">
                <AgentStack providers={chatAgents(session, subAgentsOf.get(session.sessionId))} size={12} />
              </span>
            </span>
          ) : (
            <span className="session-side">
              <span
                className={`session-status is-${runStatus === "running" ? "working" : (runStatus ?? session.status)}`}
              >
                <span className="dot" aria-hidden="true" />
                <span className="session-status-label">{status}</span>
              </span>
            </span>
          )}
        </button>
        <span className="row-more">
          <MenuButton label="Agent actions" tooltip="More" size="xs" items={rowMenu} />
        </span>{" "}
        {showWorktreeAlert && worktree && info?.needsAttention ? (
          <div className="session-worktree-alert">
            {worktreeNote(worktree, info)}
            {renderWorktreeFixes(worktree, info)}
          </div>
        ) : null}
        {groups?.map((group) => (
          <div key={group.groupId}>{renderGroup(group, projectWorktrees)}</div>
        ))}
        {!folderView && nestedAgents.length > 0 ? (
          <ul className="session-list sub-agent-list" aria-label={`Sub-agents of ${agentName ?? title}`}>
            {nestedAgents.map((child) =>
              renderSession(child, projectWorktrees, groupsBySource.get(child.sessionId), undefined, false, below),
            )}
          </ul>
        ) : null}
      </li>
    );
  };

  /** A project's worktrees, its agents newest first, and the idle worktrees it still lists. */
  const projectParts = (project: ProjectProjection) => {
    const projectWorktrees = worktrees.filter((worktree) => worktree.projectId === project.projectId);
    const worktreeIds = new Set<string>(projectWorktrees.map((worktree) => worktree.worktreeId));
    const projectSessions = sessions
      .filter((session) => worktreeIds.has(session.worktreeId))
      .sort((left, right) => (right.createdAt ?? "").localeCompare(left.createdAt ?? ""));
    const idle = projectWorktrees.filter(
      (worktree) => !projectSessions.some((session) => session.worktreeId === worktree.worktreeId),
    );
    // Worktrees without an agent stay out of the list, except the one the person is in and any that is busy or
    // needs them, such as a setup that failed.
    const idleShown = idle.filter(
      (worktree) =>
        worktree.worktreeId === activeWorktreeId ||
        worktree.worktreeId === confirmRemoveId ||
        worktree.status !== "ready" ||
        worktreeInfo(worktree).needsAttention,
    );
    return { projectWorktrees, projectSessions, idleShown };
  };

  /** Best-of runs whose source chat is gone, so no agent row holds them. */
  const orphanGroupsOf = (projectSessions: readonly AgentSession[]) =>
    runGroups.filter(
      (group) =>
        !projectSessions.some((session) => session.sessionId === group.sourceSessionId) &&
        projectSessions.some((session) => group.sessionIds.includes(session.sessionId)),
    );

  /** A branch row's menu. With one agent and nothing nested, the row stands for that agent too. */
  const branchMenuItems = (worktree: WorktreeProjection, soleAgent: AgentSession | undefined): MenuItem[] => {
    const forWorktree = worktreeMenuItems(worktree, worktreeInfo(worktree));
    const forBranch: MenuItem[] = soleAgent
      ? sessionMenuItems(soleAgent, worktree)
      : [
          {
            label: "Copy branch name",
            icon: "copy",
            run: () => void navigator.clipboard?.writeText(worktree.branch),
          },
        ];
    return forWorktree.length > 0 ? [...forBranch, { separator: true }, ...forWorktree] : forBranch;
  };

  /** Whether the agent, or any run or sub-agent under it however deep, passes the test. */
  const agentOrNested = (
    agent: AgentSession,
    test: (session: AgentSession) => boolean,
    seen: ReadonlySet<string> = noAncestors,
  ): boolean => {
    if (test(agent)) return true;
    const below = new Set([...seen, agent.sessionId]);
    const runs = (groupsBySource.get(agent.sessionId) ?? []).flatMap((group) => group.sessionIds);
    return (
      sessions.some((session) => runs.includes(session.sessionId) && test(session)) ||
      (subAgentsOf.get(agent.sessionId) ?? []).some(
        (child) => !below.has(child.sessionId) && agentOrNested(child, test, below),
      )
    );
  };
  /** Its worktree failed or waits on the person. The fix shows under the agent, so that agent must stay in view. */
  const worktreeNeedsFix = (agent: AgentSession) => {
    const worktree = worktrees.find((entry) => entry.worktreeId === agent.worktreeId);
    return worktree !== undefined && worktreeInfo(worktree).needsAttention;
  };
  /** Running, needs the person, is selected, or has running work under it, however deep. */
  const agentIsActive = (agent: AgentSession) =>
    agent.sessionId === activeSessionId ||
    agentOrNested(agent, sessionIsLive) ||
    noteOf(agent) !== undefined ||
    worktreeNeedsFix(agent);

  const limitsProps = {
    providers: projection?.providers,
    accounts,
    now,
    currentKey: activeSession ? limitKey(activeSession.provider, sessionAccountId(activeSession)) : undefined,
    onOpenSettings: () => onOpenSettings("accounts"),
    onOpenUsage,
  };

  const overlays = (
    <>
      {contextMenu ? <Menu request={contextMenu} onClose={() => setContextMenu(undefined)} /> : null}
      {renderProjectConfirm()}
    </>
  );

  const projectOf = (session: AgentSession) => {
    const projectId = worktreeById.get(session.worktreeId)?.projectId;
    return projectId === undefined ? undefined : projectById.get(projectId);
  };

  // Typing in the search box lists every chat it matches, from all projects, newest first.
  // Hiding Search ends the search, so showing it again does not bring back an old one that hides chats.
  if (query && !toolbarLines(sidebarCustom).some((line) => line.includes("search"))) setQuery("");
  const canSearch = shownTools(sidebarCustom, projects.length > 0).some((line) => line.includes("search"));
  const needle = canSearch ? query.trim().toLowerCase() : "";
  const searching = needle.length > 0;
  const messageMatches = searching ? newestMatches(projection?.messages, needle) : undefined;
  function messageMatchOf(session: AgentSession): MessageMatch | undefined {
    if (!messageMatches || messageMatches.size === 0) return undefined;
    for (const thread of session.threads ?? (session.thread ? [session.thread] : [])) {
      const match = messageMatches.get(thread.threadId);
      if (match) return match;
    }
    return undefined;
  }
  const matches: (AgentSession | RemoteItem)[] = searching
    ? [
        ...remoteItems.filter((item) => remoteMatches(item, needle)),
        ...sessions
          .filter((session) => !runIds.has(session.sessionId))
          .filter((session) => {
            const worktree = worktreeById.get(session.worktreeId);
            return (
              [
                sessionTitle(session, projection?.messages, projection?.providers),
                sessionAgentName(session),
                providerDisplayName(session.provider, projection?.providers),
                projectOf(session)?.name,
                worktree?.branch,
              ].some((field) => field?.toLowerCase().includes(needle)) || messageMatchOf(session) !== undefined
            );
          }),
      ].sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""))
    : [];
  const renderSearch = () => (
    <section className="sidebar-results" aria-label="Chats found">
      <h2 className="sidebar-heading">
        {matches.length === 0 ? "No chats found" : matches.length === 1 ? "1 chat" : `${matches.length} chats`}
      </h2>
      {matches.length === 0 ? (
        <p className="sidebar-results-empty">
          Nothing matches “{query.trim()}” in what was said, or in a chat title, agent, project, or branch.
          {remotes.length > 0 ? " What was said on other machines is not searched here." : null}
        </p>
      ) : (
        <ul className="session-list">
          {matches.map((session) => {
            if (isRemoteItem(session)) return renderRemoteRow(session, FOUND_LINES);
            const projectId = projectOf(session)?.projectId;
            return renderSession(
              session,
              (projectId && worktreesByProject.get(projectId)) || noWorktrees,
              undefined,
              undefined,
              false,
              noAncestors,
              false,
              true,
            );
          })}
        </ul>
      )}
    </section>
  );

  // The activity list: every chat by when it last moved, each naming its project, pull request and branch.
  // The list can be narrowed to a project, a folder only another machine has, or the machine chats run on.
  const scopeProject = projects.find((project) => project.projectId === scope);
  const scopeMachine = remotes.find((entry) => `machine:${entry.machineId}` === scope);
  const onlyHere = scope === "machine:local" && remotes.length > 0;
  const remoteOnlyFolders = [...remoteFolders].filter(([key]) => !projectsByFolder.has(key));
  const scopeFolder = remoteOnlyFolders.find(([key]) => `folder:${key}` === scope)?.[1].name;
  const scopeLabel =
    scopeProject?.name ?? scopeFolder ?? scopeMachine?.label ?? (onlyHere ? "This computer" : undefined);
  const inScope = (chat: AgentSession | RemoteItem) => {
    const folder = scopeProject?.name ?? scopeFolder;
    if (isRemoteItem(chat)) {
      if (scopeMachine) return chat.remote.machine.machineId === scopeMachine.machineId;
      return !onlyHere && (folder === undefined || folderKey(chat.remote.chat.project) === folderKey(folder));
    }
    if (scopeMachine || scopeFolder) return false;
    return !scopeProject || projectOf(chat)?.projectId === scopeProject.projectId;
  };
  const scopeItems = (): MenuItem[] => {
    const choice = (value: string, picked: boolean, item: Omit<MenuAction, "run">): MenuAction => ({
      id: value,
      checked: sidebarView !== "projects" && picked,
      ...item,
      run: () => {
        pickScope(value);
        if (sidebarView === "projects") setView("activity");
      },
    });
    return [
      choice("all", scopeLabel === undefined, { label: "All activity", icon: "history" }),
      ...(remotes.length > 0
        ? [
            { heading: "Where it runs" },
            choice("machine:local", onlyHere, { label: "This computer", icon: "monitor" }),
            ...remotes.map((entry) =>
              choice(`machine:${entry.machineId}`, entry === scopeMachine, {
                label: entry.label,
                media: <MachineIcon entry={entry} size={13} />,
                note: machineNote(entry),
                title: machineStatus(entry).detail,
              }),
            ),
            { heading: "Folder" },
          ]
        : [{ separator: true } as const]),
      ...projects.map((project) =>
        choice(project.projectId, project === scopeProject, { label: project.name, icon: "folder" }),
      ),
      ...remoteOnlyFolders.map(([key, { name }]) =>
        choice(`folder:${key}`, name === scopeFolder, { label: name, icon: "folder" }),
      ),
    ];
  };
  const hasOpenPullRequest = (session: AgentSession) => {
    const worktreeId = session.worktreeId;
    return worktreeId ? prEntries.get(worktreeId)?.status?.pullRequest?.state === "OPEN" : false;
  };
  const setView = (view: "activity" | "projects") =>
    updateAppSettings((current) => (current.sidebarView === view ? current : { ...current, sidebarView: view }));
  const openPullRequests = sessions.filter(
    (session) => !parents.has(session.sessionId) && hasOpenPullRequest(session),
  ).length;
  // The list's head: its title in one place for every view, and on the right the two ways to list chats.
  const listHead = (
    <div className="sidebar-list-head">
      {sidebarView !== "projects" || remotes.length > 0 ? (
        <button
          type="button"
          className="sidebar-scope"
          aria-haspopup="menu"
          onClick={(event) => openContextMenu(event, "Show chats from", scopeItems)}
        >
          {sidebarView !== "projects" && scopeMachine ? <MachineIcon entry={scopeMachine} size={12} /> : null}
          <span className="sidebar-scope-label">
            {sidebarView === "projects" ? "Projects" : (scopeLabel ?? "All activity")}
          </span>
          {remotes.some(linkIsDown) ? (
            <span className="sidebar-scope-dot" title="A machine is disconnected">
              <span className="sr-only">, a machine is disconnected</span>
            </span>
          ) : null}
          <Icon name="chevronDown" size={12} />
        </button>
      ) : (
        <span className="sidebar-scope is-static">
          <span className="sidebar-scope-label">Projects</span>
        </span>
      )}
      {sidebarView === "projects" &&
      sessions.some((entry) => unread.has(entry.sessionId) && !parents.has(entry.sessionId)) ? (
        <Button
          variant="ghost"
          size="xs"
          className="sidebar-mark-read"
          tooltip="Clear the finished and failed marks"
          onClick={clearUnread}
        >
          Mark all read
        </Button>
      ) : null}
      <fieldset className="sidebar-view-switch" aria-label="List chats">
        <button
          type="button"
          className="sidebar-view-option"
          aria-label="Show all activity"
          aria-pressed={sidebarView !== "projects"}
          data-tooltip="By activity"
          onClick={() => setView("activity")}
        >
          <Icon name="history" size={15} />
        </button>
        <button
          type="button"
          className="sidebar-view-option"
          aria-label="Group by project"
          aria-pressed={sidebarView === "projects"}
          data-tooltip="By project"
          onClick={() => setView("projects")}
        >
          <Icon name="folder" size={15} />
        </button>
      </fieldset>
    </div>
  );

  // A buddy's own chat, or a job it runs, is shown as that buddy: its face, and for its chat just its name.
  const buddyThreads = new Map<string, { buddy: BuddyProjection; chat: boolean }>();
  const buddiesById = new Map((projection?.buddies ?? []).map((buddy) => [buddy.buddyId, buddy]));
  for (const task of projection?.tasks ?? []) {
    const buddy = buddiesById.get(task.buddyId);
    if (buddy && task.threadId) buddyThreads.set(task.threadId, { buddy, chat: false });
  }
  for (const buddy of projection?.buddies ?? [])
    if (buddy.chatThreadId) buddyThreads.set(buddy.chatThreadId, { buddy, chat: true });
  const buddyOf = (session: AgentSession) =>
    (session.threads ?? []).map((thread) => buddyThreads.get(thread.threadId)).find(Boolean);

  const renderActivityRow = (session: AgentSession) => {
    const worktree = worktrees.find((entry) => entry.worktreeId === session.worktreeId);
    const project = projectOf(session);
    const owner = buddyOf(session);
    const title = sessionTitle(session, projection?.messages, projection?.providers);
    const agentName = owner ? owner.buddy.name : sessionAgentName(session);
    const active = session.sessionId === activeSessionId;
    const isUnread = unread.has(session.sessionId);
    const subAgents = subAgentsOf.get(session.sessionId) ?? [];
    const status = sessionStatusLabel[session.status];
    const menu = () => sessionMenuItems(session, worktree);
    return (
      <li className="session-entry" key={session.sessionId}>
        <button
          type="button"
          className={`session-row is-activity${rowLines.length > 1 ? "" : " is-short"}${active ? " is-active" : ""}${isUnread ? " is-unread" : ""}`}
          aria-label={`${agentName ? `${agentName}, ` : ""}${title}, ${status}${isUnread ? ", unread" : ""}${holdsDraft(session) ? ", unsent draft" : ""}`}
          aria-current={active ? "true" : undefined}
          title={`${title}${project ? `\n${project.name}` : ""}${worktree ? ` · ${worktree.branch}` : ""}\n${status} · ${relativeTime(session.updatedAt, now)}`}
          onClick={() => onSelectSession(session)}
          onContextMenu={(event) => openContextMenu(event, "Agent actions", menu)}
        >
          <ChatRowLines
            lines={rowLines}
            mark={<AgentStack providers={chatAgents(session, subAgents)} size={14} />}
            part={(detail) => renderDetail(session, detail)}
            tag={withPrimary(session)}
            state={(withTime) =>
              attentionLabel(session) ? (
                <span className="activity-state is-waiting">{attentionLabel(session)}</span>
              ) : (
                <ActivityState
                  session={{ status: displayStatus(session), thread: session.thread }}
                  unread={isUnread}
                  time={withTime ? relativeTime(session.updatedAt, now) : ""}
                />
              )
            }
            title={
              <>
                {layout.chatPinned(session.sessionId) ? (
                  <Icon name="pin" size={11} className="session-pin" aria-label="Pinned" />
                ) : null}
                {owner ? (
                  // A buddy's chat or job names the buddy by its face and name, not a "Builder chat" label.
                  <span className="activity-agent is-buddy">
                    <BuddyAvatar
                      buddy={owner.buddy.color}
                      look={lookOf(owner.buddy)}
                      image={owner.buddy.image}
                      size={14}
                    />
                    {owner.buddy.name}
                  </span>
                ) : agentName ? (
                  <span className="activity-agent">{agentName}</span>
                ) : null}
                <span className="session-title">{title}</span>
                {holdsDraft(session) ? <span className="session-draft-tag">Draft</span> : null}
                {prShown ? <ChatPullRequestMark session={session} /> : null}
              </>
            }
          />
        </button>
        <span className="row-more">
          {/* A pinned chat stays on top, and a running one cannot be settled. */}
          {canSettle(shownStatus(session)) && !layout.chatPinned(session.sessionId) ? (
            <IconButton
              className="row-settle"
              label="Mark as done"
              icon="check"
              size="xs"
              onClick={(event) => {
                settleChat(session, true);
                setJustSettled({
                  sessionId: session.sessionId,
                  title,
                  byKeyboard: event.detail === 0,
                  undo: () => settleChat(session, false),
                });
              }}
            />
          ) : null}
          <MenuButton label="Agent actions" tooltip="More" size="xs" items={menu} />
        </span>
      </li>
    );
  };

  const activityChatGroups = () =>
    activityGroups<AgentSession | RemoteItem>(
      [...sessions.filter((session) => !parents.has(session.sessionId)), ...remoteItems].filter(inScope),
      new Date(now),
      (sessionId) => layout.chatPinned(sessionId),
      heldChat.current,
      (chat) => (isRemoteItem(chat) ? isRemoteSettled(chat) : isSettled(chat)),
      (chat) => (isRemoteItem(chat) ? chat.status : placeStatus(chat)),
    );
  /** Unsent new chats, as cards above the chats they will join. `withPlace` names the project in a mixed list. */
  const renderDrafts = (all: readonly AgentSession[], withPlace: boolean) => {
    // The open chat's text is in its own message box; it is listed only once the person switches away.
    const drafts = all.filter((session) => session.sessionId !== activeSessionId);
    return drafts.length === 0 ? null : (
      <ul className="session-list draft-list" aria-label="Unsent drafts">
        {drafts.map((session) => (
          <DraftCard
            key={session.sessionId}
            draftKey={session.sessionId}
            agent={providerDisplayName(session.provider, projection?.providers)}
            place={withPlace ? projectOf(session)?.name : undefined}
            onOpen={() => onSelectSession(session)}
            onDiscard={() => writeDraft(session.sessionId, "")}
          />
        ))}
      </ul>
    );
  };

  const openRemote = ({ remote }: RemoteItem) => onOpenMachine?.(remote.machine.machineId, remote.chat.threadId);
  const remoteMenuItems = (item: RemoteItem): MenuItem[] => {
    const pinned = layout.chatPinned(item.sessionId);
    const settled = isRemoteSettled(item);
    const { branch } = item.remote.chat;
    return [
      {
        label: pinned ? "Unpin chat" : "Pin chat",
        icon: "pin",
        title: pinned ? undefined : "Keep this chat at the top of its project",
        run: () => layout.toggleChatPinned(item.sessionId),
      },
      {
        label: settled ? "Move back to chats" : "Mark as done",
        icon: "check",
        title: settled ? "Move this chat back up with the others" : "Move this chat to Done at the bottom of the list",
        run: () => settleRemote(item, !settled),
      },
      ...(branch
        ? [
            {
              label: "Copy branch name",
              icon: "copy" as const,
              run: () => void navigator.clipboard?.writeText(branch),
            },
          ]
        : []),
    ];
  };
  /** The same details as a chat here, from what its machine says about it. */
  const renderRemoteDetail = (item: RemoteItem, detail: ChatDetail): ReactNode => {
    const { chat } = item.remote;
    if (detail === "time")
      return <span className="session-time activity-time">{relativeTime(chat.updatedAt, now)}</span>;
    if (detail === "agent")
      return (
        <span className="session-agents" aria-hidden="true">
          <AgentStack providers={[chat.provider]} size={13} />
        </span>
      );
    if (detail === "project") {
      const here = projectsByFolder.get(folderKey(chat.project));
      return chat.project ? (
        <span className="activity-project">
          {here ? <ProjectMark project={here} projection={projection} size={12} /> : <Icon name="folder" size={12} />}
          <span>{chat.project}</span>
        </span>
      ) : null;
    }
    if (detail === "branch") return chat.branch ? <BranchName branch={chat.branch} /> : null;
    if (detail === "pr") return <WorktreePrBadge pullRequest={remotePullRequest(item, prEntries, false)} />;
    return null;
  };
  /** What a row of another machine's chat says when pointed at or read aloud, and what a click on it does. */
  const remoteRowProps = (item: RemoteItem) => {
    const { chat, machine: on } = item.remote;
    const active = item === activeRemote;
    const status = sessionStatusLabel[item.status];
    const place = [chat.project, chat.branch].filter(Boolean).join(" · ");
    const where = `${on.label} (${machineKindLabel(on)})`;
    return {
      type: "button" as const,
      "aria-label": [chat.title, chat.project, `on ${where}`, status].filter(Boolean).join(", "),
      "aria-current": active ? ("page" as const) : undefined,
      title: [chat.title, place, `On ${where}`, `${status} · ${relativeTime(chat.updatedAt, now)}`]
        .filter(Boolean)
        .join("\n"),
      onClick: () => openRemote(item),
      onContextMenu: (event: MouseEvent<HTMLElement>) =>
        openContextMenu(event, "Agent actions", () => remoteMenuItems(item)),
    };
  };
  const askMachine = machine?.frames?.dispatch;
  const pinMark = (sessionId: string) =>
    layout.chatPinned(sessionId) ? <Icon name="pin" size={11} className="session-pin" aria-label="Pinned" /> : null;
  const renderRemoteRow = (item: RemoteItem, lines = rowLines) => {
    const { chat, machine: on } = item.remote;
    return (
      <li className="session-entry" key={item.sessionId}>
        <button
          {...remoteRowProps(item)}
          className={`session-row is-activity${lines.length > 1 ? "" : " is-short"}${item === activeRemote ? " is-active" : ""}`}
        >
          <ChatRowLines
            lines={lines}
            machine={on}
            mark={<AgentStack providers={[chat.provider]} size={14} />}
            part={(detail) => renderRemoteDetail(item, detail)}
            state={(withTime) => (
              <ActivityState
                session={{ status: item.status }}
                unread={false}
                time={withTime ? relativeTime(chat.updatedAt, now) : ""}
              />
            )}
            title={
              <>
                {pinMark(item.sessionId)}
                <span className="session-title">{chat.title}</span>
              </>
            }
          />
        </button>
        <span className="row-more">
          {canSettle(item.status) && !layout.chatPinned(item.sessionId) && !searching ? (
            <IconButton
              className="row-settle"
              label="Mark as done"
              icon="check"
              size="xs"
              onClick={(event) => {
                settleRemote(item, true);
                setJustSettled({
                  sessionId: item.sessionId,
                  title: chat.title,
                  byKeyboard: event.detail === 0,
                  undo: () => settleRemote(item, false),
                });
              }}
            />
          ) : null}
          <MenuButton label="Agent actions" tooltip="More" size="xs" items={() => remoteMenuItems(item)} />
        </span>
      </li>
    );
  };
  /** Another machine's chat under its project: one line like the chats beside it, with the machine's logo. */
  const renderRemoteProjectRow = (item: RemoteItem) => {
    const { chat, machine: on } = item.remote;
    const below = rowLines
      .slice(1)
      .map((line) => line.filter((part) => part !== "project"))
      .filter((line) => line.length > 0);
    const pick = (part: ChatDetail) => <Fragment key={part}>{renderRemoteDetail(item, part)}</Fragment>;
    const waiting = item.status === "waiting";
    return (
      <li className="session-entry" key={item.sessionId}>
        <button
          {...remoteRowProps(item)}
          className={`session-row is-one-line${below.length > 0 ? " has-meta" : ""}${item === activeRemote ? " is-active" : ""}`}
        >
          <span className="session-face">
            <LiveMark session={{ status: item.status }} quietStart />
          </span>
          <span className="session-copy">
            <span className="session-line">
              {pinMark(item.sessionId)}
              {besides.before.filter((part) => part !== "project").map(pick)}
              <span className="session-title">{chat.title}</span>
              {below.length > 0 ? null : <MachineTag machine={on} named={false} />}
            </span>
            {below.length > 0 ? (
              <ChatMeta
                lines={below}
                part={(part) => renderRemoteDetail(item, part)}
                tag={<MachineTag machine={on} />}
              />
            ) : null}
          </span>
          <span className="session-side">
            {waiting ? <span className="session-status is-waiting">Needs input</span> : null}
            {besides.after.filter((part) => part !== "project" && (!waiting || part !== "time")).map(pick)}
          </span>
        </button>
        <span className="row-more">
          <MenuButton label="Agent actions" tooltip="More" size="xs" items={() => remoteMenuItems(item)} />
        </span>
      </li>
    );
  };
  const renderChatRow = (chat: AgentSession | RemoteItem) =>
    isRemoteItem(chat) ? renderRemoteRow(chat) : renderActivityRow(chat);

  const noProjectsYet = (
    <div className="sidebar-empty">
      <p>No projects yet. Start a chat and pick its folder when you send, or add a project here.</p>
    </div>
  );
  const nothingInScope = () => {
    if (scopeMachine)
      return scopeMachine.link === "connected"
        ? `No chats on ${scopeMachine.label} yet.`
        : `Open ${scopeMachine.label} to see its chats.`;
    if (onlyHere) return "No chats on this computer yet. Start one from New chat.";
    return scopeLabel ? `No chats in ${scopeLabel} yet.` : "No chats yet. Start one from New chat.";
  };
  const renderActivity = () => {
    const drafts = unsentDrafts.filter((session) => session.sessionId !== activeSessionId && inScope(session));
    const groups = activityChatGroups();
    const machineRow = scopeMachine ? (
      <MachineScope
        machine={scopeMachine}
        onOpen={onOpenMachine ? () => onOpenMachine(scopeMachine.machineId) : undefined}
      />
    ) : null;
    if (groups.length === 0 && drafts.length === 0) {
      if (projects.length === 0 && !scopeMachine) return noProjectsYet;
      return (
        <>
          {machineRow}
          <p className="sidebar-results-empty">{nothingInScope()}</p>
        </>
      );
    }
    // Working chats sit under a row that folds, see renderWorking. Settled chats live at the foot, see renderSettled.
    return (
      <>
        {machineRow}
        {renderDrafts(drafts, !scopeProject)}
        {groups.map((group) =>
          group.key === "settled" ? null : group.key === "working" ? (
            renderWorking(group.chats)
          ) : (
            <section key={group.key} className="activity-group" aria-label={group.label}>
              {/* Each row shows its own time, so only chats waiting on the person and pinned ones get a heading. */}
              {group.key === "waiting" || group.key === "pinned" ? (
                <h3 className="activity-heading">{group.label}</h3>
              ) : null}
              <ul className="session-list">{group.chats.map(renderChatRow)}</ul>
            </section>
          ),
        )}
      </>
    );
  };

  const renderRemoteSettledRow = (item: RemoteItem) => {
    const { chat, machine: on } = item.remote;
    return (
      <li className="session-entry" key={item.sessionId}>
        <button
          {...remoteRowProps(item)}
          aria-label={`${chat.title}${chat.project ? `, ${chat.project}` : ""}, on ${on.label}, done`}
          className={`session-row is-settled${item === activeRemote ? " is-active" : ""}`}
        >
          <span className="session-title">{chat.title}</span>
          <WorktreePrBadge pullRequest={remotePullRequest(item, prEntries, true)} />
          <MachineTag machine={on} named={false} />
          {chat.project ? <span className="session-side settled-project">{chat.project}</span> : null}
        </button>
        <span className="row-more">
          <IconButton
            className="row-settle"
            label="Move back to chats"
            icon="undo"
            size="xs"
            onClick={() => settleRemote(item, false)}
          />
          <MenuButton label="Agent actions" tooltip="More" size="xs" items={() => remoteMenuItems(item)} />
        </span>
      </li>
    );
  };
  /** A settled chat in one line: its name, the pull request it shipped, and its project on the right. */
  const renderSettledRow = (session: AgentSession) => {
    const worktree = worktrees.find((entry) => entry.worktreeId === session.worktreeId);
    const project = projectOf(session);
    const title = sessionTitle(session, projection?.messages, projection?.providers);
    const active = session.sessionId === activeSessionId;
    const menu = () => sessionMenuItems(session, worktree);
    return (
      <li className="session-entry" key={session.sessionId}>
        <button
          type="button"
          className={`session-row is-settled${active ? " is-active" : ""}`}
          aria-label={`${title}${project ? `, ${project.name}` : ""}, done`}
          aria-current={active ? "true" : undefined}
          title={`${title}${project ? `\n${project.name}` : ""}${worktree ? ` · ${worktree.branch}` : ""}`}
          onClick={() => onSelectSession(session)}
          onContextMenu={(event) => openContextMenu(event, "Agent actions", menu)}
        >
          <span className="session-title">{title}</span>
          <WorktreePrBadge pullRequest={pullRequestOfChat(session)} />
          {project ? <span className="session-side settled-project">{project.name}</span> : null}
        </button>
        <span className="row-more">
          <IconButton
            className="row-settle"
            label="Move back to chats"
            icon="undo"
            size="xs"
            onClick={() => settleChat(session, false)}
          />
          <MenuButton label="Agent actions" tooltip="More" size="xs" items={menu} />
        </span>
      </li>
    );
  };

  /**
   * Running chats, under a row that folds, in the same style as Done, near the top of the list. A chat joins it when
   * it starts and leaves when it stops or asks the person something. Folding it keeps the open chat in view, so the
   * row being read does not vanish.
   */
  const renderWorking = (chats: readonly (AgentSession | RemoteItem)[]) => {
    const shown = workingOpen ? chats : chats.filter((chat) => chat.sessionId === openChat?.sessionId);
    return (
      <section key="working" className="activity-group is-working" aria-label="Working chats">
        <button
          className="sidebar-settled-toggle"
          type="button"
          aria-expanded={workingOpen}
          aria-controls="sidebar-working-list"
          onClick={() => setWorkingOpen((value) => !value)}
        >
          <span>Working</span>
          <span className="sidebar-settled-count">{chats.length}</span>
          <Icon name="chevronRight" size={12} className="sidebar-settled-chevron" />
        </button>
        {shown.length > 0 ? (
          <ul id="sidebar-working-list" className="session-list">
            {shown.map(renderChatRow)}
          </ul>
        ) : null}
      </section>
    );
  };

  /**
   * Finished chats, pinned to the bottom of the sidebar above usage. The row stays put however long the list
   * above grows; opening it lists the chats under the row in a box about five rows tall that scrolls.
   */
  const renderSettled = () => {
    const settled = activityChatGroups().find((group) => group.key === "settled");
    if (!settled) return null;
    const undo = justSettled && settled.chats.some((chat) => chat.sessionId === justSettled.sessionId);
    return (
      <section className="sidebar-settled" aria-label="Done chats" onKeyDown={moveBetweenChats}>
        {undo ? (
          <div className="settled-undo" role="status">
            <span className="settled-undo-text" title={justSettled.title}>
              Marked as done
            </span>
            <Button
              size="xs"
              variant="ghost"
              // The row the person pressed is gone, so the keyboard goes on from here.
              autoFocus={justSettled.byKeyboard}
              onClick={() => {
                justSettled.undo();
                setJustSettled(undefined);
              }}
            >
              Undo
            </Button>
          </div>
        ) : null}
        <button
          className="sidebar-settled-toggle"
          type="button"
          aria-expanded={settledOpen}
          aria-controls="sidebar-settled-list"
          onClick={() => setSettledOpen((value) => !value)}
        >
          <span>Done</span>
          <span className="sidebar-settled-count">{settled.chats.length}</span>
          <Icon name="chevronRight" size={12} className="sidebar-settled-chevron" />
        </button>
        {settledOpen ? (
          <ul id="sidebar-settled-list" className="session-list sidebar-settled-list">
            {settled.chats.map((chat) => (isRemoteItem(chat) ? renderRemoteSettledRow(chat) : renderSettledRow(chat)))}
          </ul>
        ) : null}
      </section>
    );
  };

  const pinnedThenNewest = (left: AgentSession | RemoteItem, right: AgentSession | RemoteItem) =>
    Number(layout.chatPinned(right.sessionId)) - Number(layout.chatPinned(left.sessionId)) ||
    (right.createdAt ?? "").localeCompare(left.createdAt ?? "");
  const isRunning = (item: RemoteItem) => item.status === "working" || item.status === "starting";
  /** Past the newest few, a chat folds away once nothing about it asks to be seen. */
  const foldOlder = (top: readonly (AgentSession | RemoteItem)[], projectId: string) => {
    const older = top.filter(
      (session, index) =>
        index >= RECENT_CHATS &&
        (session.status === "ready" || session.status === "ended" || session.status === "failed") &&
        session.sessionId !== openChat?.sessionId &&
        !layout.chatPinned(session.sessionId) &&
        !unread.has(session.sessionId) &&
        !workingTree.has(session.sessionId) &&
        !blockedTree.has(session.sessionId) &&
        (isRemoteItem(session) || !agentsUnder(session).some((child) => child.sessionId === activeSessionId)) &&
        !groupsBySource.has(session.sessionId),
    );
    const folded = new Set(older.length >= 2 && !olderOpen.has(projectId) ? older : []);
    return { older, shown: top.filter((session) => !folded.has(session)) };
  };
  const renderOlderToggle = (count: number, projectId: string) =>
    count < 2 ? null : (
      <div className="worktree-heading">
        <button
          className="older-toggle"
          type="button"
          aria-expanded={olderOpen.has(projectId)}
          onClick={() =>
            setOlderOpen((current) => {
              const next = new Set(current);
              if (!next.delete(projectId)) next.add(projectId);
              return next;
            })
          }
        >
          <Icon name="chevronRight" size={11} className="worktree-toggle-chevron" />
          {olderOpen.has(projectId) ? "Hide older chats" : `${count} older chats`}
        </button>
      </div>
    );
  /** A folder only other machines have, listed like a project here. */
  const renderRemoteFolder = (key: string, name: string, items: readonly RemoteItem[]) => {
    const id = `remote:${key}`;
    const open = layout.projectOpen(id);
    const state = items.some((item) => item.status === "waiting")
      ? "waiting"
      : items.some(isRunning)
        ? "working"
        : "idle";
    const { older, shown } = foldOlder([...items].sort(pinnedThenNewest), id);
    const machines = [...new Set(items.map((item) => item.remote.machine.label))].join(", ");
    return (
      <section
        className={`sidebar-project${open ? "" : " is-collapsed"}`}
        key={id}
        aria-label={name}
        style={{ "--lantern-hue": lanternHue(name) } as CSSProperties}
      >
        <div className="project-label" title={`${name}, on ${machines}`}>
          <button
            className="project-toggle"
            type="button"
            aria-expanded={open}
            aria-label={`${name}, on ${machines}, ${open ? "collapse" : "expand"}`}
            onClick={() => layout.toggleProject(id)}
          >
            <span className={`project-mark is-${state}`} style={{ width: 13, height: 13 }} aria-hidden="true">
              <Icon name="folder" size={13} />
              {state === "idle" ? null : <span className="project-mark-dot" />}
            </span>
            <span className="project-name">{name}</span>
            <Icon name="chevronRight" size={11} className="project-chevron" />
          </button>
        </div>
        {open ? (
          <>
            <ul className="session-list">
              {shown.map((item) => (isRemoteItem(item) ? renderRemoteProjectRow(item) : null))}
            </ul>
            {renderOlderToggle(older.length, id)}
          </>
        ) : null}
      </section>
    );
  };

  /** Up and Down move between the chats in the list, so the keyboard can walk it without Tab. */
  const moveBetweenChats = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const target = event.target as HTMLElement;
    if (!target.matches(".session-row")) return;
    // The list, the Working row and the Done row are one run of chats for the keyboard.
    const all = [...(asideRef.current ?? event.currentTarget).querySelectorAll<HTMLButtonElement>(chatRows)];
    const rows = all.includes(target as HTMLButtonElement)
      ? all
      : [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".session-row")];
    const index = rows.indexOf(target as HTMLButtonElement);
    const next = rows[event.key === "ArrowDown" ? index + 1 : index - 1];
    event.preventDefault();
    if (next) next.focus();
    else if (event.key === "ArrowUp") searchRef.current?.focus();
  };

  if (sidebarStyle === "rail") {
    // A worktree's fix shows once, under the first of its agents in the list.
    const alerted = new Set<string>();
    return (
      <aside className="sidebar sidebar-railed" aria-label="Projects and agents" ref={asideRef}>
        <SidebarPlanLimits {...limitsProps}>
          {({ line, panel }) => (
            <ProjectRail
              projects={orderedProjects}
              currentProjectId={currentProjectId}
              activeSessionId={activeSessionId}
              projectSessions={(project) => projectParts(project).projectSessions}
              topAgents={(project) =>
                projectParts(project).projectSessions.filter(
                  (session) => !runIds.has(session.sessionId) && !parents.has(session.sessionId),
                )
              }
              isActive={agentIsActive}
              needsPerson={(agent) =>
                noteOf(agent) !== undefined || worktreeNeedsFix(agent) || agentOrNested(agent, sessionNeedsPerson)
              }
              renderAgent={(agent, project) => {
                const first = !alerted.has(agent.worktreeId);
                alerted.add(agent.worktreeId);
                return renderSession(
                  agent,
                  projectParts(project).projectWorktrees,
                  groupsBySource.get(agent.sessionId),
                  undefined,
                  first,
                );
              }}
              renderProjectExtras={(project) => {
                const parts = projectParts(project);
                const orphans = orphanGroupsOf(parts.projectSessions);
                return (
                  <>
                    {orphans.length > 0 ? (
                      <ul className="session-list">
                        {orphans.map((group) => (
                          <li className="session-entry is-orphan-group" key={group.groupId}>
                            {renderGroup(group, parts.projectWorktrees)}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {parts.idleShown.length > 0 ? (
                      <ul className="worktree-list">{parts.idleShown.map(renderWorktree)}</ul>
                    ) : null}
                  </>
                );
              }}
              renderProjectRename={renderProjectRename}
              renamingProjectId={renamingProjectId}
              projectContextItems={projectContextItems}
              openContextMenu={openContextMenu}
              onNewAgent={onNewAgent}
              onCreateWorktree={onCreateWorktree ?? onNewAgent}
              onOpenProject={onOpenProject}
              railActions={
                <>
                  {onOpenSearch ? (
                    <IconButton label="Search" icon="search" shortcut={paletteShortcut} onClick={onOpenSearch} />
                  ) : null}
                  <IconButton label="Usage" tooltip="Usage and cost" icon="gauge" onClick={onOpenUsage} />
                  <IconButton
                    label="Settings"
                    icon="settings"
                    shortcut={settingsShortcut}
                    onClick={() => onOpenSettings()}
                  />
                  {onHideSidebar ? (
                    <IconButton
                      label="Hide sidebar"
                      icon="panelLeft"
                      shortcut={sidebarShortcut}
                      onClick={onHideSidebar}
                    />
                  ) : null}
                </>
              }
              panelFoot={
                <>
                  <span className="sr-only" role="status">
                    {projection ? "Runtime connected" : ""}
                  </span>
                  {updateCard ? <div className="rail-panel-updates">{updateCard}</div> : null}
                  {!projection || line || panel ? (
                    <div className="rail-panel-foot">
                      {panel}
                      {!projection ? (
                        <span className="sidebar-waiting">
                          <span className="connection-dot" aria-hidden="true" />
                          Waiting for runtime
                        </span>
                      ) : (
                        line
                      )}
                    </div>
                  ) : null}
                </>
              }
            />
          )}
        </SidebarPlanLimits>
        {overlays}
      </aside>
    );
  }

  return (
    <aside
      className={`sidebar${tintProjects ? " has-project-tint" : ""} chat-tint-${chatTint}${sidebarLookClass(sidebarLook, windowLayout)}`}
      style={sidebarLookStyle(sidebarLook, theme)}
      aria-label="Projects and agents"
      ref={asideRef}
    >
      {sidebarLook.background === "surface" ? <ChatBackdrop place="sidebar" /> : null}
      <div className="sidebar-top">
        <span className="brand">
          <ZliLogo className="brand-mark" />
          <span className="wordmark">ZLI</span>
        </span>
      </div>
      <SidebarToolbar
        custom={sidebarCustom}
        projection={projection}
        hasProjects={projects.length > 0}
        searchRef={searchRef}
        query={query}
        onQuery={setQuery}
        onSearchKeyDown={(event) => {
          if (event.key === "Escape") {
            setQuery("");
            event.currentTarget.blur();
            return;
          }
          if (event.key === "ArrowDown" || event.key === "Enter") {
            const first = asideRef.current?.querySelector<HTMLButtonElement>(chatRows);
            if (!first) return;
            event.preventDefault();
            if (event.key === "Enter") first.click();
            else first.focus();
          }
        }}
        newAgentShortcut={newAgentShortcut}
        // Branches narrowed to one project starts the chat there.
        onNewAgent={() => onNewAgent(sidebarStyle === "branches" ? branchesProject : undefined)}
        onOpenProject={onOpenProject}
        onOpenBuddies={onOpenBuddies}
        activeBuddyId={activeBuddyId}
        onOpenPullRequests={onOpenPullRequests}
        pullRequestsOpen={pullRequestsOpen}
        openPullRequests={openPullRequests}
      />
      {sidebarStyle === "branches" && !searching && projects.length > 0 ? (
        <BranchesView
          projection={projection}
          projects={orderedProjects}
          sessions={sessions}
          backgroundSessionIds={backgroundSessionIds}
          accounts={accounts}
          activeSessionId={activeSessionId}
          activeWorktreeId={activeWorktreeId}
          selectedProjectId={selectedProjectId}
          filterProject={branchesProject}
          chooseProject={chooseBranchesProject}
          renamingProjectId={renamingProjectId}
          renderProjectRename={renderProjectRename}
          runIds={runIds}
          runGroups={runGroups}
          parents={parents}
          groupsBySource={groupsBySource}
          prEntries={prEntries}
          worktreeState={worktreeInfo}
          renderSession={renderSession}
          renderGroup={renderGroup}
          renderWorktreeAlert={(worktree) => {
            const info = worktreeInfo(worktree);
            const note = worktreeNote(worktree, info);
            const fixes = renderWorktreeFixes(worktree, info);
            return note || fixes ? (
              <div className="ship-alert">
                {note}
                {fixes}
              </div>
            ) : null;
          }}
          branchMenuItems={branchMenuItems}
          projectMenuItems={projectContextItems}
          openContextMenu={openContextMenu}
          onSelectSession={onSelectSession}
          onSelectWorktree={onSelectWorktree}
          onNewAgent={onNewAgent}
          onCreateWorktree={onCreateWorktree ?? onNewAgent}
          onOpenProject={onOpenProject}
          now={now}
        />
      ) : (
        // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the chat buttons inside.
        <div className="sidebar-scroll" onKeyDown={moveBetweenChats}>
          {projects.length === 0 && remotes.length === 0 ? (
            noProjectsYet
          ) : searching ? (
            renderSearch()
          ) : sidebarView !== "projects" ? (
            <>
              {listHead}
              {renderActivity()}
            </>
          ) : (
            <>
              {/* Under the team, so the two lists read as two things. */}
              {listHead}
              {projects.length === 0 && remoteItems.length === 0 ? noProjectsYet : null}
              {listedProjects.map((project) => {
                const projectWorktrees = worktrees.filter((worktree) => worktree.projectId === project.projectId);
                const worktreeIds = new Set<string>(projectWorktrees.map((worktree) => worktree.worktreeId));
                const projectSessions = sessions
                  .filter((session) => worktreeIds.has(session.worktreeId))
                  .sort((left, right) => (right.createdAt ?? "").localeCompare(left.createdAt ?? ""));
                const folder = folderKey(project.name);
                const remoteHere =
                  projectsByFolder.get(folder) === project ? (remoteFolders.get(folder)?.items ?? []) : [];
                const open = layout.projectOpen(project.projectId);
                const pinned = layout.pinned(project.projectId);
                const _agentCount = projectSessions.filter((session) => !runIds.has(session.sessionId)).length;
                const busy =
                  projectSessions.some(
                    (session) => displayStatus(session) === "working" || session.status === "starting",
                  ) || remoteHere.some(isRunning);
                const waiting = [...projectSessions, ...remoteHere].some((session) => session.status === "waiting");
                const idle = projectWorktrees.filter(
                  (worktree) => !projectSessions.some((session) => session.worktreeId === worktree.worktreeId),
                );
                // The folder view lists chats, not branches: a worktree without a chat shows only while it is busy
                // or needs the person, such as a setup that failed. A branch just made is open already.
                const idleShown = idle.filter(
                  (worktree) =>
                    worktree.worktreeId === confirmRemoveId ||
                    worktree.status !== "ready" ||
                    worktreeInfo(worktree).needsAttention,
                );
                const empty = projectSessions.length + remoteHere.length === 0;
                // Sub-agents and best-of runs list under the chat they came from, in this project too.
                // Pinned chats stay in their project, above its other chats.
                const top = [
                  ...projectSessions.filter(
                    (session) => !runIds.has(session.sessionId) && !parents.has(session.sessionId),
                  ),
                  ...remoteHere,
                ].sort(pinnedThenNewest);
                const { older, shown } = foldOlder(top, project.projectId);
                const alerted = new Set<string>();
                const firstForWorktree = (session: AgentSession) => {
                  if (alerted.has(session.worktreeId)) return false;
                  alerted.add(session.worktreeId);
                  return true;
                };
                return (
                  <section
                    className={`sidebar-project${open ? "" : " is-collapsed"}`}
                    key={project.projectId}
                    aria-label={project.name}
                    data-project-id={project.projectId}
                    style={{ "--lantern-hue": lanternHue(project.name) } as CSSProperties}
                  >
                    {/* biome-ignore lint/a11y/noStaticElementInteractions: Shift+F10 or the Menu key on the focused toggle opens this menu too. */}
                    <div
                      className="project-label"
                      title={project.path}
                      onContextMenu={(event) =>
                        openContextMenu(event, `${project.name} actions`, () => projectContextItems(project))
                      }
                    >
                      {renamingProjectId === project.projectId ? (
                        renderProjectRename(project)
                      ) : (
                        <button
                          className="project-toggle"
                          type="button"
                          aria-expanded={open}
                          aria-label={`${project.name}${pinned ? ", pinned" : ""}, ${open ? "collapse" : "expand"}`}
                          onClick={() => layout.toggleProject(project.projectId)}
                        >
                          <ProjectMark
                            project={project}
                            projection={projection}
                            size={13}
                            state={waiting ? "waiting" : busy ? "working" : "idle"}
                          />
                          <span className="project-name">{project.name}</span>
                          {pinned ? <Icon name="pin" size={11} className="project-pin" aria-hidden="true" /> : null}
                          <Icon name="chevronRight" size={11} className="project-chevron" />
                        </button>
                      )}
                      <MenuButton
                        className="project-action"
                        label={`${project.name} actions`}
                        tooltip="More"
                        size="xs"
                        items={() => projectMenuItems(project)}
                      />
                    </div>
                    {!open ? null : (
                      <>
                        {renderDrafts(
                          unsentDrafts.filter((session) => worktreeIds.has(session.worktreeId)),
                          false,
                        )}
                        {empty ? null : (
                          <ul className="session-list">
                            {shown.map((session) => {
                              if (isRemoteItem(session)) return renderRemoteProjectRow(session);
                              // Every chat is one card. A chat in a worktree of its own names its branch on the card.
                              return renderSession(
                                session,
                                projectWorktrees,
                                groupsBySource.get(session.sessionId),
                                undefined,
                                firstForWorktree(session),
                                noAncestors,
                              );
                            })}
                            {runGroups
                              .filter(
                                (group) =>
                                  !projectSessions.some((session) => session.sessionId === group.sourceSessionId) &&
                                  projectSessions.some((session) => group.sessionIds.includes(session.sessionId)),
                              )
                              .map((group) => (
                                <li className="session-entry is-orphan-group" key={group.groupId}>
                                  {renderGroup(group, projectWorktrees)}
                                </li>
                              ))}
                          </ul>
                        )}
                        {renderOlderToggle(older.length, project.projectId)}
                        {idleShown.length > 0 ? (
                          <ul className="worktree-list">{idleShown.map(renderWorktree)}</ul>
                        ) : null}
                      </>
                    )}
                  </section>
                );
              })}
              {remoteOnlyFolders.map(([key, { name, items }]) => renderRemoteFolder(key, name, items))}
              {quietProjects.length > 0 ? (
                <section className="sidebar-more" aria-label="Projects without agents">
                  <button
                    className="sidebar-more-toggle"
                    type="button"
                    aria-expanded={moreOpen}
                    onClick={() => setMoreOpen((value) => !value)}
                  >
                    <Icon name="chevronRight" size={11} className="sidebar-more-chevron" />
                    {quietProjects.length} more projects
                  </button>
                  {moreOpen ? (
                    <ul className="sidebar-more-list">
                      {quietProjects.map((project) => (
                        <li key={project.projectId}>
                          <button
                            className="sidebar-more-project"
                            type="button"
                            title={project.path}
                            aria-label={`Start a chat in ${project.name}`}
                            onClick={() => onNewAgent(project)}
                            onContextMenu={(event) =>
                              openContextMenu(event, `${project.name} actions`, () => projectContextItems(project))
                            }
                          >
                            <ProjectMark project={project} projection={projection} size={14} />
                            <span className="project-name">{project.name}</span>
                            <Icon name="agentNew" size={13} className="sidebar-more-start" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </section>
              ) : null}
            </>
          )}
        </div>
      )}
      {sidebarStyle !== "branches" && sidebarView !== "projects" && !searching && projects.length + remotes.length > 0
        ? renderSettled()
        : null}
      <SidebarPlanLimits {...limitsProps}>
        {({ line, panel }) => (
          <div className="sidebar-bottom">
            {updateCard}
            {panel}
            <div className="sidebar-footer">
              {/* One row: each agent's usage ring, then Settings. The runtime's state is spoken, not shown, while it is up. */}
              <div className="sidebar-foot-row">
                <span className="sr-only" role="status">
                  {projection ? "Runtime connected" : ""}
                </span>
                {!projection ? (
                  <span className="sidebar-waiting">
                    <span className="connection-dot" aria-hidden="true" />
                    Waiting for runtime
                  </span>
                ) : (
                  (line ?? (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon="gauge"
                      className="sidebar-usage-open"
                      tooltip="Usage and cost"
                      onClick={onOpenUsage}
                    >
                      Usage
                    </Button>
                  ))
                )}
                <IconButton
                  className="sidebar-settings"
                  label="Settings"
                  icon="settings"
                  shortcut={settingsShortcut}
                  onClick={() => onOpenSettings()}
                />
              </div>
            </div>
          </div>
        )}
      </SidebarPlanLimits>
      {askMachine
        ? remotes
            .filter((entry) => entry.link === "connected")
            .map((entry) => (
              <RemotePullRequests
                key={entry.machineId}
                machineId={entry.machineId}
                dispatch={askMachine}
                chats={remoteItems.filter((item) => item.remote.machine.machineId === entry.machineId)}
              />
            ))
        : null}
      {overlays}
    </aside>
  );
});

/**
 * A project's lantern: a small ring in the project's own colour that says how the project is doing. Hollow
 * while nothing runs, lit and softly glowing while an agent in it works, amber when something in it needs
 * the person.
 */
/** The project's own hue, from its name, shared by its lantern and the tint behind its heading. */
function lanternHue(name: string): number {
  let hash = 0;
  for (const character of name) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0;
  return hash % 360;
}
