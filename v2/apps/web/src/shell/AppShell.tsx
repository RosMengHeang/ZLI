import { buddyPageOf, ChatSwitchRunner } from "@zli-v2/client-runtime";
import {
  type Account,
  buddyChatRule,
  buddyWorkRule,
  compactedChats,
  isBuddyHome,
  isWorktreeSetupBlocking,
  type ListedProviderKind,
  MCP_CATALOG,
  type MoveAgentChoice,
  type MoveArrival,
  type PluginAction,
  type PluginOrigin,
  type ProjectProjection,
  ProjectRegisterResult,
  type ProviderDiscovery,
  type PullRequestInfo,
  primaryBuddy,
  type RuntimeProjection,
  type SetupDecision,
  savedPermission,
  startingPermission,
  threadOccupiesWorktree,
  WorktreeId,
  type WorktreeProjection,
  type WorktreeSetupProjection,
  worktreeDevServers,
} from "@zli-v2/contracts";
import {
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  type SetStateAction,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { accountLabel, launchAccountId, sessionAccountId, useAccounts } from "../accounts/accounts.js";
import { offListOf, pickableDiscoveries } from "../agent/agentsOff.js";
import { AgentInstallContext, installTerminalCommand, type RunInstall } from "../agent/InstallAgent.js";
import { isSelectableProvider, listedDiscoveries, preferredProvider, providerDisplayName } from "../agent/providers.js";
import type { BrowserOpenRequest, BrowserReveal } from "../browser/BrowserPane.js";
import { useStarterTeam, useTeammatesToBuddies } from "../buddies/buddyStartup.js";
import { type ChatBranch, saveChatBranch, takeChatBranch } from "../chat/branches.js";
import type { GuestRequest, SideStart, StartRunsRequest } from "../chat/ChatView.js";
import { seedComposerDraft } from "../chat/Composer.js";
import { forkWorktree } from "../chat/checkpointClient.js";
import { addCodeReference } from "../chat/codeReferences.js";
import type { DraftChange, DraftMessage } from "../chat/DraftChat.js";
import { guestBranchName, guestDiscardCommand, guestPermission } from "../chat/guestWork.js";
import { useIdleCompactPlan } from "../chat/idleCompact.js";
import { textBase64 } from "../chat/pastedText.js";
import { requestSideQuestion } from "../chat/SideChat.js";
import { type ScratchPlace, ScratchPlaceContext } from "../chat/scratchPlace.js";
import { forgetSideChat, markSideChat, useSideChatIds } from "../chat/sideChats.js";
import { devServerCommands } from "../devservers/DevServers.js";
import { FileIndexProvider, type OpenFileRequest } from "../files/FileIndex.js";
import type { AskAgentTarget, FilesFocus } from "../files/FilesPane.js";
import { filesWorktreeFor } from "../files/filesWorktree.js";
import { QuickOpen } from "../files/QuickOpen.js";
import { type IssueRequest, onIssueRequest } from "../issues/issueRequest.js";
import { type IssueLink, issuePrompt, rememberIssueLink } from "../issues/issueStart.js";
import { ClaudeResetContext } from "../limits/FreeResets.js";
import { reloadPlanLimits } from "../limits/limits.js";
import { MachineFrameView, useMachineFrames } from "../machines/frames/machineFrames.js";
import { MachineFolderPrompt } from "../machines/MachineSwitcher.js";
import { type MoveRequest, onMoveRequest } from "../machines/move/moves.js";
import { JoinRequestNotice } from "../machines/nearby/NearbyComputers.js";
import { AgentTrustContext } from "../machines/newSandbox/newSandbox.js";
import { SandboxStarts } from "../machines/newSandbox/SandboxStarts.js";
import type { MobileReveal } from "../mobile/MobilePane.js";
import { buddyPageOnScreen } from "../notifications/buddyPages.js";
import { useAgentNotifications } from "../notifications/useAgentNotifications.js";
import {
  actionApprovalKey,
  actionTerminalCommand,
  isActionApproved,
  listPlugins,
  rememberActionApproval,
  usePluginContributions,
} from "../plugins/plugins.js";
import { phonePrompts } from "../prompts/phonePrompts.js";
import { type ManagerRequest, onPromptManagerRequest } from "../prompts/prompts.js";
import { copyFilesFrom, pullRequestBranch } from "../review/pullRequestClient.js";
import { usePullRequestEntries, usePullRequestPolling, usePullRequestTriggers } from "../review/pullRequestStore.js";
import { ReviewNotesPill } from "../review/ReviewNotesPill.js";
import type { ReviewFocus } from "../review/ReviewPane.js";
import type { SentNotice } from "../review/SendToAgentButton.js";
import { recordShippedPullRequest, shippedPullRequestOf } from "../review/shippedPullRequests.js";
import { getBridge, type ZliBridge } from "../runtime/bridge.js";
import { makeCommandId } from "../runtime/commandId.js";
import { isMachineFrame, onArrivalAnnounced, reportFrameFocus } from "../runtime/frameMode.js";
import { currentMachine, isRemoteMachine } from "../runtime/machine.js";
import { RuntimeProvider, useRuntime, useRuntimeStore, useShellProjection } from "../runtime/RuntimeProvider.js";
import { AgentTile } from "../sessions/AgentTile.js";
import { BoardDividers, boardColumns, boardTracks } from "../sessions/BoardDividers.js";
import {
  keepRunCleanup,
  planRuns,
  type RunGroup,
  type RunVerdict,
  runPosition,
  withoutRun,
} from "../sessions/bestOf.js";
import { branchTarget, chatBranchName, folderBusy, freshBranchName } from "../sessions/branchMove.js";
import type { KeepParts } from "../sessions/CompareRunsDialog.js";
import { chatSwitchContext, chatSwitches } from "../sessions/chatSwitches.js";
import { DeferredTile } from "../sessions/DeferredTile.js";
import { firstMessageStep, TERMINAL_FIRST_MESSAGE_DELAY_MS, terminalFirstMessage } from "../sessions/firstMessage.js";
import type { HandoffRequest } from "../sessions/HandoffDialog.js";
import { canHandOff, inlineFirstMessage, recentContextMessage } from "../sessions/handoff.js";
import {
  type ChatPlace,
  createWorktree,
  ensureCheckout,
  isCheckoutWorktree,
  samePath,
  startAccountSignIn,
  startClaudeReset,
  startSessionAgent,
  worktreeOnBranch,
} from "../sessions/launch.js";
import type { NewAgentPrefill, NewAgentRequest } from "../sessions/NewAgentDialog.js";
import { runsLaunching, usePhoneRuns } from "../sessions/phoneRuns.js";
import { recordRunResult, runPrompt } from "../sessions/runLineups.js";
import {
  type AgentSession,
  agentNameProblem,
  conversationThreads,
  deletableWorktree,
  deriveSessions,
  gridLayout,
  isUnsentDraft,
  MIN_ROW_HEIGHT,
  type PendingLaunch,
  type SessionMode,
  sessionAgentName,
  sessionParents,
  sessionRenameCommand,
  sessionStartedBy,
  sessionStopCommands,
  sessionTitle,
  tileCorners,
} from "../sessions/sessions.js";
import { groupFinished, useRunStates } from "../sessions/useRunStates.js";
import {
  closeProjectAgents,
  endBoard,
  focusProject,
  forgetSession,
  forgetStaleBoards,
  keepPendingLaunch,
  MIN_DRAWER_HEIGHT,
  MIN_GRID_HEIGHT,
  MIN_GRID_WIDTH,
  openProjectAgents,
  roomBesideGrid,
  sessionProjects,
  startBoard,
  useWorkbenchState,
  type WorkbenchState,
} from "../sessions/workbench.js";
import {
  readAppSettings,
  resolveLaunchDefaults,
  updateAppSettings,
  useAppSettings,
  workStyleOf,
} from "../settings/appSettings.js";
import { ExpiredSignInNotice } from "../settings/ExpiredSignInNotice.js";
import type { IntegrationsView } from "../settings/IntegrationsSection.js";
import { onSettingsRequest } from "../settings/openSettings.js";
import type { SettingsSection } from "../settings/SettingsDialog.js";
import { useAgentReach } from "../setup/agentReach.js";
import { AGENTS_NOT_TRUSTED, useAgentTrust } from "../setup/agentTrust.js";
import { nextSetupApproval, setupDeferKey, worktreeSetup } from "../setup/setup.js";
import { chatPullRequest } from "../sidebar/chatPullRequest.js";
import { chatAfterDelete } from "../sidebar/nextChat.js";
import { type ProjectAgentActions, Sidebar, sessionMatches, type WorktreeAction } from "../sidebar/Sidebar.js";
import { SidebarResizer, useSidebarWidth } from "../sidebar/SidebarResizer.js";
import { usePanelTerminals } from "../terminal/panelTerminals.js";
import { TerminalDrawer } from "../terminal/TerminalDrawer.js";
import { SYSTEM_THEME, themeChoices } from "../theme/customThemes.js";
import { useThemeEditor } from "../theme/themeEditorStore.js";
import { Button, IconButton } from "../ui/Button.js";
import { ErrorBoundary } from "../ui/ErrorBoundary.js";
import { Icon } from "../ui/Icon.js";
import { LoadingState } from "../ui/Pane.js";
import { TooltipLayer } from "../ui/Tooltip.js";
import { useAgentUpdateChecks } from "../updates/agentUpdatesStore.js";
import { RestartToUpdateDialog } from "../updates/RestartToUpdateDialog.js";
import { SidebarUpdateCard } from "../updates/SidebarUpdateCard.js";
import { UpdatePill } from "../updates/UpdatePill.js";
import { busyAgentCount } from "../updates/updateCopy.js";
import { useUpdates } from "../updates/useUpdates.js";
import { defaultAgent, shouldWelcome } from "../welcome/welcome.js";
import { discoverProviders } from "../welcome/welcomeClient.js";
import { MIN_PANEL_WIDTH, usePanelWidth } from "../workspace/PanelResizer.js";
import { stepAfterAddingProject } from "./addedProject.js";
import { CommandPalette, type PaletteCommand } from "./CommandPalette.js";
import { DesktopWarnings } from "./DesktopWarnings.js";
import { HelpDialog } from "./HelpDialog.js";
import { useShortcuts } from "./keybindings.js";
import { launcherItems as buildLauncherItems } from "./launcherItems.js";
import {
  AgentReachDialog,
  AgentTrustDialog,
  BuddiesPane,
  CloneDialog,
  CloseAgentDialog,
  CompareRunsDialog,
  DeleteAgentDialog,
  HandChatDialog,
  HandoffDialog,
  IssuesDialog,
  KeepRunDialog,
  LegacyImportDialog,
  MoveDialog,
  NewAgentDialog,
  PluginActionDialog,
  PromptsDialog,
  PullRequestsPage,
  RenameAgentDialog,
  SandboxSetupHost,
  SettingsDialog,
  SetupApprovalDialog,
  ThemeEditor,
  WelcomeDialog,
  WhatsNewDialog,
  WorktreeDialog,
} from "./lazyPanes.js";
import { type ChatFolder, NoProjectChat } from "./NoProjectChat.js";
import {
  DisconnectedState,
  GridEmptyState,
  ProjectEmptyNotice,
  RuntimeLoadingState,
  type StartChoice,
} from "./ShellStates.js";
import {
  notificationCommands,
  renameSubtitle,
  sessionHasMessages,
  useElementWidth,
  useNarrowWindow,
  useWorkspaceSpace,
} from "./shellLayout.js";
import { type SidePane, sidePaneLabel, Topbar } from "./Topbar.js";
import { useGlobalShortcuts } from "./useGlobalShortcuts.js";
import { WorkspaceSidePane } from "./WorkspaceSidePane.js";

import "./AppShell.css";
import "./shell.css";
import "../files/files.css";

/** What every part of the shell reads without props: how to run an agent's own commands, and the No project folder. */
function ShellContexts({
  installAgent,
  resetClaude,
  scratch,
  ensureTrusted,
  children,
}: {
  installAgent: ComponentProps<typeof AgentInstallContext.Provider>["value"];
  resetClaude: ComponentProps<typeof ClaudeResetContext.Provider>["value"];
  scratch: ScratchPlace | undefined;
  ensureTrusted: ComponentProps<typeof AgentTrustContext.Provider>["value"];
  children: ReactNode;
}) {
  return (
    <AgentInstallContext.Provider value={installAgent}>
      <ClaudeResetContext.Provider value={resetClaude}>
        <ScratchPlaceContext.Provider value={scratch}>
          <AgentTrustContext.Provider value={ensureTrusted}>{children}</AgentTrustContext.Provider>
        </ScratchPlaceContext.Provider>
      </ClaudeResetContext.Provider>
    </AgentInstallContext.Provider>
  );
}

export function AppShell({ bridge = getBridge() }: { bridge?: ZliBridge } = {}) {
  return (
    <RuntimeProvider bridge={bridge}>
      <WorkspaceApp />
    </RuntimeProvider>
  );
}

/** The narrowest the chat gets while the right panel is open beside it. */
const MIN_CHAT_WIDTH = Math.max(MIN_GRID_WIDTH, 440);
/** The Buddies page opened without naming a buddy: Primary's chat. */
const PRIMARY_VIEW = "primary";

function WorkspaceApp() {
  const { bridge, dispatch } = useRuntime();
  const projection = useShellProjection();
  /** What this page was opened to show, each until the projection has it. */
  const [arriving, setArriving] = useState<readonly Exclude<MoveArrival["show"], { settings: string }>[]>([]);
  const machineShown = useCallback((show?: MoveArrival["show"]) => {
    setSettingsSection(show && "settings" in show ? show.settings : undefined);
    if (show && !("settings" in show)) setArriving((waiting) => [...waiting, show]);
  }, []);
  const machineFrames = useMachineFrames(bridge?.machine, machineShown);
  const framed = machineFrames.framed;
  const framedMachineId = framed?.visible ? framed.machineId : undefined;
  const [workbench, updateWorkbench] = useWorkbenchState();
  const settings = useAppSettings();
  useIdleCompactPlan();
  const { state: accountsState, accounts } = useAccounts();
  const loadedAccounts = accountsState.status === "ready" ? accounts : undefined;
  // Agents switched off in Settings > Providers are never a new chat's default. Read when called, so a callback
  // made before the switch changed still sees it.
  const pickableProviders = (providers: readonly ProviderDiscovery[] | undefined) =>
    pickableDiscoveries(providers, offListOf(readAppSettings()), accounts);
  const [selectedWorktreeId, setSelectedWorktreeId] = useState<string>();
  /** A project the person just added from this window. It has no worktree yet, so no worktree can stand for it. */
  const [selectedProjectId, setSelectedProjectId] = useState<string>();
  const [sidePane, setSidePaneState] = useState<SidePane>();
  /**
   * A pane was opened since the last render. A click that moves to another chat and opens a pane at once,
   * like a tile's pull request button, means that pane for the chat it moves to.
   */
  const paneOpened = useRef(false);
  const setSidePane = useCallback((next: SetStateAction<SidePane | undefined>) => {
    paneOpened.current = true;
    setSidePaneState(next);
  }, []);
  const [reviewFocus, setReviewFocus] = useState<ReviewFocus>();
  /** What the main area shows instead of the chats: the buddies' home ("team") or one buddy's chat. */
  const [buddyView, setBuddyView] = useState<string>();
  /** The pull requests page, open on one worktree's pull request ("all" picks the newest). */
  const [pullView, setPullView] = useState<string>();
  // One width for the right panel: switching tabs keeps it where it was dragged to.
  const [panelWidth, setPanelWidth] = usePanelWidth("panel");
  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();
  const [gridRegionRef, gridWidth] = useElementWidth<HTMLElement>();
  const [workspaceBodyRef, workspaceSpace] = useWorkspaceSpace();
  // The remembered sizes stay as chosen; a smaller window only shrinks what is shown, so they return when it grows.
  // The right panel gives way before the chat beside it gets too narrow to read.
  const panelMax = workspaceSpace
    ? roomBesideGrid(workspaceSpace.width - workspaceSpace.gutter, MIN_PANEL_WIDTH, MIN_CHAT_WIDTH)
    : Number.POSITIVE_INFINITY;
  const drawerMax = workspaceSpace
    ? roomBesideGrid(workspaceSpace.height - workspaceSpace.gutter, MIN_DRAWER_HEIGHT, MIN_GRID_HEIGHT)
    : Number.POSITIVE_INFINITY;
  const shownPanelWidth = Math.min(panelWidth, panelMax);
  const shownDrawerHeight = Math.min(workbench.drawerHeight, drawerMax);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [worktreeDialogProject, setWorktreeDialogProject] = useState<ProjectProjection>();
  const [cloneOpen, setCloneOpen] = useState(false);
  // Text typed on the first screen before cloning, for the chat that opens in the clone.
  const cloneTyped = useRef<string>(undefined);
  const [newAgentProject, setNewAgentProject] = useState<ProjectProjection | "default">();
  const [issuesProject, setIssuesProject] = useState<ProjectProjection | "default">();
  // A chat that asked for an issue to attach, set while the picker is open for it.
  const [issueAttach, setIssueAttach] = useState<IssueRequest>();
  /** The issue the open New agent dialog was started from. */
  const [issueStart, setIssueStart] = useState<{ link: Omit<IssueLink, "linkedAt">; prefill: NewAgentPrefill }>();
  const [notice, setNotice] = useState<{
    message: string;
    tone: "danger" | "info";
    action?: { label: string; run(): void };
  }>();
  const showError = useCallback((message: string) => setNotice({ message, tone: "danger" }), []);
  /** Bumped to open the host's folder dialog, which stands in for the folder picker while a host is shown. */
  const [remoteFolderRequest, setRemoteFolderRequest] = useState(0);
  const showSent = useCallback((sent: SentNotice) => setNotice({ ...sent, tone: "info" }), []);
  const [legacyImportBatchId, setLegacyImportBatchId] = useState<string>();
  const [helpOpen, setHelpOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>();
  const [focusConnector, setFocusConnector] = useState<string>();
  const [integrationsView, setIntegrationsView] = useState<IntegrationsView>();
  const [settingsKey, setSettingsKey] = useState(0);
  const [closeRequest, setCloseRequest] = useState<AgentSession>();
  const [deleteRequest, setDeleteRequest] = useState<AgentSession>();
  const [renameRequestId, setRenameRequestId] = useState<string>();
  const [handRequestId, setHandRequestId] = useState<string>();
  const [actionRequest, setActionRequest] = useState<{
    action: PluginAction;
    pluginName: string;
    origin: PluginOrigin;
    key: string | undefined;
  }>();
  const [handoffRequest, setHandoffRequest] = useState<AgentSession>();
  const [moveRequest, setMoveRequest] = useState<MoveRequest>();
  const [compareGroupId, setCompareGroupId] = useState<string>();
  const [keepRequest, setKeepRequest] = useState<{ group: RunGroup; session: AgentSession; parts?: KeepParts }>();
  const [version, setVersion] = useState<string>();
  /** The page an agent opened last in each worktree, until the Browser panel has shown it. */
  const [browserReveals, setBrowserReveals] = useState<Readonly<Record<string, BrowserReveal>>>({});
  const [browserOpen, setBrowserOpen] = useState<BrowserOpenRequest>();
  const [mobileReveal, setMobileReveal] = useState<MobileReveal>();
  /** Set by the palette, so the Mobile pane pops its selected device out once it has the device list. */
  const [mobilePopOutRequest, setMobilePopOutRequest] = useState<number>();
  const [filesFocus, setFilesFocus] = useState<FilesFocus>();
  const [quickOpen, setQuickOpen] = useState(false);
  /** Setup approvals the person closed without answering; they stay reachable from the sidebar. */
  const [deferredSetups, setDeferredSetups] = useState<string[]>([]);
  const setupBusyRef = useRef<Set<string>>(new Set());
  const [promptManager, setPromptManager] = useState<ManagerRequest>();
  const [restartConfirm, setRestartConfirm] = useState(false);
  const setupApprovalRef = useRef<WorktreeSetupProjection>(undefined);
  const whatsNewRef = useRef(false);
  const launching = useRef(new Set<string>());
  // Each isolated draft's worktree, from when it is asked for until it is ready, keyed by the draft's session.
  const isolatedWorktrees = useRef(new Map<string, string>());
  // Draft chats whose first message went out. Their folder is fixed from then on, even before the message
  // shows in the conversation, since the agent is already running there.
  const sentDrafts = useRef(new Set<string>());
  const projectionRef = useRef(projection);
  projectionRef.current = projection;
  // Agent switches picked during a reply. They run here, above the chats, so one happens even when its chat is
  // not on screen.
  const runtimeStore = useRuntimeStore();
  useEffect(
    () =>
      new ChatSwitchRunner(chatSwitches, {
        projection: runtimeStore.getSnapshot,
        subscribe: runtimeStore.subscribe,
        newId: makeCommandId,
        readFile: async (threadId, file) => getBridge()?.chatSwitches?.readFile(threadId, file.path),
        context: (threadId) => chatSwitchContext(runtimeStore, dispatch, threadId),
        send: async (command) => {
          const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
          if (!response) return "ZLI's background service didn't answer. Restart ZLI, then try again.";
          return response.accepted ? undefined : response.error.message;
        },
        onSwitched: ({ provider, model }, from) => {
          updateWorkbench((state) => {
            const { [from.sessionId ?? from.threadId]: _shown, ...chats } = state.chats;
            return { ...state, chats };
          });
          updateAppSettings((settings) => {
            const { model: _previous, ...defaults } = settings.defaults;
            return { ...settings, defaults: { ...defaults, provider, ...(model ? { model } : {}) } };
          });
        },
        onFailed: (_change, from) =>
          updateWorkbench((state) => ({
            ...state,
            chats: { ...state.chats, [from.sessionId ?? from.threadId]: from.threadId },
          })),
      }).start(),
    [runtimeStore, dispatch, updateWorkbench],
  );
  // A switch goes on while the window is hidden in the tray, so the chats have to be followed there too.
  useEffect(() => {
    let release: (() => void) | undefined;
    const follow = () => {
      const waiting = chatSwitches.all().some((change) => !change.failed);
      if (waiting) release ??= runtimeStore.followHidden();
      else {
        release?.();
        release = undefined;
      }
    };
    const stop = chatSwitches.subscribe(follow);
    follow();
    return () => {
      stop();
      release?.();
    };
  }, [runtimeStore]);
  // Paired phones see the same waiting switches and change them here, so one happens with the phone put away.
  useEffect(() => {
    const phones = getBridge()?.chatSwitches;
    if (!phones) return;
    // Phones show this computer's chats, whichever machine the window shows.
    if (isRemoteMachine())
      return phones.onRequest(() => ({
        error: "ZLI on the computer is showing another machine. Switch it back to this computer, then try again.",
      }));
    const publish = () => void phones.publish(chatSwitches.summary()).catch(() => undefined);
    const stops = [
      phones.onRequest(async (action) => {
        if (action.action === "prompts") return { prompts: await phonePrompts(dispatch, action.projectId) };
        if (action.action !== "context") return chatSwitches.act(action);
        const thread = runtimeStore.getSnapshot()?.threads.find((entry) => entry.threadId === action.threadId);
        const context = thread?.continues && (await chatSwitchContext(runtimeStore, dispatch, thread.continues));
        return context ? { context } : {};
      }),
      chatSwitches.subscribe(publish),
    ];
    publish();
    return () => {
      for (const stop of stops) stop();
    };
  }, [runtimeStore, dispatch]);
  // A worktree that failed to be made, with no chat in it, has nothing to show: ZLI forgets it instead of
  // keeping a Failed row in the sidebar. Forgetting touches nothing on disk. A chat whose worktree failed
  // keeps it, so its tile can say why and try again. The short wait lets whoever asked for the worktree read
  // the failure first, and one that failed while the window was open is told once.
  const seenWorking = useRef(new Set<string>());
  const forgetting = useRef(new Set<string>());
  useEffect(() => {
    if (!projection) return;
    const claimed = new Set([
      ...projection.threads.map((thread) => thread.worktreeId),
      ...projection.terminals.map((terminal) => terminal.worktreeId),
      ...workbench.pending.map((launch) => launch.worktreeId),
      ...isolatedWorktrees.current.values(),
    ]);
    for (const worktree of projection.worktrees) {
      if (worktree.status !== "failed") {
        seenWorking.current.add(worktree.worktreeId);
        continue;
      }
      if (worktree.kind === "checkout" || claimed.has(worktree.worktreeId)) continue;
      if (forgetting.current.has(worktree.worktreeId)) continue;
      // Scheduled once; a chat that takes the worktree meanwhile keeps it.
      forgetting.current.add(worktree.worktreeId);
      const { worktreeId, branch, errorMessage } = worktree;
      setTimeout(() => {
        const now = projectionRef.current;
        const still = now?.worktrees.find((entry) => entry.worktreeId === worktreeId)?.status === "failed";
        const taken =
          now?.threads.some((thread) => thread.worktreeId === worktreeId) ||
          now?.terminals.some((terminal) => terminal.worktreeId === worktreeId);
        if (!still || taken) {
          forgetting.current.delete(worktreeId);
          return;
        }
        void dispatch({
          protocolVersion: 1,
          commandId: makeCommandId(),
          command: { type: "worktree.archive", worktreeId },
        })
          .then((response) => {
            if (response?.accepted === false) return;
            if (seenWorking.current.has(worktreeId))
              showError(`Could not make a worktree for ${branch}. ${errorMessage ?? ""}`.trim());
          })
          .catch(() => forgetting.current.delete(worktreeId));
      }, 3_000);
    }
  }, [projection, workbench.pending, dispatch, showError]);
  const [welcomeOpen, setWelcomeOpen] = useState(false);
  const welcomeChecked = useRef(false);
  // Decided once, from the first snapshot: a fresh install gets the welcome setup. A sandbox or server is always
  // fresh, but the person was welcomed on their own computer, and the setup window needs the room.
  useEffect(() => {
    if (welcomeChecked.current || !projection) return;
    welcomeChecked.current = true;
    if (!isRemoteMachine() && shouldWelcome(readAppSettings().onboardedAt, projection)) setWelcomeOpen(true);
  }, [projection]);
  const { asking: trustAsking, ensureTrusted, answer: answerTrust } = useAgentTrust(projectionRef);
  const agentTrustRef = useRef<string>(undefined);
  const { request: reachAsking, answer: answerReach } = useAgentReach(bridge);
  const reachRef = useRef(false);

  // Side questions belong to the chat that asked them, so they are neither tiles nor sidebar rows.
  const sideChatIds = useSideChatIds();
  // A buddy's chat with the person lives on the buddy's page, not in the project lists.
  const isBuddyChat = useMemo(
    () => buddyChatRule({ buddies: projection?.buddies, tasks: projection?.tasks }),
    [projection?.buddies, projection?.tasks],
  );
  const compacted = useMemo(() => compactedChats(projection?.messages), [projection?.messages]);
  const sessions = useMemo(
    () =>
      projection
        ? deriveSessions(projection, workbench.pending, workbench.chats, compacted).filter(
            (session) =>
              !sideChatIds.has(session.sessionId) &&
              // A side chat the person opened on their phone.
              !session.thread?.forkOf &&
              !(session.thread && isBuddyChat(session.thread)),
          )
        : [],
    [projection, workbench.pending, workbench.chats, sideChatIds, isBuddyChat, compacted],
  );
  /** Asks one tile to open its New chat menu, so the person picks blank or recent context each time. */
  const readyWorktreeIds = useMemo(() => {
    const withoutGit = new Set(
      (projection?.projects ?? []).filter((project) => project.git === false).map((project) => project.projectId),
    );
    return (projection?.worktrees ?? [])
      .filter((worktree) => worktree.status === "ready" && !withoutGit.has(worktree.projectId))
      .map((worktree) => worktree.worktreeId)
      .sort();
  }, [projection?.worktrees, projection?.projects]);
  // Keeps the sidebar's pull request and CI badges current; checks still running are revisited sooner.
  usePullRequestPolling(dispatch, readyWorktreeIds);
  // An agent that opens a pull request or pushes shows it at once, not on the next poll.
  usePullRequestTriggers(dispatch);
  // A chat on a branch of its own whose pull request merged or closed is done. Its pull request is kept with the
  // chat, so it stays Settled after the folder moves to another branch. The project's shared checkout stays
  // untouched, since its branch moves on.
  const pullRequests = usePullRequestEntries();
  useEffect(() => {
    if (!projection) return;
    const worktrees = new Map<string, WorktreeProjection>(
      projection.worktrees.map((worktree) => [worktree.worktreeId, worktree]),
    );
    const projects = new Map<string, ProjectProjection>(
      projection.projects.map((project) => [project.projectId, project]),
    );
    for (const session of sessions) {
      if (session.mode !== "chat") continue;
      const worktree = worktrees.get(session.worktreeId);
      const project = worktree ? projects.get(worktree.projectId) : undefined;
      if (!worktree || isCheckoutWorktree(worktree, project)) continue;
      const pullRequest = pullRequests.get(session.worktreeId)?.status?.pullRequest;
      if (pullRequest?.state !== "MERGED" && pullRequest?.state !== "CLOSED") continue;
      // Only the chat's own: not one that closed before it started, nor another chat's in the same folder.
      const own = chatPullRequest(session, pullRequest, shippedPullRequestOf(session.sessionId));
      if (own?.number === pullRequest.number) recordShippedPullRequest(session.sessionId, pullRequest);
    }
  }, [projection, sessions, pullRequests]);
  // The board holds what the sidebar lists as chats. Buddies' jobs, agents brought into a
  // chat, and sub-agent chats stay off it unless the person opens one. Sub-agents in a terminal stay.
  const listed = useMemo(() => {
    const parents = sessionParents(sessions);
    const isBuddyWork = buddyWorkRule({ buddies: projection?.buddies, tasks: projection?.tasks });
    return sessions.filter(
      (session) =>
        session.sessionId === workbench.activeSessionId ||
        !(
          sessionMatches(session, isBuddyWork) ||
          session.thread?.joins ||
          (session.mode === "chat" && parents.has(session.sessionId))
        ),
    );
  }, [sessions, workbench.activeSessionId, projection?.buddies, projection?.tasks]);
  const tiles = useMemo(() => {
    const closed = new Set(workbench.closed);
    return listed.filter((session) => !closed.has(session.sessionId));
  }, [listed, workbench.closed]);
  const projectOf = useMemo(
    () => sessionProjects(sessions, projection?.worktrees ?? []),
    [sessions, projection?.worktrees],
  );
  /** The agents a project's board can hold, for the actions that open and close tiles in bulk. */
  const boardProjectOf = useMemo(
    () => sessionProjects(listed, projection?.worktrees ?? []),
    [listed, projection?.worktrees],
  );
  const backgroundSessionIds = useMemo(
    () =>
      new Set(
        sessions
          .filter((session) => workbench.closed.includes(session.sessionId) && sessionStopCommands(session).length > 0)
          .map((session) => session.sessionId),
      ),
    [sessions, workbench.closed],
  );
  const runStates = useRunStates(workbench.groups, sessions);
  const activeSession = tiles.find((session) => session.sessionId === workbench.activeSessionId);
  const maximized = tiles.find((session) => session.sessionId === workbench.maximizedSessionId);
  // One chat fills the board unless the person asked for several side by side; the sidebar switches between them.
  // Terminal work keeps its board of agents.
  // Only the "several chats at once" setting puts more than one on screen; the work style never does.
  // Until the board has been started, the chat already on screen stays alone.
  const machineId = currentMachine(bridge)?.machineId ?? "local";
  const boardStarted = workbench.boardMachines?.includes(machineId) === true;
  const severalOnScreen = settings.severalChats && boardStarted;
  const shownAlone = severalOnScreen ? undefined : (activeSession ?? tiles.at(-1));
  const visibleTiles = maximized ? [maximized] : shownAlone ? [shownAlone] : tiles;
  const shownId = visibleTiles[0]?.sessionId;
  useEffect(() => {
    if (!projection || settings.severalChats === boardStarted) return;
    const sessionIds = sessions.map((session) => session.sessionId);
    updateWorkbench((state) =>
      settings.severalChats ? startBoard(state, machineId, sessionIds, shownId) : endBoard(state),
    );
  }, [projection, machineId, settings.severalChats, boardStarted, sessions, shownId, updateWorkbench]);
  const findWorktree = useCallback(
    (worktreeId: string | undefined) => projection?.worktrees.find((worktree) => worktree.worktreeId === worktreeId),
    [projection?.worktrees],
  );
  const contextWorktree =
    findWorktree(activeSession?.worktreeId) ??
    findWorktree(selectedWorktreeId) ??
    // Only a project the person works in: a buddy's home is the buddy's own folder (its project is not even listed).
    projection?.worktrees.find((worktree) => {
      const project = projection.projects.find((entry) => entry.projectId === worktree.projectId);
      return worktree.status === "ready" && project !== undefined && !isBuddyHome(project);
    });
  const contextProject = projection?.projects.find((project) => project.projectId === contextWorktree?.projectId);
  const selectedProject = projection?.projects.find((project) => project.projectId === selectedProjectId);
  const contextProjectId = contextProject?.projectId;
  const lastContextProjectId = useRef(contextProjectId);
  // Starting or showing work in another project moves the person on from the project they added.
  useEffect(() => {
    if (lastContextProjectId.current === contextProjectId) return;
    lastContextProjectId.current = contextProjectId;
    if (contextProjectId) setSelectedProjectId((current) => (current === contextProjectId ? current : undefined));
  }, [contextProjectId]);
  /** The added project while it still has no agents, so the board and sidebar point at New agent there. */
  const emptySelectedProject = useMemo(() => {
    if (!selectedProject || !projection) return undefined;
    const worktreeIds = new Set<string>(
      projection.worktrees
        .filter((worktree) => worktree.projectId === selectedProject.projectId)
        .map((worktree) => worktree.worktreeId),
    );
    return sessions.some((session) => worktreeIds.has(session.worktreeId)) ? undefined : selectedProject;
  }, [selectedProject, projection, sessions]);
  const hasProjects = (projection?.projects.length ?? 0) > 0;
  /** A folder picked in the Files panel while the focused agent's worktree is not ready. */
  const [filesFolderId, setFilesFolderId] = useState<string>();
  const files = useMemo(
    () => filesWorktreeFor(projection, contextWorktree, filesFolderId),
    [projection, contextWorktree, filesFolderId],
  );
  const pluginActions = usePluginContributions(paletteOpen).actions;

  const activeSessionIdRef = useRef(workbench.activeSessionId);
  activeSessionIdRef.current = workbench.activeSessionId;
  const focusSession = useCallback(
    (session: AgentSession) => {
      setBuddyView(undefined);
      setPullView(undefined);
      // Coming back to a chat of this computer leaves any framed machine behind.
      machineFrames.back();
      // Focus coming back to the tile that already had it, as when a dialog closes, keeps the added project.
      if (session.sessionId !== activeSessionIdRef.current) setSelectedProjectId(undefined);
      setSelectedWorktreeId(session.worktreeId);
      updateWorkbench((state) =>
        state.activeSessionId === session.sessionId &&
        !state.closed.includes(session.sessionId) &&
        (!state.maximizedSessionId || state.maximizedSessionId === session.sessionId)
          ? state
          : {
              ...state,
              activeSessionId: session.sessionId,
              closed: state.closed.filter((id) => id !== session.sessionId),
              ...(state.maximizedSessionId && state.maximizedSessionId !== session.sessionId
                ? { maximizedSessionId: session.sessionId }
                : {}),
            },
      );
    },
    [updateWorkbench, machineFrames.back],
  );

  const parents = useMemo(() => sessionParents(sessions), [sessions]);
  const parentChip = (session: AgentSession) => {
    const parent = parents.get(session.sessionId);
    if (!parent || !projection) return undefined;
    const chatTitle = sessionTitle(parent, projection.messages, projection.providers);
    return {
      label: sessionAgentName(parent) ?? chatTitle,
      chatTitle,
      onOpen: () => focusSession(parent),
    };
  };

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  useEffect(() => onMoveRequest(setMoveRequest), []);
  useEffect(() => {
    const take = () =>
      void bridge?.machine?.move?.arrival().then(
        (arrival) => {
          if (!arrival) return;
          machineShown(arrival.show);
          take();
        },
        () => undefined,
      );
    // Listening first, so nothing asked for while the page loads is missed.
    const off = onArrivalAnnounced(take);
    take();
    return off;
  }, [bridge, machineShown]);
  const openArrivedDraft = useRef<(worktree: WorktreeProjection, text: string, picked?: MoveAgentChoice) => void>(
    () => undefined,
  );
  useEffect(() => {
    for (const show of arriving) {
      const done = () => setArriving((waiting) => waiting.filter((other) => other !== show));
      if ("draft" in show) {
        const { worktreeId, text, agent } = show.draft;
        const worktree = projection?.worktrees.find((entry) => entry.worktreeId === worktreeId);
        // Before the accounts are read, the account picked for this chat would look unknown and be dropped.
        if (worktree?.status !== "ready" || accountsState.status === "loading") continue;
        if (!projection?.projects.some((project) => project.projectId === worktree.projectId)) continue;
        done();
        openArrivedDraft.current(worktree, text, agent);
        void bridge?.machine?.move?.arrived?.(show).catch(() => undefined);
        return;
      }
      const arrived = sessions.find((session) =>
        (session.threads ?? []).some((thread) => thread.threadId === show.threadId),
      );
      if (!arrived) continue;
      done();
      focusSession(arrived);
      return;
    }
  }, [arriving, sessions, projection?.worktrees, projection?.projects, accountsState.status, focusSession, bridge]);
  const activeThreadId = buddyView || pullView ? undefined : activeSession?.thread?.threadId;
  useEffect(() => reportFrameFocus(activeThreadId), [activeThreadId]);
  // Whatever puts another chat of this computer in front, such as New chat, also leaves the open machine.
  const leaveMachine = machineFrames.back;
  const lastActiveId = useRef(workbench.activeSessionId);
  useEffect(() => {
    if (lastActiveId.current === workbench.activeSessionId) return;
    lastActiveId.current = workbench.activeSessionId;
    leaveMachine();
  }, [workbench.activeSessionId, leaveMachine]);
  const notifications = useAgentNotifications(
    bridge,
    // The pull requests page and Buddies cover the tiles.
    useMemo(() => {
      if (pullView) return [];
      if (buddyView) return buddyPageOnScreen(projection, buddyView);
      return visibleTiles.map((session) => session.sessionId);
    }, [visibleTiles, pullView, buddyView, projection]),
    (sessionId) => {
      const page = buddyPageOf(sessionId);
      if (page) {
        openBuddies(page);
        return;
      }
      const session = sessionsRef.current.find((candidate) => candidate.sessionId === sessionId);
      if (session) focusSession(session);
    },
    useMemo(
      () => sessions.filter((session) => session.mode === "chat").map((session) => session.sessionId),
      [sessions],
    ),
  );

  const updates = useUpdates(bridge);
  useAgentUpdateChecks(dispatch, projection !== undefined);
  const busyAgents = busyAgentCount(sessions);
  const readyUpdate = updates.status?.state.status === "ready" ? updates.status.state : undefined;
  /** Restarts into the downloaded update, asking first when that would cut an agent off mid-turn. */
  const restartToUpdate = () => {
    setPaletteOpen(false);
    setSettingsSection(undefined);
    if (busyAgents > 0) setRestartConfirm(true);
    else void updates.install();
  };

  /** Brings an agent forward and puts the cursor in its prompt. */
  const showAgent = useCallback(
    (sessionId: string) => {
      const session = sessions.find((candidate) => candidate.sessionId === sessionId);
      if (!session) return;
      focusSession(session);
      requestAnimationFrame(() => {
        const tile = document.querySelector(`.agent-tile[data-session-id="${CSS.escape(sessionId)}"]`);
        tile
          ?.querySelector<HTMLElement>(
            session.mode === "chat" ? 'textarea[aria-label^="Message"]' : ".xterm-helper-textarea",
          )
          ?.focus();
      });
    },
    [sessions, focusSession],
  );

  /** The chat that Ask about this in the Files panel adds references to: the focused agent's, or the newest open one. */
  const askAgent = useMemo((): AskAgentTarget | undefined => {
    const worktreeId = contextWorktree?.worktreeId;
    const usable = (session: AgentSession) =>
      session.worktreeId === worktreeId &&
      session.mode === "chat" &&
      session.thread !== undefined &&
      session.thread.status !== "stopped" &&
      session.thread.status !== "failed";
    const session = activeSession && usable(activeSession) ? activeSession : tiles.findLast(usable);
    const thread = session?.thread;
    if (!session || !thread) return undefined;
    return {
      name: providerDisplayName(session.provider, projection?.providers),
      ask: (reference) => {
        addCodeReference(thread.threadId, reference);
        showAgent(session.sessionId);
      },
    };
  }, [activeSession, contextWorktree?.worktreeId, projection?.providers, showAgent, tiles]);

  const tilesRef = useRef(tiles);
  tilesRef.current = tiles;
  /**
   * The utility panels follow the active agent's worktree, so showing something from another worktree
   * moves focus to an agent there.
   */
  const focusWorktree = useCallback(
    (worktreeId: string) => {
      setSelectedWorktreeId(worktreeId);
      updateWorkbench((state) => {
        const current = tilesRef.current.find((session) => session.sessionId === state.activeSessionId);
        if (current?.worktreeId === worktreeId) return state;
        const latest = tilesRef.current.filter((session) => session.worktreeId === worktreeId).at(-1);
        return {
          ...state,
          activeSessionId: latest?.sessionId,
          ...(state.maximizedSessionId ? { maximizedSessionId: latest?.sessionId } : {}),
        };
      });
    },
    [updateWorkbench],
  );
  const contextWorktreeRef = useRef(contextWorktree);
  contextWorktreeRef.current = contextWorktree;
  // Each chat keeps its own right panel: its tabs, the one showing, and the one used last. A chat that opened
  // nothing shows no panel, so a pull request opened beside one chat never sits empty beside another.
  const chatPanels = useRef(new Map<string, { tabs: SidePane[]; pane: SidePane | undefined; last?: SidePane }>());
  /** Leaves a panel open beside a worktree's chats, for when the person goes to one of them. */
  const openPanelLater = useCallback((worktreeId: string, pane: SidePane) => {
    for (const session of sessionsRef.current) {
      if (session.worktreeId !== worktreeId) continue;
      const tabs = chatPanels.current.get(session.sessionId)?.tabs ?? [];
      chatPanels.current.set(session.sessionId, {
        tabs: tabs.includes(pane) ? tabs : [...tabs, pane],
        pane,
        last: pane,
      });
    }
  }, []);
  useEffect(() => {
    if (!bridge) return;
    let key = 0;
    return bridge.browser.onReveal(({ browserTabId, worktreeId }) => {
      // A buddy's browser is its own: it shows on the buddy's screen, never in this panel.
      if (projectionRef.current?.buddies?.some((buddy) => buddy.home?.worktreeId === worktreeId)) return;
      key += 1;
      const revealed = { browserTabId, worktreeId, key };
      setBrowserReveals((current) => ({ ...current, [worktreeId]: revealed }));
      // An agent in another worktree never pulls the person away from the chat they are in: its panel opens
      // when they go to that chat.
      if (contextWorktreeRef.current?.worktreeId === worktreeId) setSidePane("browser");
      else openPanelLater(worktreeId, "browser");
    });
  }, [bridge, openPanelLater, setSidePane]);
  const forgetBrowserReveal = useCallback(
    (shown: BrowserReveal) =>
      setBrowserReveals((current) => {
        if (current[shown.worktreeId]?.key !== shown.key) return current;
        const { [shown.worktreeId]: _, ...rest } = current;
        return rest;
      }),
    [],
  );
  const mobileAvailable = Boolean(bridge?.mobile);
  const mobilePopOutAvailable = Boolean(bridge?.mobile?.popOut);
  const mobileRevealKey = useRef(0);
  /** Devices agents opened for chats out of view, shown once the person goes there. */
  const waitingDevices = useRef(new Map<string, string>());
  const revealDevice = useCallback((deviceId: string) => {
    mobileRevealKey.current += 1;
    setMobileReveal({ deviceId, key: mobileRevealKey.current });
  }, []);
  useEffect(() => {
    if (!bridge?.mobile) return;
    return bridge.mobile.onReveal(({ deviceId, worktreeId }) => {
      // The Mobile panel shows one device for every chat, so an agent out of view must not take it over.
      if (worktreeId && contextWorktreeRef.current?.worktreeId !== worktreeId) {
        waitingDevices.current.set(worktreeId, deviceId);
        openPanelLater(worktreeId, "mobile");
        return;
      }
      revealDevice(deviceId);
      setSidePane("mobile");
    });
  }, [bridge, openPanelLater, revealDevice, setSidePane]);
  const contextWorktreeId = contextWorktree?.worktreeId;
  useEffect(() => {
    const waiting = contextWorktreeId && waitingDevices.current.get(contextWorktreeId);
    if (!waiting) return;
    waitingDevices.current.delete(contextWorktreeId);
    revealDevice(waiting);
  }, [contextWorktreeId, revealDevice]);

  const contextDevServers = useMemo(
    () => worktreeDevServers(projection?.devServers, contextWorktree?.worktreeId),
    [projection?.devServers, contextWorktree?.worktreeId],
  );
  const mobileDevServers = useMemo(() => {
    const titles = new Map(projection?.terminals.map((terminal) => [terminal.terminalId, terminal.title]));
    return contextDevServers.map(({ port, url, terminalId }) => ({ port, url, name: titles.get(terminalId) }));
  }, [contextDevServers, projection?.terminals]);
  const openDevServer = useCallback(
    (url: string) => {
      const worktreeId = contextWorktree?.worktreeId;
      if (!worktreeId) return;
      setBrowserOpen({ url, worktreeId, key: Date.now() });
      setSidePane("browser");
    },
    [contextWorktree?.worktreeId, setSidePane],
  );

  const openFile = useCallback(
    ({ worktreeId, path, line, column }: OpenFileRequest) => {
      setQuickOpen(false);
      setSidePane("files");
      focusWorktree(worktreeId);
      setFilesFocus({ kind: "open", path, line, column, nonce: Date.now() });
    },
    [focusWorktree, setSidePane],
  );
  const openQuickOpen = useCallback(() => {
    if (contextWorktreeRef.current?.status !== "ready") return;
    setPaletteOpen(false);
    setQuickOpen(true);
  }, []);
  const searchInFiles = useCallback(() => {
    setPaletteOpen(false);
    setSidePane("files");
    setFilesFocus({ kind: "search", nonce: Date.now() });
  }, [setSidePane]);

  const openNewAgentDialog = useCallback(
    (project?: ProjectProjection) => {
      if (!hasProjects) return;
      setPaletteOpen(false);
      setNewAgentProject(project ?? "default");
    },
    [hasProjects],
  );

  const openIssues = useCallback(
    (project?: ProjectProjection) => {
      if (!hasProjects) return;
      setPaletteOpen(false);
      setIssuesProject(project ?? "default");
    },
    [hasProjects],
  );

  // Panels belong to this computer's chats, so opening one goes back to them.
  const toggleSidePane = (next: SidePane) => {
    if (framedMachineId) setSidePane(next);
    else setSidePane((current) => (current === next ? undefined : next));
    machineFrames.back();
  };
  // The right-panel switch: closed, it opens on the picker; open, it closes whatever is showing.
  // The panels opened so far, one tab each in the right panel, in the order they were opened.
  const [panelTabs, setPanelTabs] = useState<SidePane[]>([]);
  const lastPane = useRef<SidePane | undefined>(undefined);
  useEffect(() => {
    if (!sidePane || sidePane === "start") return;
    lastPane.current = sidePane;
    setPanelTabs((tabs) => (tabs.includes(sidePane) ? tabs : [...tabs, sidePane]));
  }, [sidePane]);
  const panelOwner = useRef(workbench.activeSessionId ?? "");
  const shownPanel = useRef<{ tabs: SidePane[]; pane: SidePane | undefined }>({ tabs: [], pane: undefined });
  useLayoutEffect(() => {
    const owner = workbench.activeSessionId ?? "";
    if (owner === panelOwner.current) return;
    chatPanels.current.set(panelOwner.current, {
      ...shownPanel.current,
      ...(lastPane.current ? { last: lastPane.current } : {}),
    });
    panelOwner.current = owner;
    const saved = chatPanels.current.get(owner);
    lastPane.current = saved?.last;
    if (paneOpened.current && sidePane) {
      // Opened by the same click that moved here: it belongs to this chat, next to what it had open.
      setPanelTabs(
        sidePane === "start" || saved?.tabs.includes(sidePane)
          ? (saved?.tabs ?? [])
          : [...(saved?.tabs ?? []), sidePane],
      );
      return;
    }
    setPanelTabs(saved?.tabs ?? []);
    setSidePaneState(saved?.pane);
  }, [workbench.activeSessionId, sidePane]);
  // What the chat in focus has open, saved when focus moves on. Runs after the swap above, so the click that
  // opened a pane counts once.
  useEffect(() => {
    shownPanel.current = { tabs: panelTabs, pane: sidePane };
    paneOpened.current = false;
  });
  /** Opens the right panel on the tool in use last, or on the list of panels when none is open yet. */
  const togglePanels = () =>
    setSidePane((current) => {
      if (current) return undefined;
      const last = lastPane.current;
      return last && panelTabs.includes(last) ? last : (panelTabs[0] ?? "start");
    });
  /** Closes a panel's tab; the neighbour takes its place, and the last one closes the panel. */
  const closePanelTab = (pane: SidePane) => {
    const position = panelTabs.indexOf(pane);
    const rest = panelTabs.filter((tab) => tab !== pane);
    setPanelTabs(rest);
    if (lastPane.current === pane) lastPane.current = undefined;
    setSidePane((current) =>
      current !== pane ? current : (rest[Math.min(Math.max(position, 0), rest.length - 1)] ?? undefined),
    );
  };
  /** Where Files and the panel's terminal put their own tabs: a slot in the strip right after each one's tab. */
  const [filesTabsHost, setFilesTabsHost] = useState<HTMLSpanElement | null>(null);
  const [terminalTabsHost, setTerminalTabsHost] = useState<HTMLSpanElement | null>(null);
  /** Where the chat in focus shows its side question while the Side question tab is open. */
  const [sideChatHost, setSideChatHost] = useState<HTMLDivElement | null>(null);
  /** Counts up each time the plus asks the panel's terminal for one more shell. */
  const [terminalRequest, setTerminalRequest] = useState(0);
  /** The panel's plus menu is open; the browser's native page would cover it, so it steps aside meanwhile. */
  const [panelMenuOpen, setPanelMenuOpen] = useState(false);
  // Zoomed far in, the window is too narrow to keep the sidebar beside the work, so it starts hidden
  // there without changing the saved choice for wider windows.
  // A machine's page sits beside this computer's sidebar, so its own starts hidden too.
  const narrow = useNarrowWindow() || isMachineFrame();
  const [narrowSidebarOpen, setNarrowSidebarOpen] = useState(false);
  const sidebarOpen = narrow ? narrowSidebarOpen : workbench.sidebarOpen;
  const toggleSidebar = () =>
    narrow
      ? setNarrowSidebarOpen((open) => !open)
      : updateWorkbench((state) => ({ ...state, sidebarOpen: !state.sidebarOpen }));
  const openPullRequests = useCallback(() => {
    setPullView("all");
    setBuddyView(undefined);
    setSidePane(undefined);
    machineFrames.back();
  }, [setSidePane, machineFrames.back]);
  const openBuddies = useCallback(
    (next?: string) => {
      setPullView(undefined);
      // Opening Buddies starts on Primary's chat; the team board is one click away in the list.
      setBuddyView(next ?? PRIMARY_VIEW);
      // A buddy's chat has its own details column, so the workspace panel steps aside.
      setSidePane(undefined);
      machineFrames.back();
    },
    [
      // A buddy's chat has its own details column, so the workspace panel steps aside.
      setSidePane,
      machineFrames.back,
    ],
  );
  // "primary" stands for whoever is Primary now, so it still opens once the starter team has just been made.
  const primaryId = projection ? primaryBuddy(projection)?.buddyId : undefined;
  const shownBuddy = buddyView === PRIMARY_VIEW ? (primaryId ?? "team") : buddyView;
  useStarterTeam(projection);
  useTeammatesToBuddies(projection);
  const chatOnly = workStyleOf(settings.defaults) === "chat";
  // Whether the open terminal drawer starts a shell by itself: yes when the person opened it, no when a plugin
  // action or a setup opened it to show its own terminal.
  const [drawerAutoStart, setDrawerAutoStart] = useState(true);
  /** Opens the terminal because the person asked for one, so it starts a shell if there is none. */
  const openTerminalDrawer = () => {
    setDrawerAutoStart(true);
    updateWorkbench((state) => ({ ...state, drawerOpen: true }));
  };
  // The right panel's picker: every panel with one key, and a live line for what is going on in it for this
  // worktree. The terminal opens at the bottom and leaves the panel as it is.
  const contextPullRequest = contextWorktreeId ? pullRequests.get(contextWorktreeId)?.status : undefined;
  const panelTerminalIds = usePanelTerminals();
  const launcherItems = buildLauncherItems(
    {
      mobileAvailable,
      showTerminal: true,
      drawerOpen: workbench.drawerOpen,
      review: projection?.reviews?.find((review) => review.worktreeId === contextWorktreeId),
      uncommittedFiles: contextPullRequest?.uncommittedFiles,
      runningTerminals:
        projection?.terminals.filter(
          (terminal) =>
            terminal.worktreeId === contextWorktreeId &&
            panelTerminalIds.has(terminal.terminalId) &&
            (terminal.status === "running" || terminal.status === "starting"),
        ).length ?? 0,
      devServers: contextDevServers,
      pullRequest: contextPullRequest?.pullRequest,
    },
    {
      open: (pane) => {
        // Files picked again from the plus shows its file list, to open another file beside the open ones.
        if (pane === "files" && panelTabs.includes("files")) setFilesFocus({ kind: "browse", nonce: Date.now() });
        setSidePane(pane);
      },
      // The panel's terminal is its own; the drawer at the bottom keeps its shells apart.
      openTerminal: () => {
        if (panelTabs.includes("terminal")) setTerminalRequest((count) => count + 1);
        setSidePane("terminal");
      },
      openDevServer: (url) => openDevServer(url),
    },
  );
  // A chat in focus can ask a side question from the plus too: the tab opens with the question box ready.
  if (activeSession?.thread)
    launcherItems.push({
      id: "sideChat",
      label: sidePaneLabel.sideChat,
      detail: "Ask about this chat without adding to it",
      icon: "message",
      run: () => setSidePane("sideChat"),
    });
  const toggleDrawer = () => {
    setDrawerAutoStart(true);
    updateWorkbench((state) => ({ ...state, drawerOpen: framedMachineId !== undefined || !state.drawerOpen }));
    machineFrames.back();
  };
  const openSettings = (section: SettingsSection = "agents") => {
    setPaletteOpen(false);
    setFocusConnector(undefined);
    setIntegrationsView(undefined);
    setSettingsSection(section);
  };
  // Chats ask for Settings > Accounts when their agent cannot run.
  useEffect(
    () =>
      onSettingsRequest((section) => {
        setPaletteOpen(false);
        setFocusConnector(undefined);
        setIntegrationsView(undefined);
        setSettingsSection(section);
      }),
    [],
  );
  // The message box's paperclip asks for an issue to attach to the chat.
  useEffect(
    () =>
      onIssueRequest((request) => {
        setPaletteOpen(false);
        setIssueAttach(request);
        setIssuesProject(
          projectionRef.current?.projects.find((project) => project.projectId === request.projectId) ?? "default",
        );
      }),
    [],
  );
  // The theme editor needs the app in view, so Settings steps aside while it is open and comes back after.
  const themeEditorOpen = useThemeEditor() !== undefined;
  const editorWasOpen = useRef(false);
  useEffect(() => {
    if (themeEditorOpen) setSettingsSection(undefined);
    else if (editorWasOpen.current) setSettingsSection("appearance");
    editorWasOpen.current = themeEditorOpen;
  }, [themeEditorOpen]);
  /** Opens Integrations at a connector; a server name that is not in the catalog opens the Installed tab. */
  const openConnectors = useCallback((connectorId?: string) => {
    const entry = connectorId ? MCP_CATALOG.find((candidate) => candidate.id === connectorId.toLowerCase()) : undefined;
    setPaletteOpen(false);
    setFocusConnector(entry?.id);
    setIntegrationsView(connectorId && !entry ? "installed" : "browse");
    // A new key reopens a dialog that is already showing, so it lands on the connector.
    setSettingsKey((key) => key + 1);
    setSettingsSection("integrations");
  }, []);
  useEffect(
    () => bridge?.notifications?.onOpenConnector?.(({ connectorId }) => openConnectors(connectorId)),
    [bridge, openConnectors],
  );
  const openUsage = () => {
    setPaletteOpen(false);
    // Usage and cost live in Settings now, rather than in a window of their own.
    setSettingsSection("usage");
  };
  const shortcuts = useShortcuts();
  useGlobalShortcuts({
    palette: () => setPaletteOpen(true),
    newAgent: () => openNewAgent(),
    newChat: () => {
      const target = newChatTarget(activeSession);
      if (target) void newChatOnBranch(target, false).then((failure) => failure && showError(failure));
      else showError("Focus an agent's chat first, then start a new chat in it.");
    },
    quickOpen: openQuickOpen,
    searchFiles: searchInFiles,
    toggleSidebar,
    toggleDrawer,
    toggleFiles: () => toggleSidePane("files"),
    toggleBrowser: () => toggleSidePane("browser"),
    toggleMobile: () => {
      if (mobileAvailable) toggleSidePane("mobile");
    },
    toggleChanges: () => toggleSidePane("review"),
    focusProject: () => {
      if (contextProject) showOnlyProject(contextProject.projectId);
    },
    // The chat in focus opens it, since the side question belongs to that chat.
    sideQuestion: requestSideQuestion,
    settings: () => openSettings(),
    escape: () => {
      setPaletteOpen(false);
      setQuickOpen(false);
      setWorktreeDialogProject(undefined);
      setNewAgentProject(undefined);
      setIssuesProject(undefined);
      setIssueStart(undefined);
      setLegacyImportBatchId(undefined);
      setHelpOpen(false);
      setSettingsSection(undefined);
      setCloseRequest(undefined);
      setDeleteRequest(undefined);
      setActionRequest(undefined);
      setHandoffRequest(undefined);
      setMoveRequest(undefined);
      setCompareGroupId(undefined);
      setKeepRequest(undefined);
      setPromptManager(undefined);
      setRestartConfirm(false);
      if (whatsNewRef.current) updates.dismissWhatsNew();
      const approval = setupApprovalRef.current;
      if (approval) deferSetup(approval);
      if (agentTrustRef.current) answerTrust(agentTrustRef.current, false);
      if (reachRef.current) void answerReach(false);
    },
  });
  useEffect(
    () =>
      onPromptManagerRequest((request) => {
        setPaletteOpen(false);
        setPromptManager(request);
      }),
    [],
  );
  // Agents wait for their worktree; start each one once its folder is ready.
  useEffect(() => {
    if (!projection) return;
    const existing = new Set(sessions.filter((session) => !session.pending).map((session) => session.sessionId));
    const worktreeIds = new Set(projection.worktrees.map((worktree) => worktree.worktreeId));
    if (workbench.pending.some((launch) => !keepPendingLaunch(launch, existing, worktreeIds))) {
      updateWorkbench((state) => ({
        ...state,
        pending: state.pending.filter((launch) => keepPendingLaunch(launch, existing, worktreeIds)),
      }));
    }
    for (const launch of workbench.pending) {
      if (launch.errorMessage || launch.started || launch.draft || existing.has(launch.sessionId)) continue;
      if (launching.current.has(launch.sessionId)) continue;
      const worktree = projection.worktrees.find((candidate) => candidate.worktreeId === launch.worktreeId);
      const fail = (message: string) =>
        updateWorkbench((state) => ({
          ...state,
          pending: state.pending.map((entry) =>
            entry.sessionId === launch.sessionId ? { ...entry, errorMessage: message } : entry,
          ),
        }));
      if (!worktree) continue;
      if (worktree.status === "failed" || worktree.status === "cancelled" || worktree.status === "cancelling") {
        fail(worktree.errorMessage ?? "The worktree could not be created.");
        continue;
      }
      if (worktree.status !== "ready") continue;
      if (isWorktreeSetupBlocking(worktreeSetup(projection, worktree.worktreeId))) continue;
      const provider = launch.provider;
      if (!isSelectableProvider(provider)) {
        fail("This agent is not supported.");
        continue;
      }
      launching.current.add(launch.sessionId);
      const fork = launch.fork;
      const forked = ensureTrusted(worktree.projectId).then((trusted) => {
        if (!trusted) return AGENTS_NOT_TRUSTED;
        if (!fork) return undefined;
        return forkWorktree(dispatch, worktree.worktreeId, fork).then(
          () => undefined,
          (cause: unknown) =>
            cause instanceof Error ? cause.message : "The files could not be copied into the new worktree.",
        );
      });
      void forked
        .then(
          (failure) =>
            failure ??
            startSessionAgent(dispatch, projection, {
              provider,
              mode: launch.mode,
              permissionMode:
                launch.mode === "chat"
                  ? startingPermission(provider, launch.permissionMode ?? "supervised")
                  : (launch.permissionMode ?? "supervised"),
              ...(launch.model ? { model: launch.model } : {}),
              ...(launch.accountId ? { accountId: launch.accountId } : {}),
              ...(launch.name ? { name: launch.name } : {}),
              ...(launch.continues ? { continues: launch.continues } : {}),
              ...(launch.startedBy ? { startedBy: launch.startedBy } : {}),
              sessionId: launch.sessionId,
              worktreeId: worktree.worktreeId,
              cwd: worktree.path,
            }),
        )
        .then((failure) => {
          // The id stays in `launching` until a retry: an effect from an earlier render can still run with
          // this launch not yet marked started, and it must not fork the worktree and start it again.
          updateWorkbench((state) => {
            // The pending entry may already be gone because the session showed up in the projection first.
            const prompt = failure ? undefined : launch.prompt;
            const message = prompt
              ? { text: prompt, ...(launch.promptFile ? { file: launch.promptFile } : {}) }
              : undefined;
            return {
              ...state,
              pending: state.pending.map((candidate) => {
                if (candidate.sessionId !== launch.sessionId) return candidate;
                if (failure) return { ...candidate, errorMessage: failure };
                const { prompt: _prompt, promptFile: _file, fork: _fork, ...rest } = candidate;
                return { ...rest, started: true };
              }),
              ...(message ? { firstMessages: { ...state.firstMessages, [launch.sessionId]: message } } : {}),
            };
          });
        });
    }
  }, [dispatch, ensureTrusted, projection, sessions, updateWorkbench, workbench.pending]);

  // A first message goes out once its agent can take input: an idle chat, or a CLI that had time to draw.
  const delivering = useRef(new Set<string>());
  useEffect(() => {
    const forget = (sessionId: string) =>
      updateWorkbench((state) => {
        const { [sessionId]: _sent, ...firstMessages } = state.firstMessages;
        return { ...state, firstMessages };
      });
    const run = async (command: Record<string, unknown>) => {
      try {
        const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
        if (response?.accepted === false) showError(response.error.message);
      } catch (cause) {
        showError(cause instanceof Error ? cause.message : "The first message could not be sent.");
      }
    };
    for (const [sessionId, message] of Object.entries(workbench.firstMessages)) {
      if (delivering.current.has(sessionId)) continue;
      const step = firstMessageStep(
        sessions.find((session) => session.sessionId === sessionId),
        message.after,
      );
      if (step.kind === "wait") continue;
      if (step.kind === "drop") {
        forget(sessionId);
        continue;
      }
      delivering.current.add(sessionId);
      if (step.kind === "chat") {
        forget(sessionId);
        const { file } = message;
        void run({
          type: "thread.send",
          threadId: step.threadId,
          text: message.text,
          ...(file
            ? { attachments: [{ name: file.name, mimeType: "text/plain", dataBase64: textBase64(file.text) }] }
            : {}),
        }).finally(() => delivering.current.delete(sessionId));
        continue;
      }
      const keys = terminalFirstMessage(inlineFirstMessage(message.text, message.file));
      setTimeout(() => {
        forget(sessionId);
        void run({ type: "terminal.write", terminalId: step.terminalId, data: keys.body })
          .then(() => new Promise((resolve) => setTimeout(resolve, 150)))
          .then(() => run({ type: "terminal.write", terminalId: step.terminalId, data: keys.submit }))
          .finally(() => delivering.current.delete(sessionId));
      }, TERMINAL_FIRST_MESSAGE_DELAY_MS);
    }
  }, [dispatch, sessions, showError, updateWorkbench, workbench.firstMessages]);

  // A run deleted some other way leaves its group.
  useEffect(() => {
    if (!projection) return;
    const known = new Set(sessions.map((session) => session.sessionId));
    const gone = workbench.groups.flatMap((group) => group.sessionIds.filter((sessionId) => !known.has(sessionId)));
    if (gone.length === 0) return;
    updateWorkbench((state) => ({
      ...state,
      groups: gone.reduce((groups, sessionId) => withoutRun(groups, sessionId), state.groups),
    }));
  }, [projection, sessions, updateWorkbench, workbench.groups]);

  // Remembered boards let go of agents that were deleted or lost their worktree, and of removed projects.
  const projectIds = useMemo(
    () => new Set(projection?.projects.map((project) => project.projectId)),
    [projection?.projects],
  );
  useEffect(() => {
    if (!projection) return;
    const stale = (state: WorkbenchState) => forgetStaleBoards(state, projectOf, projectIds);
    if (stale(workbench) === workbench) return;
    updateWorkbench(stale);
  }, [projection, projectOf, projectIds, updateWorkbench, workbench]);
  useEffect(() => {
    const finished = workbench.groups.filter((group) => !group.notified && groupFinished(group, runStates));
    if (finished.length === 0) return;
    const ids = new Set(finished.map((group) => group.groupId));
    updateWorkbench((state) => ({
      ...state,
      groups: state.groups.map((group) => (ids.has(group.groupId) ? { ...group, notified: true } : group)),
    }));
    const group = finished.at(-1);
    if (!group) return;
    setNotice({
      message: `All ${group.sessionIds.length} runs for ${group.label} finished. Compare them and keep one.`,
      tone: "info",
      action: { label: "Compare", run: () => setCompareGroupId(group.groupId) },
    });
  }, [runStates, updateWorkbench, workbench.groups]);

  /**
   * Adds a folder and opens a new chat there, also when the folder was already added. From Settings the
   * project is only selected, so nothing opens on top of the Settings dialog.
   */
  const openProject = async ({ startAgent = true }: { startAgent?: boolean } = {}) => {
    if (!bridge) {
      showError("The desktop bridge is unavailable. Start ZLI from Electron.");
      return;
    }
    // A folder picked on this computer means nothing on a host: ask for a path on the host instead.
    if (isRemoteMachine(bridge)) {
      setRemoteFolderRequest((count) => count + 1);
      return;
    }
    const path = await bridge.dialog.openProject();
    if (!path) return;
    const added = await registerProjectPath(path);
    if ("error" in added) {
      if (!added.late) showError(added.error);
    } else showAddedProject(added.project, { startAgent, existing: added.existing });
  };

  /** Adds a folder as a project, or finds it when it is already one. */
  const registerProjectPath = async (
    path: string,
  ): Promise<{ project: ProjectProjection; existing: boolean } | { error: string; late?: true }> => {
    const byPath = (current: RuntimeProjection) => current.projects.find((candidate) => samePath(candidate.path, path));
    const existing = projectionRef.current ? byPath(projectionRef.current) : undefined;
    if (existing) return { project: existing, existing: true };
    const response = await dispatch({
      protocolVersion: 1,
      commandId: makeCommandId(),
      command: { type: "project.register", path },
    });
    if (response?.accepted === false) {
      // Another window or the CLI can add the same folder between the check above and this command.
      const added = projectionRef.current ? byPath(projectionRef.current) : undefined;
      return added ? { project: added, existing: true } : { error: response.error.message };
    }
    const registered = ProjectRegisterResult.safeParse(response?.result);
    const projectId = registered.success ? registered.data.projectId : undefined;
    const project = await waitForProjection((current) =>
      projectId ? current.projects.find((candidate) => candidate.projectId === projectId) : byPath(current),
    );
    // Accepted but not yet in the projection: the sidebar shows it once it lands.
    return project
      ? { project, existing: false }
      : { error: `${path} is still being added. Try again in a moment.`, late: true };
  };

  const showAddedProject = (
    project: ProjectProjection,
    { startAgent, existing }: { startAgent: boolean; existing: boolean },
  ) => {
    setSelectedProjectId(project.projectId);
    if (existing) setNotice({ message: `${project.name} is already in ZLI.`, tone: "info" });
    const defaults = resolveLaunchDefaults(readAppSettings(), project.projectId);
    const step = stepAfterAddingProject({
      startAgent,
      mode: defaults.mode,
      hasAgent:
        defaultAgent(pickableProviders(projectionRef.current?.providers) ?? [], defaults.provider) !== undefined,
    });
    if (step === "select") return;
    if (step === "dialog") {
      setPaletteOpen(false);
      setNewAgentProject(project);
      return;
    }
    openNewAgent(project);
  };

  /** Polls the projection, which catches up with a command a moment after it is accepted. */
  const waitForProjection = async <T,>(
    pick: (current: RuntimeProjection) => T | undefined,
    timeoutMs = 8000,
  ): Promise<T | undefined> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const current = projectionRef.current;
      const found = current ? pick(current) : undefined;
      if (found !== undefined) return found;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return undefined;
  };

  const startingScratch = useRef(false);
  // The scratch folder, asked for only once a project named Scratch is listed: the sidebar shows that one as
  // No project and keeps it first, and a person's own folder called Scratch stays an ordinary project.
  const [scratchPath, setScratchPath] = useState<string>();
  const maybeScratch = projection?.projects.some((project) => /[\\/]Scratch[\\/]*$/u.test(project.path)) ?? false;
  useEffect(() => {
    if (!maybeScratch || scratchPath || !bridge?.scratch) return;
    let live = true;
    bridge.scratch.folder().then(
      (path) => {
        if (live && path) setScratchPath(path);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [maybeScratch, scratchPath, bridge]);
  const scratchProjectId = scratchPath
    ? projection?.projects.find((project) => samePath(project.path, scratchPath))?.projectId
    : undefined;
  /** Adds the scratch folder as a project, for a new chat's No project choice. Its id, or undefined. */
  const addScratchProject = async (): Promise<string | undefined> => {
    const path = await bridge?.scratch?.folder().catch(() => undefined);
    if (!path) return undefined;
    setScratchPath(path);
    const added = await registerProjectPath(path);
    if ("error" in added) {
      if (!added.late) showError(added.error);
      return undefined;
    }
    return added.project.projectId;
  };
  const addScratchRef = useRef(addScratchProject);
  addScratchRef.current = addScratchProject;
  const scratchPlace = useMemo<ScratchPlace | undefined>(
    () => (bridge?.scratch ? { projectId: scratchProjectId, add: () => addScratchRef.current() } : undefined),
    [bridge, scratchProjectId],
  );
  /** A chat outside any project, in a folder of its own that ZLI keeps for quick questions. */
  const startScratchChat = async (typed?: string) => {
    setPaletteOpen(false);
    if (!bridge?.scratch) {
      showError("The desktop bridge is unavailable. Start ZLI from Electron.");
      return;
    }
    if (startingScratch.current) return;
    startingScratch.current = true;
    setNotice(undefined);
    try {
      const path = await bridge.scratch.folder();
      if (!path) throw new Error("The scratch folder could not be created.");
      setScratchPath(path);
      const findProject = (current: RuntimeProjection) =>
        current.projects.find((candidate) => samePath(candidate.path, path));
      let project = projectionRef.current ? findProject(projectionRef.current) : undefined;
      if (!project) {
        const response = await dispatch({
          protocolVersion: 1,
          commandId: makeCommandId(),
          command: { type: "project.register", path },
        });
        if (response?.accepted === false) throw new Error(response.error.message);
        project = await waitForProjection(findProject);
      }
      const current = projectionRef.current;
      if (!project || !current) throw new Error("The scratch folder could not be added.");
      const listed = listedDiscoveries(pickableProviders(current.providers));
      const defaults = resolveLaunchDefaults(settings, project.projectId);
      const provider =
        listed.find((entry) => entry.provider === defaults.provider && entry.status === "found")?.provider ??
        (listed.some((entry) => entry.status === "found") ? preferredProvider(listed) : undefined);
      if (!provider) throw new Error("No agent CLI is installed. Install one, then start a scratch chat.");
      const checkout = await ensureCheckout(dispatch, current, project);
      if ("error" in checkout) throw new Error(checkout.error);
      const accountId = launchAccountId(accounts, provider, undefined, readAppSettings().accountsOff);
      const launch: PendingLaunch = {
        sessionId: makeCommandId(),
        worktreeId: checkout.worktreeId,
        provider,
        mode: "chat",
        permissionMode: defaults.permissionMode ?? "supervised",
        ...(defaults.provider === provider && defaults.model ? { model: defaults.model } : {}),
        ...(accountId ? { accountId } : {}),
        createdAt: new Date().toISOString(),
      };
      if (typed) seedComposerDraft(launch.sessionId, typed);
      updateWorkbench((state) => ({
        ...state,
        pending: [...state.pending, launch],
        activeSessionId: launch.sessionId,
        maximizedSessionId: undefined,
      }));
      setSelectedWorktreeId(checkout.worktreeId);
    } catch (cause) {
      showError(cause instanceof Error ? cause.message : "The scratch chat could not start.");
    } finally {
      startingScratch.current = false;
    }
  };

  const exportSupportBundle = async () => {
    if (!bridge) {
      showError("The desktop bridge is unavailable. Start ZLI from Electron.");
      return;
    }
    const destinationPath = await bridge.dialog.saveSupportBundle();
    if (!destinationPath) return;
    const response = await dispatch({
      protocolVersion: 1,
      commandId: makeCommandId(),
      command: { type: "diagnostics.createSupportBundle", destinationPath },
    });
    if (response?.accepted === false) showError(response.error.message);
    else setNotice({ message: "Creating a redacted support bundle.", tone: "info" });
  };

  const startLegacyImport = async () => {
    if (!bridge) {
      showError("The desktop bridge is unavailable. Start ZLI from Electron.");
      return;
    }
    const snapshotPath = await bridge.dialog.openLegacySnapshot();
    if (!snapshotPath) return;
    const batchId = makeCommandId();
    setLegacyImportBatchId(batchId);
    setPaletteOpen(false);
    const response = await dispatch({
      protocolVersion: 1,
      commandId: makeCommandId(),
      command: { type: "legacy.scan", batchId, snapshotPath },
    });
    if (response?.accepted === false) showError(response.error.message);
  };

  const importLegacyRecords = async (selectedRecordIds: string[]) => {
    if (!legacyImportBatchId) return;
    const response = await dispatch({
      protocolVersion: 1,
      commandId: makeCommandId(),
      command: { type: "legacy.import", batchId: legacyImportBatchId, selectedRecordIds },
    });
    if (response?.accepted === false) showError(response.error.message);
  };

  const rollbackLegacyImport = async () => {
    if (!legacyImportBatchId) return;
    const response = await dispatch({
      protocolVersion: 1,
      commandId: makeCommandId(),
      command: { type: "legacy.rollbackImport", batchId: legacyImportBatchId },
    });
    if (response?.accepted === false) showError(response.error.message);
  };

  const bundlePath = projection?.diagnostics?.lastBundle?.path;
  useEffect(() => {
    if (bundlePath) setNotice({ message: `Support bundle saved: ${bundlePath}`, tone: "info" });
  }, [bundlePath]);

  useEffect(() => {
    const message = projection?.diagnostics?.lastError;
    if (message) showError(`Support bundle failed: ${message}`);
  }, [projection?.diagnostics?.lastError, showError]);

  // Setup problems never block the worktree, so they are announced once as they happen.
  const announcedSetups = useRef<Set<string>>(undefined);
  const worktreeSetups = projection?.worktreeSetups;
  const hasProjection = projection !== undefined;
  useEffect(() => {
    if (!hasProjection) return;
    const problems = (worktreeSetups ?? []).filter(
      (setup) => setup.status === "invalid" || (setup.status === "failed" && !setup.continued),
    );
    const key = (setup: WorktreeSetupProjection) => `${setup.worktreeId}:${setup.status}:${setup.errorMessage ?? ""}`;
    if (!announcedSetups.current) {
      announcedSetups.current = new Set(problems.map(key));
      return;
    }
    for (const setup of problems) {
      if (announcedSetups.current.has(key(setup))) continue;
      announcedSetups.current.add(key(setup));
      const branch =
        projectionRef.current?.worktrees.find((worktree) => worktree.worktreeId === setup.worktreeId)?.branch ??
        "the new worktree";
      showError(
        setup.status === "invalid"
          ? `${setup.errorMessage ?? "zli.json could not be read."} ${branch} was created without running setup.`
          : `Setup failed in ${branch}. ${setup.errorMessage ?? ""}`.trim(),
      );
    }
  }, [hasProjection, worktreeSetups, showError]);

  useEffect(() => {
    if (!helpOpen || !bridge) return;
    void bridge.app
      .getVersion()
      .then(setVersion)
      .catch(() => setVersion("development"));
  }, [bridge, helpOpen]);

  const worktreeAction = async (worktree: WorktreeProjection, action: WorktreeAction) => {
    setNotice(undefined);
    const worktreeId = WorktreeId.parse(worktree.worktreeId);
    const response = await dispatch({
      protocolVersion: 1,
      commandId: makeCommandId(),
      command:
        action === "remove"
          ? { type: "worktree.remove", worktreeId }
          : { type: action === "retry" ? "worktree.retry" : "worktree.cancel", worktreeId },
    });
    if (response?.accepted === false) showError(response.error.message);
    else if (action === "remove" && worktree.worktreeId === selectedWorktreeId) setSelectedWorktreeId(undefined);
  };

  const submitWorktree = async (project: ProjectProjection, branch: string, baseRef: string) => {
    const result = await createWorktree(dispatch, project, branch, baseRef);
    if ("error" in result) {
      showError(result.error);
      return;
    }
    setWorktreeDialogProject(undefined);
    // Same as picking it in the sidebar, so the new worktree is the one in view and stays listed there.
    setSelectedWorktreeId(result.worktreeId);
    updateWorkbench((state) => ({ ...state, activeSessionId: undefined }));
  };

  const submitNewAgent = async (request: NewAgentRequest): Promise<string | undefined> => {
    if (!projection) return "The runtime is not connected.";
    let worktreeId: string;
    if (request.placement.kind === "new") {
      const result = await createWorktree(
        dispatch,
        request.project,
        request.placement.branch,
        request.placement.baseRef,
      );
      if ("error" in result) return result.error;
      worktreeId = result.worktreeId;
    } else if (request.placement.kind === "checkout") {
      // A project added a moment ago may not be in this render's projection yet.
      const result = await ensureCheckout(dispatch, projectionRef.current ?? projection, request.project);
      if ("error" in result) return result.error;
      worktreeId = result.worktreeId;
    } else {
      worktreeId = request.placement.worktreeId;
    }
    const launch: PendingLaunch = {
      sessionId: request.sessionId ?? makeCommandId(),
      worktreeId,
      provider: request.provider,
      mode: request.mode,
      permissionMode: request.permissionMode,
      ...(request.model ? { model: request.model } : {}),
      ...(request.prompt ? { prompt: request.prompt } : {}),
      ...(request.accountId ? { accountId: request.accountId } : {}),
      ...(request.name ? { name: request.name } : {}),
      ...(request.draft && request.mode === "chat" && !request.prompt ? { draft: true } : {}),
      createdAt: new Date().toISOString(),
    };
    if (issueStart) {
      rememberIssueLink(worktreeId, { ...issueStart.link, sessionId: launch.sessionId, linkedAt: launch.createdAt });
    }
    updateWorkbench((state) => ({
      ...state,
      pending: [...state.pending, launch],
      activeSessionId: launch.sessionId,
      maximizedSessionId: undefined,
    }));
    setSelectedWorktreeId(worktreeId);
    setNewAgentProject(undefined);
    setIssueStart(undefined);
    return undefined;
  };
  /**
   * In chat mode a new agent is a new chat: it opens at once with the default agent, and the model list
   * under the message box moves it to any other installed agent before the first message. Terminal mode
   * keeps the dialog, since a terminal agent cannot change once it starts, and so does a computer with
   * no agent installed, where the dialog says what is missing.
   */
  // The agent a first chat starts with, before there is a project to read its defaults from.
  const firstChatDefault = projection
    ? defaultAgent(pickableProviders(projection.providers) ?? [], settings.defaults.provider)
    : undefined;
  const firstChatAgent = firstChatDefault
    ? {
        provider: firstChatDefault.provider,
        name: providerDisplayName(firstChatDefault.provider, projection?.providers),
      }
    : undefined;

  /** Opens a new chat; with `typed`, the text from the empty screen goes out as its first message. */
  const openNewAgent = (project?: ProjectProjection, typed?: string, choice?: StartChoice) => {
    // A project added a moment ago may not be in this render's projection yet.
    const projection = projectionRef.current;
    if (!projection) return;
    const hasProjects = projection.projects.length > 0;
    const selectedProject = projection.projects.find((candidate) => candidate.projectId === selectedProjectId);
    // A new chat is where the person goes next, so the Buddies or Pull requests page steps aside for it.
    setBuddyView(undefined);
    setPullView(undefined);
    machineFrames.back();
    // With no project yet, a chat still opens: its folder tab adds the first project.
    if (!hasProjects) {
      setPaletteOpen(false);
      updateWorkbench((state) => ({ ...state, activeSessionId: undefined, maximizedSessionId: undefined }));
      if (!chatOnly && workStyleOf(settings.defaults) === "terminal") void openProject();
      // The first chat is already on screen; New chat puts the cursor in it.
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".no-project-chat textarea")?.focus());
      return;
    }
    // A new chat opens in the project the person chose, or else the one they worked in last.
    const recent = [...sessionsRef.current]
      .sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""))
      .map((session) => projection.worktrees.find((worktree) => worktree.worktreeId === session.worktreeId)?.projectId)
      .find((projectId) => projectId !== undefined);
    const recentProject = projection.projects.find((candidate) => candidate.projectId === recent);
    const target = project ?? selectedProject ?? recentProject ?? contextProject ?? projection.projects[0];
    const defaults = resolveLaunchDefaults(readAppSettings(), target?.projectId);
    // The empty screen's picker wins over the saved defaults.
    const agent =
      (choice?.provider
        ? projection.providers?.find((entry) => entry.provider === choice.provider && entry.status === "found")
        : undefined) ?? defaultAgent(pickableProviders(projection.providers) ?? [], defaults.provider);
    // New chat is a chat. Someone who chose Terminal or Chat + terminal in Settings, or has no agent installed yet,
    // gets the dialog to pick from, unless they already typed
    // the first message. The dialog with every option is also in the palette as New agent with options.
    if (!target || defaults.mode === "terminal" || (defaults.withTerminal && !typed?.trim()) || !agent) {
      openNewAgentDialog(project);
      return;
    }
    setPaletteOpen(false);
    const accountId = launchAccountId(accounts, agent.provider, choice?.accountId, readAppSettings().accountsOff);
    const sessionId = typed?.trim() ? makeCommandId() : undefined;
    if (sessionId && typed) seedComposerDraft(sessionId, typed, { send: true });
    void submitNewAgent({
      ...(sessionId ? { sessionId } : {}),
      project: target,
      draft: true,
      placement: { kind: "checkout" },
      provider: agent.provider,
      mode: "chat",
      permissionMode: defaults.permissionMode ?? "supervised",
      ...(choice?.provider === agent.provider && choice.model
        ? { model: choice.model }
        : defaults.provider === agent.provider && defaults.model
          ? { model: defaults.model }
          : {}),
      ...(accountId ? { accountId } : {}),
    }).then((failure) => {
      if (failure) showError(failure);
    });
  };

  /**
   * Work on a pull request from the Pull requests page: its head becomes a local branch, a worktree checks it out
   * (or the one that has it already is used), and a chat opens there. The page steps aside for the chat.
   */
  const workOnPullRequest = async (projectId: string, pullRequest: PullRequestInfo): Promise<string | undefined> => {
    const current = projectionRef.current;
    const project = current?.projects.find((entry) => entry.projectId === projectId);
    if (!current || !project) return "This pull request's project is not open.";
    let prepared: { branch: string; worktreePath?: string | undefined };
    try {
      prepared = await pullRequestBranch(
        dispatch,
        projectId,
        pullRequest.number,
        pullRequest.fromFork ? undefined : pullRequest.headRefName,
      );
    } catch (cause) {
      return cause instanceof Error ? cause.message : `#${pullRequest.number} could not be fetched.`;
    }
    const latest = projectionRef.current ?? current;
    const existing = worktreeOnBranch(latest, projectId, prepared.branch);
    if (!existing && prepared.worktreePath) {
      return `${prepared.branch} is checked out in ${prepared.worktreePath}, a folder ZLI does not have open. Switch that folder to another branch, then try again.`;
    }
    if (existing) {
      const session = sessionsRef.current.find((entry) => entry.worktreeId === existing.worktreeId);
      if (session) {
        setPullView(undefined);
        showAgent(session.sessionId);
        return undefined;
      }
    }
    let worktreeId: string;
    if (existing) {
      worktreeId = existing.worktreeId;
    } else {
      const created = await createWorktree(dispatch, project, prepared.branch, "", true);
      if ("error" in created) return created.error;
      worktreeId = created.worktreeId;
    }
    const defaults = resolveLaunchDefaults(readAppSettings(), projectId);
    const agent = defaultAgent(pickableProviders(latest.providers) ?? [], defaults.provider);
    if (!agent) {
      // With no agent to chat with, the worktree is still the work: it opens selected in the sidebar.
      setSelectedWorktreeId(worktreeId);
      setPullView(undefined);
      return undefined;
    }
    const accountId = launchAccountId(accounts, agent.provider, undefined, readAppSettings().accountsOff);
    const failure = await submitNewAgent({
      project,
      draft: true,
      placement: { kind: "existing", worktreeId },
      provider: agent.provider,
      mode: "chat",
      permissionMode: defaults.permissionMode ?? "supervised",
      ...(defaults.provider === agent.provider && defaults.model ? { model: defaults.model } : {}),
      ...(accountId ? { accountId } : {}),
    });
    if (failure) return failure;
    setPullView(undefined);
    return undefined;
  };

  // Without an agent that can run here, the chat still opens with the text and says what is missing.
  openArrivedDraft.current = (worktree, text, picked) => {
    const project = projection?.projects.find((entry) => entry.projectId === worktree.projectId);
    if (!project) return;
    setBuddyView(undefined);
    setPullView(undefined);
    const defaults = resolveLaunchDefaults(readAppSettings(), project.projectId);
    const provider =
      picked?.provider ??
      defaultAgent(pickableProviders(projection?.providers) ?? [], defaults.provider)?.provider ??
      defaults.provider ??
      "claude-code";
    // With the list unreadable, the picked account is sent as it is, and the machine says so if it has no such login.
    const accountId =
      picked?.accountId && !loadedAccounts
        ? picked.accountId
        : launchAccountId(accounts, provider, picked?.accountId, readAppSettings().accountsOff);
    if (picked?.accountId && accountId && accountId !== picked.accountId)
      showError("The account you picked is no longer on this machine. Check the account before you send.");
    const model = picked ? picked.model : defaults.provider === provider ? defaults.model : undefined;
    const sessionId = makeCommandId();
    seedComposerDraft(sessionId, text);
    void submitNewAgent({
      sessionId,
      project,
      draft: true,
      placement: { kind: "existing", worktreeId: worktree.worktreeId },
      provider,
      mode: "chat",
      permissionMode: picked?.permissionMode ?? defaults.permissionMode ?? "supervised",
      ...(model ? { model } : {}),
      ...(accountId ? { accountId } : {}),
    }).then((failure) => {
      if (failure) showError(failure);
    });
  };

  /** The system folder picker, for the first chat's folder tab. */
  const pickChatFolder = async (): Promise<ChatFolder | undefined> => {
    if (!bridge) {
      showError("The desktop bridge is unavailable. Start ZLI from Electron.");
      return undefined;
    }
    if (isRemoteMachine(bridge)) {
      setRemoteFolderRequest((count) => count + 1);
      return undefined;
    }
    const path = await bridge.dialog.openProject();
    if (!path) return undefined;
    return { path, name: path.split(/[/]/u).filter(Boolean).at(-1) ?? path };
  };

  /**
   * A folder in a chat's project menu, a recent one or else "Open a folder…": adds it as a project, so the
   * chat can move there.
   */
  const addChatFolder = async (path?: string): Promise<string | undefined> => {
    const folder = path ?? (await pickChatFolder())?.path;
    if (!folder) return undefined;
    const added = await registerProjectPath(folder);
    if ("error" in added) {
      if (!added.late) showError(added.error);
      return undefined;
    }
    return added.project.projectId;
  };

  /**
   * The first chat, before any project: adds its folder as a project and opens a draft chat there, with the
   * full message box (every agent and model, attachments) and whatever was typed so far already in it.
   */
  const openFirstChat = async (folder: ChatFolder, typed: string): Promise<boolean> => {
    const added = await registerProjectPath(folder.path);
    if ("error" in added) {
      if (!added.late) showError(added.error);
      return false;
    }
    const current = projectionRef.current;
    const defaults = resolveLaunchDefaults(readAppSettings(), added.project.projectId);
    const agent = current ? defaultAgent(pickableProviders(current.providers) ?? [], defaults.provider) : undefined;
    if (!agent) {
      showAddedProject(added.project, { startAgent: true, existing: added.existing });
      return true;
    }
    const accountId = launchAccountId(accounts, agent.provider, undefined, readAppSettings().accountsOff);
    const sessionId = makeCommandId();
    seedComposerDraft(sessionId, typed);
    const failure = await submitNewAgent({
      sessionId,
      project: added.project,
      placement: { kind: "checkout" },
      provider: agent.provider,
      mode: "chat",
      permissionMode: defaults.permissionMode ?? "supervised",
      ...(defaults.provider === agent.provider && defaults.model ? { model: defaults.model } : {}),
      ...(accountId ? { accountId } : {}),
      draft: true,
    });
    if (failure) {
      seedComposerDraft(sessionId, "");
      showError(failure);
      return false;
    }
    setSelectedProjectId(added.project.projectId);
    return true;
  };

  const submitHandoff = async (from: AgentSession, request: HandoffRequest): Promise<string | undefined> => {
    const worktree = findWorktree(from.worktreeId);
    if (worktree?.status !== "ready") return "The worktree for this agent is gone.";
    const thread = from.thread;
    const continues = request.stopCurrent && request.mode === "chat" ? thread?.threadId : undefined;
    const startedBy = sessionStartedBy(from);
    const name = thread?.name;
    if (request.stopCurrent) {
      await stopSession(from);
      // The stopped agent lets go of its name first, so the one that carries the work on can keep it:
      // its parent and the person still reach it by that name.
      if (thread && name !== undefined && thread.status !== "stopped") {
        await send({ type: "thread.rename", threadId: thread.threadId, name: null });
      }
    }
    // The same agent keeps the same login; another agent gets its own default.
    const accountId = launchAccountId(
      accounts,
      request.provider,
      request.provider === from.provider ? sessionAccountId(from) : undefined,
      readAppSettings().accountsOff,
    );
    const launch: PendingLaunch = {
      sessionId: makeCommandId(),
      worktreeId: worktree.worktreeId,
      provider: request.provider,
      mode: request.mode,
      permissionMode: from.thread?.permissionMode ?? from.terminal?.agent?.permissionMode ?? "supervised",
      ...(accountId ? { accountId } : {}),
      ...(request.stopCurrent && name !== undefined ? { name } : {}),
      ...(continues ? { continues } : {}),
      ...(startedBy ? { startedBy } : {}),
      prompt: request.message.text,
      promptFile: request.message.transcript,
      createdAt: new Date().toISOString(),
    };
    updateWorkbench((state) => ({
      ...state,
      pending: [...state.pending, launch],
      closed:
        request.stopCurrent && !state.closed.includes(from.sessionId)
          ? [...state.closed, from.sessionId]
          : state.closed,
      activeSessionId: launch.sessionId,
      ...(state.maximizedSessionId ? { maximizedSessionId: launch.sessionId } : {}),
    }));
    setHandoffRequest(undefined);
    return undefined;
  };
  /** Starts one agent per run, each in a new worktree that copies the files the runs start from. */
  const startRuns = async (
    source: AgentSession,
    request: StartRunsRequest,
    { quiet = false }: { quiet?: boolean } = {},
  ): Promise<string | undefined> => {
    const sourceWorktree = findWorktree(source.worktreeId);
    const project = projection?.projects.find((entry) => entry.projectId === sourceWorktree?.projectId);
    if (!projection || !sourceWorktree || !project) return "The worktree for this agent is gone.";
    const plan = planRuns(
      sourceWorktree.branch,
      request.runs,
      projection.worktrees.map((worktree) => worktree.branch),
    );
    const baseRef = sourceWorktree.branch === "HEAD" ? "" : sourceWorktree.branch;
    const created: string[] = [];
    for (const run of plan) {
      const result = await createWorktree(dispatch, project, run.branch, baseRef);
      if ("error" in result) {
        await Promise.all(created.map((worktreeId) => send({ type: "worktree.cancel", worktreeId })));
        return result.error;
      }
      created.push(result.worktreeId);
    }
    const createdAt = new Date().toISOString();
    const launches: PendingLaunch[] = plan.map((run, index): PendingLaunch => {
      const accountId = launchAccountId(
        accounts,
        run.agent.provider,
        run.agent.provider === source.provider ? sessionAccountId(source) : undefined,
        readAppSettings().accountsOff,
      );
      return {
        sessionId: makeCommandId(),
        worktreeId: created[index] ?? "",
        provider: run.agent.provider,
        mode: "chat",
        permissionMode: request.permissionMode,
        ...(run.agent.model ? { model: run.agent.model } : {}),
        ...(accountId ? { accountId } : {}),
        prompt: runPrompt(request.prompt, run.agent.approach),
        fork: request.from,
        createdAt,
      };
    });
    const approaches = Object.fromEntries(
      launches.flatMap((launch, index) => {
        const approach = plan[index]?.agent.approach;
        return approach ? [[launch.sessionId, approach]] : [];
      }),
    );
    const group: RunGroup = {
      groupId: makeCommandId(),
      sourceSessionId: source.sessionId,
      label: sourceWorktree.branch === "HEAD" ? "this chat" : sourceWorktree.branch,
      prompt: request.prompt,
      sessionIds: launches.map((launch) => launch.sessionId),
      ...(Object.keys(approaches).length > 0 ? { approaches } : {}),
      createdAt,
    };
    updateWorkbench((state) => ({
      ...state,
      pending: [...state.pending, ...launches],
      groups: [...state.groups, group],
      ...(quiet
        ? {}
        : { activeSessionId: launches[0]?.sessionId ?? state.activeSessionId, maximizedSessionId: undefined }),
    }));
    return undefined;
  };

  /** The newest best-of group started from this chat, for the live lanes at the top of the chat. */
  const runsCardFor = (sessionId: string) => {
    const group = workbench.groups.filter((entry) => entry.sourceSessionId === sessionId).at(-1);
    if (!group) return undefined;
    return { group, sessions, onOpenRun: focusSession, onCompare: () => setCompareGroupId(group.groupId) };
  };

  const saveVerdict = (groupId: string, verdict: RunVerdict) =>
    updateWorkbench((state) => ({
      ...state,
      groups: state.groups.map((entry) => (entry.groupId === groupId ? { ...entry, verdict } : entry)),
    }));

  /** Remembers which run was kept, so the next Best of N can say how often each agent was. */
  const recordKept = (group: RunGroup, kept: AgentSession) => {
    const projectId = findWorktree(kept.worktreeId)?.projectId;
    const members = group.sessionIds.flatMap((id) => sessionsRef.current.find((entry) => entry.sessionId === id) ?? []);
    const position = members.findIndex((entry) => entry.sessionId === kept.sessionId);
    if (!projectId || position < 0) return;
    recordRunResult({
      projectId,
      kept: position,
      runs: members.map(({ sessionId, provider, thread }) => {
        const approach = group.approaches?.[sessionId];
        return { provider, ...(thread?.model ? { model: thread.model } : {}), ...(approach ? { approach } : {}) };
      }),
    });
  };

  /** Answers what could not be done. `quiet` leaves the window on the chat it shows. */
  const keepRun = async (
    group: RunGroup,
    kept: AgentSession,
    parts: KeepParts = [],
    { quiet = false }: { quiet?: boolean } = {},
  ): Promise<string | undefined> => {
    setKeepRequest((open) => (open?.group.groupId === group.groupId ? undefined : open));
    // Files from the other runs go in first; if a copy fails, nothing is deleted and Compare stays open.
    for (const part of parts) {
      try {
        await copyFilesFrom(dispatch, kept.worktreeId, part.from.worktreeId, part.paths);
      } catch (cause) {
        const problem = cause instanceof Error ? cause.message : "The files could not be copied. Nothing was deleted.";
        showError(problem);
        return problem;
      }
    }
    setCompareGroupId((open) => (open === group.groupId ? undefined : open));
    const current = projectionRef.current;
    if (!current) return "The runtime is not connected.";
    recordKept(group, kept);
    updateWorkbench((state) => ({ ...state, groups: state.groups.filter((entry) => entry.groupId !== group.groupId) }));
    if (!quiet) focusSession(kept);
    const discarded = keepRunCleanup(current, sessionsRef.current, group, kept.sessionId);
    // Previews and checks still running in a discarded folder would keep Windows from deleting it.
    const removed = new Set(discarded.flatMap(({ worktree }) => (worktree ? [worktree.worktreeId] : [])));
    const running = () =>
      (projectionRef.current?.terminals ?? []).filter(
        (terminal) =>
          terminal.kind !== "agent" &&
          removed.has(terminal.worktreeId) &&
          (terminal.status === "running" || terminal.status === "starting"),
      );
    await Promise.all(running().map(({ terminalId }) => send({ type: "terminal.stop", terminalId })));
    const deadline = Date.now() + 8000;
    while (running().length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    const deleted = await Promise.all(
      discarded.map(({ session, worktree }) => deleteSession(session, worktree !== undefined, true)),
    );
    return deleted.every(Boolean)
      ? undefined
      : "The run was kept, but not every other run could be deleted. Check them on the computer.";
  };
  usePhoneRuns(
    runtimeStore,
    {
      groups: workbench.groups,
      sessions,
      launching: runsLaunching(workbench.groups, workbench.pending, workbench.firstMessages),
    },
    {
      start: (source, { prompt, runs }) =>
        startRuns(
          source,
          {
            prompt,
            runs,
            from: { kind: "worktree", worktreeId: source.worktreeId },
            permissionMode: source.thread?.permissionMode ?? "supervised",
          },
          { quiet: true },
        ),
      keep: (group, kept) => keepRun(group, kept, [], { quiet: true }),
    },
  );

  const moveApi = bridge?.machine?.move;
  const askMove = (session: AgentSession) => {
    const from = bridge?.machine?.current().machineId;
    if (!session.thread || !from) return;
    setPaletteOpen(false);
    setMoveRequest({
      threadId: session.thread.threadId,
      from,
      title: sessionTitle(session, projection?.messages, projection?.providers),
    });
  };

  const handoffTarget = (session: AgentSession | undefined) =>
    session?.mode === "chat" &&
    canHandOff(session, projection?.messages) &&
    findWorktree(session.worktreeId)?.status === "ready"
      ? session
      : undefined;

  const send = async (command: Record<string, unknown>): Promise<boolean> => {
    try {
      const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
      if (response?.accepted === false) {
        showError(response.error.message);
        return false;
      }
      return response !== undefined;
    } catch (cause) {
      showError(cause instanceof Error ? cause.message : "The command failed.");
      return false;
    }
  };

  const stopSession = async (session: AgentSession): Promise<void> => {
    await Promise.all(sessionStopCommands(session).map((command) => send(command)));
  };

  const closeTile = (session: AgentSession) => {
    if (sessionStopCommands(session).length > 0) setCloseRequest(session);
    else closeTileNow(session);
  };

  /** Resolves once the session runs nothing, or after the timeout. */
  const waitUntilStopped = async (sessionId: string, timeoutMs = 8000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const current = projectionRef.current;
      const live = current ? deriveSessions(current).find((candidate) => candidate.sessionId === sessionId) : undefined;
      if (!live || sessionStopCommands(live).length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  const renameSession = async (session: AgentSession, name: string | null): Promise<string | undefined> => {
    const command = sessionRenameCommand(session, name);
    if (!command) return "This agent has not started yet. Try again once it is running.";
    try {
      const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
      if (!response) return "The runtime is not connected.";
      if (response.accepted === false) return response.error.message;
    } catch (cause) {
      return cause instanceof Error ? cause.message : "The name could not be saved.";
    }
    setRenameRequestId(undefined);
    return undefined;
  };

  /** False when the chat or its worktree could not be deleted. */
  const deleteSession = async (
    session: AgentSession,
    removeWorktree: boolean,
    deleteBranch = false,
  ): Promise<boolean> => {
    setNotice(undefined);
    const worktree = removeWorktree ? findWorktree(session.worktreeId) : undefined;
    // Windows keeps a folder locked while a process runs inside it, so the agent must exit before git removes it.
    if (worktree && sessionStopCommands(session).length > 0) {
      await stopSession(session);
      await waitUntilStopped(session.sessionId);
    }
    if (session.terminal || session.thread) {
      const deleted = await send({ type: "session.delete", sessionId: session.sessionId });
      if (!deleted) return false;
    }
    const wasOpen = activeSessionIdRef.current === session.sessionId;
    const projectWorktrees = projectionRef.current?.worktrees ?? [];
    const next = wasOpen ? chatAfterDelete(sessionsRef.current, session.sessionId, projectWorktrees) : undefined;
    updateWorkbench((state) => forgetSession(state, session.sessionId));
    // Deleting the open chat opens its neighbour in the project, or the project itself when it was the only one.
    if (next) focusSession(next);
    else if (wasOpen) {
      const projectId = projectWorktrees.find((entry) => entry.worktreeId === session.worktreeId)?.projectId;
      if (projectId) setSelectedProjectId(projectId);
    }
    if (!worktree) return true;
    if (worktree.status !== "ready" && worktree.status !== "failed") {
      return send({ type: "worktree.cancel", worktreeId: worktree.worktreeId });
    }
    // The person confirmed that uncommitted changes in the folder are lost.
    const removed = await send({
      type: "worktree.remove",
      worktreeId: worktree.worktreeId,
      force: true,
      ...(deleteBranch ? { deleteBranch: true } : {}),
    });
    if (removed && worktree.worktreeId === selectedWorktreeId) setSelectedWorktreeId(undefined);
    return removed;
  };

  const renameProject = async (projectId: string, name: string) => {
    const response = await dispatch({
      protocolVersion: 1,
      commandId: makeCommandId(),
      command: { type: "project.rename", projectId, name },
    });
    if (response?.accepted === false) showError(response.error.message);
  };

  /** Removes a project from ZLI. Its folder, and the folders of its worktrees, stay on disk. */
  const removeProject = async (projectId: string): Promise<string | undefined> => {
    const current = projectionRef.current;
    if (!current) return "The runtime is not connected.";
    const request = async (command: Record<string, unknown>): Promise<string | undefined> => {
      try {
        const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
        if (!response) return "The runtime is not connected.";
        return response.accepted === false ? response.error.message : undefined;
      } catch (cause) {
        return cause instanceof Error ? cause.message : "The command failed.";
      }
    };
    const worktreeIds = new Set<string>(
      current.worktrees.filter((worktree) => worktree.projectId === projectId).map((worktree) => worktree.worktreeId),
    );
    const isRunning = (state: RuntimeProjection) =>
      state.terminals.some(
        (terminal) =>
          worktreeIds.has(terminal.worktreeId) && (terminal.status === "running" || terminal.status === "starting"),
      ) || state.threads.some((thread) => worktreeIds.has(thread.worktreeId) && threadOccupiesWorktree(thread.status));
    const inProject = deriveSessions(current, workbench.pending).filter((session) =>
      worktreeIds.has(session.worktreeId),
    );
    const shells = current.terminals.filter(
      (terminal) =>
        terminal.kind !== "agent" &&
        worktreeIds.has(terminal.worktreeId) &&
        (terminal.status === "running" || terminal.status === "starting"),
    );
    const stops = [
      ...inProject.flatMap((session) => sessionStopCommands(session)),
      ...shells.map((terminal) => ({ type: "terminal.stop", terminalId: terminal.terminalId })),
    ];
    if (stops.length > 0) {
      await Promise.all(stops.map((command) => request(command)));
      await waitForProjection((state) => (isRunning(state) ? undefined : true));
    }
    for (const session of inProject) {
      if (!session.terminal && !session.thread) continue;
      const problem = await request({ type: "session.delete", sessionId: session.sessionId });
      if (problem) return problem;
    }
    updateWorkbench((state) => inProject.reduce((next, session) => forgetSession(next, session.sessionId), state));
    const problem = await request({ type: "project.archive", projectId });
    if (problem) return problem;
    updateAppSettings((settingsNow) => {
      const { [projectId]: _removed, ...projects } = settingsNow.projects;
      return { ...settingsNow, projects };
    });
    if (selectedWorktreeId && worktreeIds.has(selectedWorktreeId)) setSelectedWorktreeId(undefined);
    return undefined;
  };

  const closeTileNow = (session: AgentSession) =>
    updateWorkbench((state) => ({
      ...state,
      pending:
        session.terminal || session.thread
          ? state.pending
          : state.pending.filter((entry) => entry.sessionId !== session.sessionId),
      closed: session.terminal || session.thread ? [...state.closed, session.sessionId] : state.closed,
      ...(state.maximizedSessionId === session.sessionId ? { maximizedSessionId: undefined } : {}),
      ...(state.activeSessionId === session.sessionId ? { activeSessionId: undefined } : {}),
    }));

  const retryPending = (session: AgentSession) => {
    const worktree = findWorktree(session.worktreeId);
    if (worktree?.status === "failed") void worktreeAction(worktree, "retry");
    launching.current.delete(session.sessionId);
    updateWorkbench((state) => ({
      ...state,
      pending: state.pending.map((entry) => {
        if (entry.sessionId !== session.sessionId) return entry;
        const { errorMessage: _error, started: _started, ...rest } = entry;
        return rest;
      }),
    }));
  };

  /** Runs the agent's sign-in in a tile, in the worktree in focus, so the person can finish it there. */
  const signInAccount = async (account: Account): Promise<string | undefined> => {
    const worktree = contextWorktree?.status === "ready" ? contextWorktree : undefined;
    if (!projection || !worktree) return "Add a project first. Sign in runs in a terminal in one of its folders.";
    const sessionId = makeCommandId();
    const failure = await startAccountSignIn(dispatch, projection, {
      provider: account.provider,
      accountId: account.id,
      sessionId,
      worktreeId: worktree.worktreeId,
      cwd: worktree.path,
    });
    if (failure) return failure;
    setSettingsSection(undefined);
    setSelectedWorktreeId(worktree.worktreeId);
    updateWorkbench((state) => ({ ...state, activeSessionId: sessionId, maximizedSessionId: undefined }));
    return undefined;
  };

  /** Terminals running an agent install; when one ends, ZLI looks for agents again so the new one shows. */
  const installTerminals = useRef(new Set<string>());
  useEffect(() => {
    const pending = installTerminals.current;
    if (pending.size === 0 || !projection) return;
    for (const terminal of projection.terminals) {
      if (!pending.has(terminal.terminalId) || (terminal.status !== "exited" && terminal.status !== "failed")) continue;
      pending.delete(terminal.terminalId);
      if (terminal.status === "exited") void discoverProviders(dispatch);
    }
  }, [projection, dispatch]);

  /** Runs an install command in a tile, in the worktree in focus, so the person sees it and can stop it. */
  const installAgent: RunInstall = async (provider, command, purpose = "install") => {
    const worktree = contextWorktree?.status === "ready" ? contextWorktree : undefined;
    if (!projection || !worktree) {
      return purpose === "sign-in"
        ? "Open a project first. The sign-in runs in a terminal in one of its folders."
        : "Add a project first. The install runs in a terminal in one of its folders.";
    }
    const sessionId = makeCommandId();
    const name = providerDisplayName(provider, projection.providers);
    const terminal = installTerminalCommand({
      command,
      title: purpose === "sign-in" ? `Sign in to ${name}` : `Install ${name}`,
      worktreeId: worktree.worktreeId,
      cwd: worktree.path,
      sessionId,
    });
    try {
      const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command: terminal });
      if (response?.accepted === false) return response.error.message;
    } catch (cause) {
      return cause instanceof Error ? cause.message : "The install could not start.";
    }
    installTerminals.current.add(terminal.terminalId);
    setSettingsSection(undefined);
    setNewAgentProject(undefined);
    setSelectedWorktreeId(worktree.worktreeId);
    updateWorkbench((state) => ({ ...state, activeSessionId: sessionId, maximizedSessionId: undefined }));
    return undefined;
  };

  /** Claude Code terminals opened to use a free reset; when one ends, the limits are read again. */
  const resetTerminals = useRef(new Set<string>());
  useEffect(() => {
    const pending = resetTerminals.current;
    if (pending.size === 0 || !projection) return;
    for (const terminal of projection.terminals) {
      if (!pending.has(terminal.terminalId) || (terminal.status !== "exited" && terminal.status !== "failed")) continue;
      pending.delete(terminal.terminalId);
      void reloadPlanLimits(dispatch);
    }
  }, [projection, dispatch]);

  /** Runs Claude Code's own /limit-reset in a tile, in the worktree in focus. */
  const resetClaude = async (accountId: string): Promise<string | undefined> => {
    const worktree = contextWorktree?.status === "ready" ? contextWorktree : undefined;
    if (!worktree) return "Open a project first. Claude Code runs in a terminal in one of its folders.";
    const sessionId = makeCommandId();
    const terminalId = makeCommandId();
    const failure = await startClaudeReset(dispatch, {
      accountId,
      terminalId,
      sessionId,
      worktreeId: worktree.worktreeId,
      cwd: worktree.path,
    });
    if (failure) return failure;
    resetTerminals.current.add(terminalId);
    setSettingsSection(undefined);
    setSelectedWorktreeId(worktree.worktreeId);
    updateWorkbench((state) => ({ ...state, activeSessionId: sessionId, maximizedSessionId: undefined }));
    return undefined;
  };

  const startInSession = (session: AgentSession, mode: SessionMode): Promise<string | undefined> => {
    const worktree = findWorktree(session.worktreeId);
    if (!projection || !worktree) return Promise.resolve("The worktree for this agent is gone.");
    if (worktree.status !== "ready") return Promise.resolve("The worktree is not ready yet.");
    if (!isSelectableProvider(session.provider)) return Promise.resolve("This agent is not supported.");
    const model = session.thread?.model ?? session.terminal?.agent?.model;
    const accountId = sessionAccountId(session);
    const provider = session.provider;
    // Restarting a session that ended carries its conversation and its parent link on, so a sub-agent
    // that comes back still reports to the agent that started it.
    const continues = session.threads?.at(-1)?.threadId;
    const startedBy = sessionStartedBy(session);
    const started = ensureTrusted(worktree.projectId).then((trusted) =>
      trusted
        ? startSessionAgent(dispatch, projection, {
            provider,
            mode,
            permissionMode: savedPermission(
              provider,
              session.thread?.permissionMode ?? session.terminal?.agent?.permissionMode,
            ),
            ...(model ? { model } : {}),
            ...(accountId ? { accountId } : {}),
            ...(continues ? { continues } : {}),
            ...(startedBy ? { startedBy } : {}),
            sessionId: session.sessionId,
            worktreeId: worktree.worktreeId,
            cwd: worktree.path,
          })
        : AGENTS_NOT_TRUSTED,
    );
    // A chat started while an earlier one is on screen is the newest, so the tile shows it instead.
    return started.then((failure) => {
      if (!failure && mode === "chat") {
        updateWorkbench((state) => {
          if (!state.chats[session.sessionId]) return state;
          const { [session.sessionId]: _shown, ...chats } = state.chats;
          return { ...state, chats };
        });
      }
      return failure;
    });
  };

  const newChatTarget = (session: AgentSession | undefined) =>
    session?.mode === "chat" &&
    session.thread &&
    isSelectableProvider(session.provider) &&
    findWorktree(session.worktreeId)?.status === "ready"
      ? session
      : undefined;

  /**
   * Opens a separate chat on the same branch with the same agent. With `withContext`, its first message
   * carries the end of this chat. The old chat is left as it is, with its history, and stays in the sidebar.
   */
  const newChatOnBranch = async (session: AgentSession, withContext: boolean): Promise<string | undefined> => {
    const current = projectionRef.current;
    const worktree = findWorktree(session.worktreeId);
    if (!current || !worktree) return "The worktree for this agent is gone.";
    if (worktree.status !== "ready") return "The worktree is not ready yet.";
    const thread = session.thread;
    if (!thread || !isSelectableProvider(session.provider)) return "This chat cannot be continued.";
    const message = withContext
      ? recentContextMessage({
          title: sessionTitle(session, current.messages, current.providers),
          name: providerDisplayName(session.provider, current.providers),
          branch: worktree.branch,
          messages: (current.messages ?? []).filter((entry) =>
            conversationThreads(thread, session.threads).some((link) => link.threadId === entry.threadId),
          ),
        })
      : undefined;
    const accountId = launchAccountId(
      accounts,
      session.provider,
      sessionAccountId(session),
      readAppSettings().accountsOff,
    );
    const launch: PendingLaunch = {
      sessionId: makeCommandId(),
      worktreeId: worktree.worktreeId,
      provider: session.provider,
      mode: "chat",
      permissionMode: thread.permissionMode ?? "supervised",
      ...(thread.model ? { model: thread.model } : {}),
      ...(accountId ? { accountId } : {}),
      ...(message ? { prompt: message.text, promptFile: message.transcript } : { draft: true }),
      createdAt: new Date().toISOString(),
    };
    updateWorkbench((state) => ({
      ...state,
      pending: [...state.pending, launch],
      activeSessionId: launch.sessionId,
      ...(state.maximizedSessionId ? { maximizedSessionId: launch.sessionId } : {}),
    }));
    return undefined;
  };

  /**
   * Moves a chat to another agent or model, in the same tile and worktree, and keeps it one conversation.
   * The new agent's thread carries on the old one: the chat shows both, and the person's next message
   * takes the conversation so far to the new agent. Nothing is sent before then. A thread nobody wrote in
   * is skipped, so trying a few agents in a row leaves no empty stretches. The pick becomes the default for
   * the next new chat, the way the model list remembers it.
   */
  const switchChatAgent = async (
    session: AgentSession,
    provider: string,
    model: string | undefined,
    pickedAccount?: string,
  ): Promise<string | undefined> => {
    const current = projectionRef.current;
    const worktree = findWorktree(session.worktreeId);
    if (!current || !worktree) return "The worktree for this agent is gone.";
    if (worktree.status !== "ready") return "The worktree is not ready yet.";
    if (!isSelectableProvider(provider)) return "This agent is not supported.";
    const thread = session.thread;
    const said = thread
      ? Boolean(thread.startedBy || thread.usageLimit || canHandOff({ thread }, current.messages))
      : false;
    const accountId =
      provider === thread?.provider && !pickedAccount
        ? thread.accountId
        : launchAccountId(accounts, provider, pickedAccount, readAppSettings().accountsOff);
    if (pickedAccount && accountId !== pickedAccount)
      return "That account is no longer available. Choose another account.";
    if (
      thread &&
      current.activities?.some(
        (step) => step.threadId === thread.threadId && step.subAgent && step.status === "running",
      )
    )
      return "Wait for native tasks to finish before switching.";
    const continues = thread ? (said ? thread.threadId : thread.continues) : undefined;
    if (thread && thread.status !== "stopped" && thread.status !== "failed") {
      if (!(await send({ type: "thread.stop", threadId: thread.threadId })))
        return "The current chat could not be stopped.";
    }
    // The chat keeps the name the person gave it. The old agent is only asked to stop, so it still holds the
    // name until it has; it lets go first, or the new agent would be refused for taking a name in use.
    const name = thread?.name;
    const handsOver = thread && name !== undefined && thread.status !== "stopped";
    if (handsOver) await send({ type: "thread.rename", threadId: thread.threadId, name: null });
    // A sub-agent switched to another model, account, or provider stays its parent's sub-agent.
    const startedBy = sessionStartedBy(session);
    const failure = await startSessionAgent(dispatch, current, {
      provider,
      mode: "chat",
      // The same agent keeps the level it had, even one it lacks, and says so. Another agent starts a new chat.
      permissionMode:
        provider === session.provider
          ? (thread?.permissionMode ?? "supervised")
          : startingPermission(provider, thread?.permissionMode ?? "supervised"),
      ...(name !== undefined ? { name } : {}),
      ...(model ? { model } : {}),
      ...(accountId ? { accountId } : {}),
      ...(continues ? { continues } : {}),
      ...(startedBy ? { startedBy } : {}),
      sessionId: session.sessionId,
      worktreeId: worktree.worktreeId,
      cwd: worktree.path,
    });
    if (failure) {
      if (handsOver) await send({ type: "thread.rename", threadId: thread.threadId, name });
      return failure;
    }
    updateWorkbench((state) => {
      const { [session.sessionId]: _shown, ...chats } = state.chats;
      return { ...state, chats };
    });
    updateAppSettings((settings) => {
      const { model: _previous, ...defaults } = settings.defaults;
      return { ...settings, defaults: { ...defaults, provider, ...(model ? { model } : {}) } };
    });
    return undefined;
  };

  /**
   * Moves a chat that has not started to another folder, worktree, or branch. The agent's working folder is
   * fixed once it starts, so the empty chat is removed and the same agent opens a new one in the new place.
   */
  /**
   * Brings another agent into a chat. It talks in that chat, so it gets no tile of its own until the person
   * opens it. To ask, it starts read-only in the chat's worktree, beside the chat's own agent. To work, it gets
   * its own worktree on a new branch copied from the chat's branch, files and all.
   */
  const bringIntoChat = async (
    session: AgentSession,
    request: GuestRequest,
  ): Promise<{ threadId: string } | { error: string }> => {
    const current = projectionRef.current;
    const host = session.thread;
    const worktree = findWorktree(session.worktreeId);
    if (!current || !host || !worktree) return { error: "The worktree for this chat is gone." };
    if (worktree.status !== "ready") return { error: "The worktree is not ready yet." };
    const provider = request.provider;
    if (!isSelectableProvider(provider)) return { error: "This agent is not supported." };
    const mode = request.mode ?? "ask";
    let place: { worktreeId: string; path: string } = { worktreeId: worktree.worktreeId, path: worktree.path };
    if (mode === "work") {
      const copy = await createGuestWorktree(worktree, request.name);
      if ("error" in copy) return copy;
      place = copy;
    }
    const sessionId = makeCommandId();
    const threadId = makeCommandId();
    updateWorkbench((state) => ({ ...state, closed: [...state.closed, sessionId] }));
    const accountId = launchAccountId(accounts, provider, undefined, readAppSettings().accountsOff);
    const failure = await startSessionAgent(dispatch, projectionRef.current ?? current, {
      provider,
      mode: "chat",
      permissionMode: startingPermission(provider, guestPermission(mode, request.permissionMode, host.permissionMode)),
      ...(request.model ? { model: request.model } : {}),
      ...(accountId ? { accountId } : {}),
      name: request.name,
      joins: host.threadId,
      startedBy: host.threadId,
      sessionId,
      threadId,
      worktreeId: place.worktreeId,
      cwd: place.path,
    });
    if (failure) {
      updateWorkbench((state) => ({ ...state, closed: state.closed.filter((id) => id !== sessionId) }));
      if (mode === "work") void send(guestDiscardCommand(place.worktreeId));
      return { error: failure };
    }
    return { threadId };
  };

  /**
   * A Work agent's own worktree: a new branch named after the chat's branch and the agent, made from the chat's
   * branch, with the chat's uncommitted files copied in. Resolves once the worktree is ready.
   */
  const createGuestWorktree = async (
    from: WorktreeProjection,
    name: string,
  ): Promise<{ worktreeId: string; path: string } | { error: string }> => {
    const current = projectionRef.current;
    const project = current?.projects.find((entry) => entry.projectId === from.projectId);
    if (!current || !project) return { error: "The project for this chat is gone." };
    if (project.git === false) return { error: "This folder has no Git, so an agent can't work on a copy of it." };
    if (from.branch === "HEAD") return { error: "Switch this chat to a branch before an agent works on a copy." };
    const branch = guestBranchName(
      from.branch,
      name,
      current.worktrees.map((entry) => entry.branch),
    );
    const created = await createWorktree(dispatch, project, branch, from.branch);
    if ("error" in created) return created;
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const made = projectionRef.current?.worktrees.find((entry) => entry.worktreeId === created.worktreeId);
      if (made?.status === "ready") {
        try {
          await forkWorktree(dispatch, made.worktreeId, { kind: "worktree", worktreeId: from.worktreeId });
        } catch (cause) {
          void send(guestDiscardCommand(made.worktreeId));
          return { error: cause instanceof Error ? cause.message : "The files could not be copied into the copy." };
        }
        return { worktreeId: made.worktreeId, path: made.path };
      }
      if (made && (made.status === "failed" || made.status === "cancelled" || made.status === "cancelling")) {
        return { error: made.errorMessage ?? "The copy could not be created." };
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    void send({ type: "worktree.cancel", worktreeId: created.worktreeId });
    return { error: "The copy took too long to create." };
  };

  /** Lets a Work agent go: stops it, then removes its worktree and branch. */
  const discardGuest = async (threadId: string): Promise<void> => {
    const current = projectionRef.current;
    const guest = current?.threads.find((entry) => entry.threadId === threadId);
    if (!current || !guest) return;
    // Only a copy goes: an agent that joined in the chat's own folder never takes that folder with it.
    const host = current.threads.find((entry) => entry.threadId === guest.joins);
    if (!host || host.worktreeId === guest.worktreeId) return;
    const owner = deriveSessions(current).find(
      (candidate) =>
        candidate.thread?.threadId === threadId || candidate.threads?.some((entry) => entry.threadId === threadId),
    );
    if (owner) {
      await deleteSession(owner, true, true);
      return;
    }
    await send({ type: "thread.stop", threadId });
    await send(guestDiscardCommand(guest.worktreeId));
  };

  /**
   * Takes an agent the person brought in out of its chat: deletes its session, which stops it, and for an
   * agent that worked on a copy removes that worktree and branch too. The chat's own folder is never touched.
   */
  const removeGuest = async (threadId: string): Promise<void> => {
    const current = projectionRef.current;
    if (!current) return;
    const guest = current.threads.find((entry) => entry.threadId === threadId);
    if (!guest) {
      // A sub-agent in a terminal: its session goes, and its folder stays.
      const terminal = deriveSessions(current).find((candidate) => candidate.terminal?.terminalId === threadId);
      if (terminal) await deleteSession(terminal, false, false);
      return;
    }
    const host = current.threads.find((entry) => entry.threadId === guest.joins);
    const ownCopy = host !== undefined && host.worktreeId !== guest.worktreeId;
    const owner = deriveSessions(current).find(
      (candidate) =>
        candidate.thread?.threadId === threadId || candidate.threads?.some((entry) => entry.threadId === threadId),
    );
    if (owner) {
      await deleteSession(owner, ownCopy, ownCopy);
      return;
    }
    await send({ type: "thread.stop", threadId });
    if (ownCopy) await send(guestDiscardCommand(guest.worktreeId));
  };

  /** A new chat in the same folder that carries this conversation up to the reply it branched at. */
  const branchChat = (session: AgentSession, branch: ChatBranch) => {
    const worktree = findWorktree(session.worktreeId);
    const project = projection?.projects.find((candidate) => candidate.projectId === worktree?.projectId);
    if (!worktree || !project || !isSelectableProvider(session.provider)) return;
    const sessionId = makeCommandId();
    saveChatBranch(sessionId, branch);
    const accountId = launchAccountId(accounts, session.provider, undefined, readAppSettings().accountsOff);
    void submitNewAgent({
      project,
      draft: true,
      sessionId,
      placement: { kind: "existing", worktreeId: worktree.worktreeId },
      provider: session.provider,
      mode: "chat",
      permissionMode: session.thread?.permissionMode ?? "supervised",
      ...(session.thread?.model ? { model: session.thread.model } : {}),
      ...(accountId ? { accountId } : {}),
    }).then((failure) => {
      if (failure) showError(failure);
    });
  };

  /** A follow-up the agent suggested, started as its own chat in the same project with the task typed. */
  const newChatWithPrompt = (session: AgentSession, text: string) => {
    const worktree = findWorktree(session.worktreeId);
    const project = projection?.projects.find((candidate) => candidate.projectId === worktree?.projectId);
    if (!project || !isSelectableProvider(session.provider)) return;
    const accountId = launchAccountId(accounts, session.provider, undefined, readAppSettings().accountsOff);
    const defaults = resolveLaunchDefaults(readAppSettings(), project.projectId);
    void submitNewAgent({
      project,
      prompt: text,
      placement: { kind: "checkout" },
      provider: session.provider,
      mode: "chat",
      permissionMode: defaults.permissionMode ?? session.thread?.permissionMode ?? "supervised",
      ...(accountId ? { accountId } : {}),
    }).then((failure) => {
      if (failure) showError(failure);
    });
  };

  /**
   * A side question: a short read-only chat in the same folder that reads the conversation it is asked about.
   * It stays off the board and the sidebar; the chat that asked shows it in its side panel.
   */
  /**
   * Starts a side chat: a fork of the session's chat on the same worktree. The server copies the chat's own agent
   * session where the agent can fork one; otherwise the first question carries the conversation as text. Without
   * `forkContext` it is no fork: the agent starts knowing only the question and its context.
   */
  const askAside = async (
    session: AgentSession,
    question: string,
    start: Omit<SideStart, "forkContext"> & { forkContext?: string },
  ): Promise<{ threadId: string } | { error: string }> => {
    const current = projectionRef.current;
    const worktree = findWorktree(session.worktreeId);
    if (!current || !worktree || worktree.status !== "ready")
      return { error: "The folder for this chat is not ready." };
    if (!isSelectableProvider(session.provider)) return { error: "This agent cannot answer side questions." };
    const sessionId = makeCommandId();
    const { threadId } = start;
    markSideChat(sessionId);
    // The same account as the chat it forks; a chat without one runs on the usual login.
    const chatAccountId = session.thread?.provider === session.provider ? session.thread.accountId : undefined;
    const accountId = chatAccountId
      ? launchAccountId(accounts, session.provider, chatAccountId, readAppSettings().accountsOff)
      : undefined;
    const sideModel = start.model ?? session.thread?.model;
    const failure = await startSessionAgent(dispatch, current, {
      provider: session.provider,
      mode: "chat",
      permissionMode: start.permissionMode ?? "read-only",
      ...(sideModel ? { model: sideModel } : {}),
      ...(accountId ? { accountId } : {}),
      ...(session.thread && start.forkContext !== undefined ? { forkOf: session.thread.threadId } : {}),
      sessionId,
      threadId,
      worktreeId: worktree.worktreeId,
      cwd: worktree.path,
    });
    if (failure) {
      forgetSideChat(sessionId);
      return { error: failure };
    }
    const response = await dispatch({
      protocolVersion: 1,
      commandId: makeCommandId(),
      command: {
        type: "thread.queue",
        queueId: makeCommandId(),
        threadId,
        text: question,
        ...(start.reasoningEffort ? { reasoningEffort: start.reasoningEffort } : {}),
        ...(start.attachments && start.attachments.length > 0 ? { attachments: start.attachments } : {}),
        context: start.context,
        ...(start.forkContext !== undefined ? { forkContext: start.forkContext } : {}),
      },
    }).catch((cause: unknown) => ({
      accepted: false as const,
      error: { message: cause instanceof Error ? cause.message : "The question could not be sent." },
    }));
    if (response?.accepted === false) {
      // The agent already started; without the question nothing would use it or close it.
      void (async () => {
        await send({ type: "thread.stop", threadId });
        await send({ type: "session.delete", sessionId });
        forgetSideChat(sessionId);
      })();
      return { error: response.error.message };
    }
    return { threadId };
  };

  /** Ends a side question: its agent stops and its chat is deleted. */
  const closeAside = (threadId: string) => {
    const thread = projectionRef.current?.threads.find((candidate) => candidate.threadId === threadId);
    const sessionId = thread?.sessionId;
    void (async () => {
      if (thread && thread.status !== "stopped" && thread.status !== "failed") {
        await send({ type: "thread.stop", threadId });
      }
      if (sessionId) {
        await send({ type: "session.delete", sessionId });
        forgetSideChat(sessionId);
      }
    })();
  };

  // A side question still listed when the window opens has no panel left to close it. Once its agent has
  // stopped (ZLI restarted), nothing can use it, so its chat is deleted. A live one may belong to another window.
  const sideSweepDone = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once, on the first projection.
  useEffect(() => {
    if (sideSweepDone.current || !projection) return;
    sideSweepDone.current = true;
    const fromPhone = projection.threads.flatMap((thread) =>
      thread.forkOf && thread.sessionId ? [thread.sessionId] : [],
    );
    for (const sessionId of new Set([...sideChatIds, ...fromPhone])) {
      const threads = projection.threads.filter((thread) => thread.sessionId === sessionId);
      if (threads.some((thread) => thread.status !== "stopped" && thread.status !== "failed")) continue;
      if (threads.length === 0) forgetSideChat(sessionId);
      else void send({ type: "session.delete", sessionId }).then((ok) => ok && forgetSideChat(sessionId));
    }
  }, [projection]);

  /** Shows the tile of the agent with this thread or terminal id. */
  const openAgent = (agentId: string) => {
    const session = sessionsRef.current.find(
      (candidate) =>
        candidate.terminal?.terminalId === agentId ||
        (candidate.threads ?? (candidate.thread ? [candidate.thread] : [])).some((entry) => entry.threadId === agentId),
    );
    if (session) focusSession(session);
  };

  const moveChat = async (session: AgentSession, place: ChatPlace): Promise<string | undefined> => {
    const current = projectionRef.current;
    if (!current) return "The runtime is not connected.";
    const thread = session.thread;
    const worktree = findWorktree(session.worktreeId);
    const projectId = place.kind === "worktree" ? undefined : place.projectId;
    const project = current.projects.find(
      (candidate) =>
        candidate.projectId ===
        (projectId ??
          current.worktrees.find((entry) => entry.worktreeId === (place.kind === "worktree" ? place.worktreeId : ""))
            ?.projectId),
    );
    if (!project) return "That project is gone.";
    if (!isSelectableProvider(session.provider)) return "This agent is not supported.";
    let placement: NewAgentRequest["placement"];
    if (place.kind === "worktree") placement = { kind: "existing", worktreeId: place.worktreeId };
    else if (place.kind === "project") placement = { kind: "checkout" };
    else {
      const result = await openBranchFolder(project, place);
      if ("error" in result) return result.error;
      placement = { kind: "existing", worktreeId: result.worktreeId };
    }
    if (worktree && sessionStopCommands(session).length > 0) {
      await stopSession(session);
      await waitUntilStopped(session.sessionId);
    }
    if (session.terminal || session.thread) {
      if (!(await send({ type: "session.delete", sessionId: session.sessionId })))
        return "The empty chat could not be removed.";
    }
    updateWorkbench((state) => forgetSession(state, session.sessionId));
    return submitNewAgent({
      project,
      placement,
      draft: true,
      provider: session.provider,
      mode: "chat",
      permissionMode: savedPermission(session.provider, thread?.permissionMode),
      ...(thread?.model ? { model: thread.model } : {}),
    });
  };

  const updateDraft = (sessionId: string, change: (launch: PendingLaunch) => PendingLaunch) =>
    updateWorkbench((state) => ({
      ...state,
      pending: state.pending.map((entry) => (entry.sessionId === sessionId ? change(entry) : entry)),
    }));

  /** A draft chat's agent, model, or permission changed. Nothing runs yet, so this is only a setting. */
  const changeDraft = (sessionId: string, change: DraftChange) => {
    updateDraft(sessionId, (launch) => {
      const { model: _model, accountId: _accountId, ...rest } = launch;
      const provider = change.provider ?? launch.provider;
      const model = "model" in change ? change.model : provider === launch.provider ? launch.model : undefined;
      // Picking an agent picks its login too: the one chosen, or that agent's default.
      const accountId = change.provider
        ? launchAccountId(accounts, provider, change.accountId, readAppSettings().accountsOff)
        : launch.accountId;
      return {
        ...rest,
        provider,
        ...(model ? { model } : {}),
        ...(accountId ? { accountId } : {}),
        ...(change.permissionMode ? { permissionMode: change.permissionMode } : {}),
        ...("isolate" in change ? { isolate: change.isolate === true } : {}),
      };
    });
    if (change.provider) {
      const { provider, model } = change;
      updateAppSettings((settings) => {
        const { model: _previous, ...defaults } = settings.defaults;
        return {
          ...settings,
          defaults: { ...defaults, provider: provider as ListedProviderKind, ...(model ? { model } : {}) },
        };
      });
    }
  };

  /** Moves a draft chat to another project, worktree, or branch: it only points the draft somewhere else. */
  const moveDraft = async (sessionId: string, place: ChatPlace): Promise<string | undefined> => {
    const current = projectionRef.current;
    if (!current) return "The runtime is not connected.";
    let worktreeId: string;
    if (place.kind === "worktree") worktreeId = place.worktreeId;
    else {
      const project = current.projects.find((candidate) => candidate.projectId === place.projectId);
      if (!project) return "That project is gone.";
      const result =
        place.kind === "project"
          ? await ensureCheckout(dispatch, current, project)
          : await openBranchFolder(project, place);
      if ("error" in result) return result.error;
      worktreeId = result.worktreeId;
    }
    updateDraft(sessionId, (launch) => ({ ...launch, worktreeId }));
    setSelectedWorktreeId(worktreeId);
    return undefined;
  };

  /**
   * The folder for a branch the person picked: the one that has it already, or a new worktree that checks it
   * out. Git keeps a branch in one folder at a time, so a second one is never asked for.
   */
  const openBranchFolder = async (
    project: ProjectProjection,
    place: ChatPlace,
  ): Promise<{ worktreeId: string } | { error: string }> => {
    const current = projectionRef.current;
    if (!current) return { error: "The runtime is not connected." };
    const target = branchTarget(current, project, place);
    if (target.kind === "error") return { error: target.message };
    if (target.kind === "use") return { worktreeId: target.worktree.worktreeId };
    if (target.kind === "project") return ensureCheckout(dispatch, current, project);
    if (target.kind === "fresh") {
      return createWorktree(dispatch, project, freshBranchName(current), target.base, false, { fromRemote: true });
    }
    return createWorktree(dispatch, project, target.branch, "", true);
  };

  /** Resolves once a folder is ready to work in, or says why it will not be. */
  const readyWorktree = async (worktreeId: string): Promise<{ worktree: WorktreeProjection } | { error: string }> => {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const made = projectionRef.current?.worktrees.find((candidate) => candidate.worktreeId === worktreeId);
      // A checkout imported a moment ago still has the placeholder branch until git is read.
      if (made?.status === "ready" && made.branch !== "HEAD") return { worktree: made };
      if (made && ["failed", "cancelling", "cancelled"].includes(made.status))
        return { error: made.errorMessage ?? "The folder for that branch could not be made." };
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return { error: "The folder for that branch is still being set up. Pick the branch again to keep waiting." };
  };

  /**
   * Moves a chat that already started to another branch and keeps its conversation, the way switching agents
   * does: the agent here stops, and the same agent opens a chat in the branch's folder that carries on this
   * one. When another agent works in that folder, the chat gets its own worktree on a new branch made from it,
   * so the two never change the same files. Uncommitted changes stay in the folder the chat leaves.
   */
  const switchChatBranch = async (session: AgentSession, place: ChatPlace): Promise<string | undefined> => {
    const current = projectionRef.current;
    const thread = session.thread;
    const from = findWorktree(session.worktreeId);
    if (!current || !thread || !from) return "The folder for this chat is gone.";
    if (!isSelectableProvider(session.provider)) return "This agent is not supported.";
    const project = current.projects.find((candidate) => candidate.projectId === from.projectId);
    if (!project) return "That project is gone.";
    const opened = await openBranchFolder(project, place);
    if ("error" in opened) return opened.error;
    if (opened.worktreeId === from.worktreeId) return undefined;
    let ready = await readyWorktree(opened.worktreeId);
    if ("error" in ready) return ready.error;
    const latest = projectionRef.current ?? current;
    if (folderBusy(latest, ready.worktree.worktreeId)) {
      if (ready.worktree.branch === "HEAD") return "That folder is not on a branch, so the chat cannot branch from it.";
      const copy = await createWorktree(
        dispatch,
        project,
        chatBranchName(ready.worktree.branch, latest),
        ready.worktree.branch,
      );
      if ("error" in copy) return copy.error;
      ready = await readyWorktree(copy.worktreeId);
      if ("error" in ready) return ready.error;
    }
    const target = ready.worktree;
    const said = canHandOff({ thread }, latest.messages);
    const continues = said ? thread.threadId : thread.continues;
    if (thread.status !== "stopped" && thread.status !== "failed") {
      if (!(await send({ type: "thread.stop", threadId: thread.threadId })))
        return "The chat here could not be stopped.";
    }
    const accountId =
      thread.accountId ?? launchAccountId(accounts, session.provider, undefined, readAppSettings().accountsOff);
    // The chat keeps its parent link across the move, the way it keeps its conversation.
    const startedBy = sessionStartedBy(session);
    const failure = await startSessionAgent(dispatch, projectionRef.current ?? latest, {
      provider: session.provider,
      mode: "chat",
      permissionMode: savedPermission(session.provider, thread.permissionMode),
      ...(thread.model ? { model: thread.model } : {}),
      ...(accountId ? { accountId } : {}),
      ...(continues ? { continues } : {}),
      ...(startedBy ? { startedBy } : {}),
      sessionId: session.sessionId,
      worktreeId: target.worktreeId,
      cwd: target.path,
    });
    if (failure) return failure;
    updateWorkbench((state) => {
      const { [session.sessionId]: _shown, ...chats } = state.chats;
      return { ...state, chats };
    });
    setSelectedWorktreeId(target.worktreeId);
    return undefined;
  };

  /**
   * Makes the draft's own worktree on a new branch from the one it was on, and waits until it is ready. The
   * worktree is remembered as soon as it is asked for, so a send after a slow setup waits on the same one
   * instead of asking for its branch and folder again.
   */
  const isolateDraft = async (
    launch: PendingLaunch,
    from: WorktreeProjection,
  ): Promise<{ worktree: WorktreeProjection } | { error: string }> => {
    let worktreeId = isolatedWorktrees.current.get(launch.sessionId);
    if (!worktreeId) {
      const project = projectionRef.current?.projects.find((candidate) => candidate.projectId === from.projectId);
      if (!project) return { error: "That project is gone." };
      const result = await createWorktree(
        dispatch,
        project,
        `zli/chat-${launch.sessionId.slice(-6)}`,
        from.branch === "HEAD" ? "" : from.branch,
      );
      if ("error" in result) return result;
      worktreeId = result.worktreeId;
      isolatedWorktrees.current.set(launch.sessionId, worktreeId);
    }
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const made = projectionRef.current?.worktrees.find((candidate) => candidate.worktreeId === worktreeId);
      if (made?.status === "ready") {
        isolatedWorktrees.current.delete(launch.sessionId);
        updateDraft(launch.sessionId, (entry) => ({ ...entry, worktreeId: made.worktreeId }));
        return { worktree: made };
      }
      if (made && ["failed", "cancelling", "cancelled"].includes(made.status)) {
        isolatedWorktrees.current.delete(launch.sessionId);
        return { error: "The worktree could not be created." };
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return { error: "The worktree is still being set up. Send again to keep waiting for it." };
  };

  /**
   * Sends a draft chat's first message: the agent starts with the draft's settings and the message is queued
   * on its thread at once, so it shows in the conversation while the agent comes up.
   */
  const sendDraft = async (session: AgentSession, message: DraftMessage): Promise<string | undefined> => {
    const launch = session.pending;
    const current = projectionRef.current;
    if (!launch?.draft || !current) return "This chat already started.";
    const chosen = current.worktrees.find((candidate) => candidate.worktreeId === launch.worktreeId);
    if (chosen?.status !== "ready") return "The folder is still being prepared.";
    if (!isSelectableProvider(launch.provider)) return "This agent is not supported.";
    if (launching.current.has(launch.sessionId)) return "The agent is already starting.";
    launching.current.add(launch.sessionId);
    let worktree = chosen;
    // The worktree switch only takes effect now, so the draft never waits on Git while it is being set up.
    if (launch.isolate && chosen.kind === "checkout") {
      const isolated = await isolateDraft(launch, chosen);
      if ("error" in isolated) {
        launching.current.delete(launch.sessionId);
        return isolated.error;
      }
      worktree = isolated.worktree;
    }
    if (!(await ensureTrusted(worktree.projectId))) {
      launching.current.delete(launch.sessionId);
      return AGENTS_NOT_TRUSTED;
    }
    const threadId = makeCommandId();
    const failure = await startSessionAgent(dispatch, current, {
      provider: launch.provider,
      mode: "chat",
      permissionMode: startingPermission(launch.provider, launch.permissionMode ?? "supervised"),
      ...(launch.model ? { model: launch.model } : {}),
      ...(launch.accountId ? { accountId: launch.accountId } : {}),
      ...(launch.name ? { name: launch.name } : {}),
      sessionId: launch.sessionId,
      worktreeId: worktree.worktreeId,
      cwd: worktree.path,
      threadId,
    });
    if (failure) {
      launching.current.delete(launch.sessionId);
      return failure;
    }
    sentDrafts.current.add(launch.sessionId);
    updateDraft(launch.sessionId, ({ draft: _draft, ...rest }) => ({ ...rest, started: true }));
    // A branched chat's first message takes the conversation it branched from along.
    const branch = takeChatBranch(launch.sessionId);
    try {
      const response = await dispatch({
        protocolVersion: 1,
        commandId: makeCommandId(),
        command: {
          type: "thread.queue",
          queueId: makeCommandId(),
          threadId,
          text: message.text,
          ...(launch.model ? { model: launch.model } : {}),
          ...(message.reasoningEffort ? { reasoningEffort: message.reasoningEffort } : {}),
          ...(message.fast ? { fast: message.fast } : {}),
          ...(message.attachments.length > 0 ? { attachments: message.attachments } : {}),
          ...(branch ? { context: branch.context } : {}),
        },
      });
      return response?.accepted === false ? response.error.message : undefined;
    } catch (cause) {
      return cause instanceof Error ? cause.message : "The message could not be sent.";
    }
  };

  /** Shows an earlier chat in the session's tile. The chat on screen stops, so one agent runs per tile. */
  const openChat = async (session: AgentSession, threadId: string) => {
    const thread = session.thread;
    if (thread && thread.threadId !== threadId && thread.status !== "stopped" && thread.status !== "failed") {
      if (!(await send({ type: "thread.stop", threadId: thread.threadId }))) return;
    }
    const latest = session.threads?.at(-1)?.threadId;
    updateWorkbench((state) => {
      const { [session.sessionId]: _shown, ...chats } = state.chats;
      return { ...state, chats: threadId === latest ? chats : { ...chats, [session.sessionId]: threadId } };
    });
  };

  /** Asks first unless the person already approved this exact command from this plugin. */
  const runPluginAction = async (action: PluginAction) => {
    const key = await actionApprovalKey(action);
    if (key && isActionApproved(key)) {
      await startPluginAction(action);
      return;
    }
    const plugin = await listPlugins(dispatch)
      .then((result) => result.plugins.find((entry) => entry.name === action.plugin))
      .catch(() => undefined);
    setActionRequest({
      action,
      pluginName: plugin?.displayName ?? action.plugin,
      origin: plugin?.origin ?? "other",
      key,
    });
  };

  /** Selects the project's own folder, adding it as the project's checkout when it is not in the workspace yet. */
  const openProjectFolder = async (projectId: string): Promise<string | undefined> => {
    const project = projection?.projects.find((candidate) => candidate.projectId === projectId);
    if (!projection || !project) return undefined;
    try {
      const checkout = await ensureCheckout(dispatch, projection, project);
      if ("error" in checkout) {
        showError(checkout.error);
        return undefined;
      }
      setSelectedWorktreeId(checkout.worktreeId);
      return checkout.worktreeId;
    } catch (cause) {
      showError(cause instanceof Error ? cause.message : "The project folder could not be opened.");
      return undefined;
    }
  };
  const openBrowserInProject = async (projectId: string) => {
    await openProjectFolder(projectId);
  };
  const openFilesInProject = async (projectId: string) => {
    setFilesFolderId(await openProjectFolder(projectId));
  };

  const checkoutTried = useRef(new Set<string>());
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the panel opening or the need changing should act.
  useEffect(() => {
    if (sidePane !== "files" || !files.needsCheckout || !projection || !contextProject) return;
    if (checkoutTried.current.has(contextProject.projectId)) return;
    checkoutTried.current.add(contextProject.projectId);
    void ensureCheckout(dispatch, projection, contextProject).catch(() => undefined);
  }, [sidePane, files.needsCheckout, contextProject?.projectId]);

  /** Runs in the current worktree, or else in the project's own checkout. */
  const startPluginAction = async (action: PluginAction) => {
    const project = contextProject ?? projection?.projects[0];
    if (!projection || !project) return;
    try {
      const worktree =
        contextWorktree?.status === "ready" ? contextWorktree : await ensureCheckout(dispatch, projection, project);
      if ("error" in worktree) {
        showError(worktree.error);
        return;
      }
      const response = await dispatch({
        protocolVersion: 1,
        commandId: makeCommandId(),
        command: actionTerminalCommand(action, worktree),
      });
      if (response?.accepted === false) {
        showError(response.error.message);
        return;
      }
      setSelectedWorktreeId(worktree.worktreeId);
      // The action's own terminal shows in the drawer; no extra shell starts beside it.
      setDrawerAutoStart(false);
      updateWorkbench((state) => ({ ...state, drawerOpen: true }));
    } catch (cause) {
      showError(cause instanceof Error ? cause.message : "The action could not start.");
    }
  };

  /**
   * Shows only the project's agents, as they were when it last left the board. The panels follow the
   * agent it focuses.
   */
  const showOnlyProject = (projectId: string) => {
    const next = focusProject(workbench, boardProjectOf, projectId);
    if (next === workbench) return;
    updateWorkbench((state) => focusProject(state, boardProjectOf, projectId));
    const focused = sessions.find((session) => session.sessionId === next.activeSessionId);
    if (focused) setSelectedWorktreeId(focused.worktreeId);
  };
  /** Bulk tile changes for one project. None of them stops an agent, so none asks first. */
  const projectAgentActions = (projectId: string): ProjectAgentActions => {
    const changes = (change: typeof focusProject) => change(workbench, boardProjectOf, projectId) !== workbench;
    return {
      focus: changes(focusProject) ? () => showOnlyProject(projectId) : undefined,
      open: changes(openProjectAgents)
        ? () => updateWorkbench((state) => openProjectAgents(state, boardProjectOf, projectId))
        : undefined,
      close: changes(closeProjectAgents)
        ? () => updateWorkbench((state) => closeProjectAgents(state, boardProjectOf, projectId))
        : undefined,
    };
  };

  const deferSetup = (setup: WorktreeSetupProjection) =>
    setDeferredSetups((current) => [...current, setupDeferKey(setup)]);
  const reviewSetup = (worktreeId: string) =>
    setDeferredSetups((current) => current.filter((key) => !key.startsWith(`${worktreeId}:`)));
  const showSetupOutput = (worktreeId: string) => {
    focusWorktree(worktreeId);
    setDrawerAutoStart(false);
    updateWorkbench((state) => ({ ...state, drawerOpen: true }));
  };
  const retrySetup = async (worktreeId: string) => {
    if (setupBusyRef.current.has(worktreeId)) return;
    setupBusyRef.current.add(worktreeId);
    try {
      const response = await dispatch({
        protocolVersion: 1,
        commandId: makeCommandId(),
        command: { type: "worktree.setup.retry", worktreeId },
      });
      if (response?.accepted === false) {
        showError(response.error.message);
      }
    } catch (cause) {
      showError(cause instanceof Error ? cause.message : "Could not retry setup.");
    } finally {
      setupBusyRef.current.delete(worktreeId);
    }
  };
  const continueSetup = async (worktreeId: string) => {
    if (setupBusyRef.current.has(worktreeId)) return;
    setupBusyRef.current.add(worktreeId);
    try {
      const response = await dispatch({
        protocolVersion: 1,
        commandId: makeCommandId(),
        command: { type: "worktree.setup.continue", worktreeId },
      });
      if (response?.accepted === false) {
        showError(response.error.message);
      }
    } catch (cause) {
      showError(cause instanceof Error ? cause.message : "Could not continue without setup.");
    } finally {
      setupBusyRef.current.delete(worktreeId);
    }
  };
  const trustAgents = async (projectId: string): Promise<string | undefined> => {
    try {
      const response = await dispatch({
        protocolVersion: 1,
        commandId: makeCommandId(),
        command: { type: "project.agents", projectId, trusted: true },
      });
      if (response?.accepted === false) return response.error.message;
      answerTrust(projectId, true);
      return undefined;
    } catch (cause) {
      return cause instanceof Error ? cause.message : "The answer could not be saved.";
    }
  };
  const respondToSetup = async (
    setup: WorktreeSetupProjection,
    decision: SetupDecision,
  ): Promise<string | undefined> => {
    try {
      const response = await dispatch({
        protocolVersion: 1,
        commandId: makeCommandId(),
        command: {
          type: "worktree.setup.respond",
          worktreeId: setup.worktreeId,
          commandsHash: setup.commandsHash,
          decision,
        },
      });
      return response?.accepted === false ? response.error.message : undefined;
    } catch (cause) {
      return cause instanceof Error ? cause.message : "The answer could not be sent.";
    }
  };

  const commands: PaletteCommand[] = [
    ...(hasProjects
      ? [
          {
            label: "New agent",
            icon: "agentNew" as const,
            group: "Create" as const,
            shortcut: shortcuts.newAgent,
            action: () => openNewAgent(),
          },
          {
            label: "New agent with options",
            icon: "agentNew" as const,
            group: "Create" as const,
            action: () => openNewAgentDialog(),
          },
        ]
      : []),
    ...(hasProjects
      ? [
          {
            label: "New worktree",
            icon: "branch" as const,
            group: "Create" as const,
            action: () => setWorktreeDialogProject(contextProject ?? projection?.projects[0]),
          },
        ]
      : []),
    ...(hasProjects
      ? [{ label: "Start from issue", icon: "issue" as const, group: "Create" as const, action: () => openIssues() }]
      : []),
    { label: "Add project", icon: "folderPlus", group: "Create", action: () => void openProject() },
    { label: "Clone repository", icon: "download", group: "Create", action: () => setCloneOpen(true) },
    ...(bridge?.scratch
      ? [
          {
            label: "New scratch chat",
            icon: "scratch" as const,
            group: "Create" as const,
            action: () => void startScratchChat(),
          },
        ]
      : []),
    ...(tiles.length > 0
      ? [
          {
            label: "Focus agent",
            icon: "bot" as const,
            group: "Go to" as const,
            action: () => {
              setSidePane(undefined);
              const target = activeSession ?? tiles.at(-1);
              if (target) focusSession(target);
            },
          },
        ]
      : []),
    ...(newChatTarget(activeSession)
      ? [
          {
            label: "New chat",
            icon: "squarePen" as const,
            group: "Create" as const,
            shortcut: shortcuts.newChat,
            action: () => {
              setPaletteOpen(false);
              const target = newChatTarget(activeSession);
              if (target) void newChatOnBranch(target, false).then((failure) => failure && showError(failure));
            },
          },
          ...(canHandOff(activeSession ?? {}, projection?.messages)
            ? [
                {
                  label: "New chat with recent context",
                  icon: "message" as const,
                  group: "Create" as const,
                  action: () => {
                    setPaletteOpen(false);
                    const target = newChatTarget(activeSession);
                    if (target) void newChatOnBranch(target, true).then((failure) => failure && showError(failure));
                  },
                },
              ]
            : []),
        ]
      : []),
    ...(handoffTarget(activeSession)
      ? [
          {
            label: "Continue with another agent",
            icon: "handoff" as const,
            group: "Create" as const,
            action: () => {
              setPaletteOpen(false);
              setHandoffRequest(activeSession);
            },
          },
        ]
      : []),
    ...(moveApi && activeSession?.thread && !activeSession.thread.move
      ? [
          {
            label: "Move to another machine",
            icon: "monitor" as const,
            group: "Create" as const,
            action: () => askMove(activeSession),
          },
        ]
      : []),
    ...(contextWorktree?.status === "ready"
      ? [
          {
            label: "Go to file",
            icon: "file" as const,
            group: "Go to" as const,
            shortcut: shortcuts.quickOpen,
            action: openQuickOpen,
          },
          {
            label: "Search in files",
            icon: "search" as const,
            group: "Go to" as const,
            shortcut: shortcuts.searchFiles,
            action: searchInFiles,
          },
        ]
      : []),
    {
      label: "Saved prompts",
      icon: "bookmark",
      group: "Go to",
      action: () => setPromptManager({ projectId: contextProject?.projectId }),
    },
    ...(contextProject && focusProject(workbench, boardProjectOf, contextProject.projectId) !== workbench
      ? [
          {
            label: "Show only this project",
            icon: "eye" as const,
            group: "View" as const,
            shortcut: shortcuts.focusProject,
            action: () => showOnlyProject(contextProject.projectId),
          },
        ]
      : []),
    {
      label: "Toggle terminal",
      icon: "terminal" as const,
      group: "View" as const,
      shortcut: shortcuts.toggleDrawer,
      action: toggleDrawer,
    },
    {
      label: "Focus files",
      icon: "folderTree",
      group: "View",
      shortcut: shortcuts.toggleFiles,
      action: () => setSidePane("files"),
    },
    {
      label: "Focus browser",
      icon: "globe",
      group: "View",
      shortcut: shortcuts.toggleBrowser,
      action: () => setSidePane("browser"),
    },
    ...(mobileAvailable
      ? [
          {
            label: "Focus mobile",
            icon: "smartphone",
            group: "View",
            shortcut: shortcuts.toggleMobile,
            action: () => setSidePane("mobile"),
          } satisfies PaletteCommand,
        ]
      : []),
    ...(mobilePopOutAvailable
      ? [
          {
            label: "Pop out mobile device",
            icon: "externalLink",
            group: "View",
            action: () => {
              setSidePane("mobile");
              setMobilePopOutRequest(Date.now());
            },
          } satisfies PaletteCommand,
        ]
      : []),
    {
      label: "Focus changes",
      icon: "diff",
      group: "View",
      shortcut: shortcuts.toggleChanges,
      action: () => setSidePane("review"),
    },
    {
      label: "Buddies",
      icon: "bot",
      group: "View",
      action: () => openBuddies(),
    },
    {
      label: "Pull requests",
      icon: "pullRequest",
      group: "View",
      action: openPullRequests,
    },
    {
      label: "New group",
      icon: "users",
      group: "View",
      action: () => openBuddies("group:new"),
    },
    {
      label: sidebarOpen ? "Hide sidebar" : "Show sidebar",
      icon: "panelLeft",
      group: "View",
      shortcut: shortcuts.toggleSidebar,
      action: toggleSidebar,
    },
    ...(bridge?.app.zoom
      ? [
          {
            label: "Zoom in",
            icon: "zoomIn" as const,
            group: "View" as const,
            shortcut: "Mod+=",
            action: () => void bridge.app.zoom?.("in"),
          },
          {
            label: "Zoom out",
            icon: "zoomOut" as const,
            group: "View" as const,
            shortcut: "Mod+-",
            action: () => void bridge.app.zoom?.("out"),
          },
          {
            label: "Actual size",
            icon: "search" as const,
            group: "View" as const,
            shortcut: "Mod+0",
            action: () => void bridge.app.zoom?.("reset"),
          },
        ]
      : []),
    { label: "Export support bundle", icon: "download", group: "App", action: () => void exportSupportBundle() },
    { label: "Import legacy snapshot", icon: "upload", group: "App", action: () => void startLegacyImport() },
    { label: "Settings", icon: "settings", group: "App", shortcut: shortcuts.settings, action: () => openSettings() },
    ...(settings.theme === SYSTEM_THEME
      ? []
      : [
          {
            label: "Theme: System",
            icon: "palette" as const,
            group: "App" as const,
            action: () => updateAppSettings((current) => ({ ...current, theme: SYSTEM_THEME })),
          },
        ]),
    ...themeChoices(settings.customThemes)
      .filter((theme) => theme.id !== settings.theme)
      .map((theme) => ({
        label: `Theme: ${theme.name}`,
        icon: "palette" as const,
        group: "App" as const,
        action: () => {
          updateAppSettings((current) => ({ ...current, theme: theme.id }));
        },
      })),
    { label: "Appearance and themes", icon: "palette", group: "App", action: () => openSettings("appearance") },
    {
      label: "Keyboard shortcuts",
      icon: "command",
      group: "App",
      action: () => openSettings("shortcuts"),
    },
    {
      label: "Integrations: connectors, MCP servers, and plugins",
      icon: "puzzle",
      group: "App",
      action: () => openSettings("integrations"),
    },
    { label: "Usage and cost", icon: "gauge", group: "App", action: openUsage },
    { label: "Help and diagnostics", icon: "help", group: "App", action: () => setHelpOpen(true) },
    ...(updates.available
      ? [
          {
            label: "Check for updates",
            icon: "reload" as const,
            group: "App" as const,
            action: () => {
              openSettings("updates");
              void updates.check();
            },
          },
        ]
      : []),
    ...(readyUpdate
      ? [
          {
            label: `Restart to update to v${readyUpdate.version}`,
            icon: "rotate" as const,
            group: "App" as const,
            action: restartToUpdate,
          },
        ]
      : []),
    ...notificationCommands(notifications.settings, (patch) => void notifications.update(patch)),
    ...devServerCommands(contextDevServers, openDevServer),
    ...(hasProjects
      ? pluginActions.map((action) => ({
          label: `${action.name} (${action.plugin})`,
          icon: "puzzle" as const,
          group: "Plugins" as const,
          action: () => void runPluginAction(action),
        }))
      : []),
  ];
  // Another machine's page covers this computer's chats and panels, so a command that acts on them uncovers them.
  const leavingFrame = (command: PaletteCommand): PaletteCommand =>
    command.group === "App" ||
    command.action === toggleSidebar ||
    command.label.startsWith("Zoom") ||
    command.label === "Actual size"
      ? command
      : {
          ...command,
          action: () => {
            machineFrames.back();
            command.action();
          },
        };
  // Looked up by id so the dialog follows the agent as it changes, and closes if it is deleted.
  const renaming = renameRequestId ? sessions.find((session) => session.sessionId === renameRequestId) : undefined;
  const handing = handRequestId ? sessions.find((session) => session.sessionId === handRequestId) : undefined;
  const handingId = handing?.thread?.threadId ?? handing?.terminal?.terminalId;
  const otherOverlayOpen =
    paletteOpen ||
    quickOpen ||
    worktreeDialogProject !== undefined ||
    newAgentProject !== undefined ||
    issuesProject !== undefined ||
    helpOpen ||
    settingsSection !== undefined ||
    closeRequest !== undefined ||
    deleteRequest !== undefined ||
    renaming !== undefined ||
    handing !== undefined ||
    actionRequest !== undefined ||
    handoffRequest !== undefined ||
    moveRequest !== undefined ||
    workbench.groups.some((group) => group.groupId === compareGroupId) ||
    keepRequest !== undefined ||
    promptManager !== undefined ||
    (restartConfirm && readyUpdate !== undefined) ||
    (legacyImportBatchId !== undefined && projection !== undefined);
  // Waits behind other dialogs so it never stacks on top of one.
  const setupApproval = otherOverlayOpen ? undefined : nextSetupApproval(projection, deferredSetups);
  setupApprovalRef.current = setupApproval;
  // Agents wait for this answer, and their worktree's setup comes first.
  const agentTrustProjectId = otherOverlayOpen || setupApproval ? undefined : trustAsking;
  agentTrustRef.current = agentTrustProjectId;
  // An agent waits on this too, behind the questions that block an agent from starting.
  const reachRequest = otherOverlayOpen || setupApproval || agentTrustProjectId ? undefined : reachAsking;
  reachRef.current = reachRequest !== undefined;
  // What's new waits behind everything else, setup approvals included.
  const whatsNew =
    otherOverlayOpen || setupApproval || agentTrustProjectId || reachRequest ? undefined : updates.whatsNew;
  whatsNewRef.current = whatsNew !== undefined;
  const overlayOpen =
    otherOverlayOpen ||
    setupApproval !== undefined ||
    agentTrustProjectId !== undefined ||
    reachRequest !== undefined ||
    whatsNew !== undefined;
  const { columns, rows, tall } = gridLayout(visibleTiles.length, gridWidth);
  const boardShape = `${columns}x${rows}`;
  const boardSizes = workbench.boardSizes?.[boardShape];
  const gridHeight = workspaceSpace && workspaceSpace.height - (workbench.drawerOpen ? shownDrawerHeight : 0);
  const gridScrolls = rows > 1 && gridHeight !== undefined && rows * MIN_ROW_HEIGHT + rows - 1 > gridHeight;
  const handoffSession = handoffRequest
    ? sessions.find((session) => session.sessionId === handoffRequest.sessionId)
    : undefined;
  const handoffWorktree = handoffSession ? findWorktree(handoffSession.worktreeId) : undefined;
  const compareGroup = workbench.groups.find((group) => group.groupId === compareGroupId);
  const compareSource = sessions.find((session) => session.sessionId === compareGroup?.sourceSessionId);

  // A new chat stays off the sidebar until its first message is sent: until then it is only a draft.
  const listedSessions = sessions.filter((session) => !isUnsentDraft(session));
  const unsentSessions = sessions.filter(isUnsentDraft);
  const columnsLayout = settings.layout === "columns";
  // The top bar floats over the panel headers in both layouts, so the panels reach the top of the window. It comes
  // last in the page: the window takes its later drag areas over earlier ones, and the bar's buttons must win.
  const topbar = (
    <Topbar
      sidebarOpen={sidebarOpen}
      sidebarButton={false}
      project={contextWorktree && !buddyView && !pullView ? contextProject : undefined}
      worktree={buddyView || pullView ? undefined : contextWorktree}
      hasProjects={hasProjects}
      drawerOpen={workbench.drawerOpen}
      showPanels={!buddyView && !pullView}
      // Chat only keeps the terminal out of sight; the right panel still opens one.
      showTerminal={!chatOnly}
      sidePane={sidePane}
      onShowSidebar={toggleSidebar}
      onNewAgent={() => openNewAgent()}
      onToggleDrawer={toggleDrawer}
      onTogglePanels={togglePanels}
      devServers={contextDevServers}
      onOpenDevServer={openDevServer}
      updateNotice={
        <>
          <MachineFolderPrompt
            machine={bridge?.machine}
            folderRequest={remoteFolderRequest}
            onOpenFolder={async (path) => {
              const added = await registerProjectPath(path);
              if ("error" in added) {
                if (!added.late) showError(added.error);
              } else showAddedProject(added.project, { startAgent: true, existing: added.existing });
            }}
          />
          {isRemoteMachine(bridge) ? (
            <ErrorBoundary label="Sandbox setup">
              <Suspense fallback={null}>
                <SandboxSetupHost
                  machine={bridge?.machine}
                  onStartChat={(repo) => {
                    const name = repo?.slice(repo.indexOf("/") + 1);
                    openNewAgent(
                      name ? projection?.projects.find((project) => project.path.endsWith(`/${name}`)) : undefined,
                    );
                  }}
                />
              </Suspense>
            </ErrorBoundary>
          ) : null}
          {/* Changes lists the same notes with its own send button, and the strip under the bar needs the room. */}
          {sidePane === "review" ? null : <ReviewNotesPill worktree={contextWorktree} onShowAgent={showAgent} />}
          {sidebarOpen ? null : (
            <UpdatePill
              status={updates.status}
              onRestart={restartToUpdate}
              onOpenRelease={() => void updates.openReleasePage()}
              onOpenSettings={() => openSettings("updates")}
            />
          )}
        </>
      }
    />
  );

  return (
    <ShellContexts
      installAgent={installAgent}
      resetClaude={resetClaude}
      scratch={scratchPlace}
      ensureTrusted={ensureTrusted}
    >
      <FileIndexProvider onOpenFile={openFile}>
        <div
          className={`app-shell${sidebarOpen ? "" : " is-sidebar-hidden"}${columnsLayout ? " is-columns" : ""}${sidePane ? " has-panel" : ""}`}
          style={sidebarWidth ? ({ "--zli-sidebar-width": `${sidebarWidth}px` } as CSSProperties) : undefined}
        >
          {sidebarOpen ? (
            <Sidebar
              projection={projection}
              scratchProjectId={scratchProjectId}
              sessions={listedSessions}
              draftSessions={unsentSessions}
              accounts={loadedAccounts}
              activeSessionId={framedMachineId ? undefined : activeSession?.sessionId}
              backgroundSessionIds={backgroundSessionIds}
              activeWorktreeId={contextWorktree?.worktreeId}
              currentProjectId={selectedProject?.projectId ?? contextProject?.projectId}
              selectedProjectId={selectedProject?.projectId}
              onSelectSession={(session) => {
                setSelectedProjectId(undefined);
                focusSession(session);
              }}
              onDeleteSession={setDeleteRequest}
              onRenameSession={(session) => setRenameRequestId(session.sessionId)}
              onHandToBuddy={(session) => setHandRequestId(session.sessionId)}
              onMoveToMachine={moveApi ? askMove : undefined}
              onMuteChat={(threadId, muted) => void send({ type: "buddies.watch.mute", threadId, muted })}
              onManageChat={(threadId, given) =>
                void send({ type: given ? "buddies.manage.set" : "buddies.manage.remove", threadId })
              }
              onSelectWorktree={(worktree) => {
                machineFrames.back();
                setNotice(undefined);
                if (worktree.projectId !== selectedProjectId) setSelectedProjectId(undefined);
                setSelectedWorktreeId(worktree.worktreeId);
                const latest = tiles.filter((session) => session.worktreeId === worktree.worktreeId).at(-1);
                updateWorkbench((state) => ({ ...state, activeSessionId: latest?.sessionId }));
              }}
              onNewAgent={openNewAgent}
              onStartFromIssue={openIssues}
              onOpenProject={() => void openProject()}
              onRemoveProject={async (projectId) => {
                const name = projection?.projects.find((project) => project.projectId === projectId)?.name ?? "project";
                const problem = await removeProject(projectId);
                if (!problem)
                  setNotice({ message: `Removed ${name} from ZLI. Its folder is still on disk.`, tone: "info" });
                return problem;
              }}
              onRenameProject={(projectId, name) => void renameProject(projectId, name)}
              onWorktreeAction={(worktree, action) => void worktreeAction(worktree, action)}
              onReviewSetup={(worktree) => reviewSetup(worktree.worktreeId)}
              onShowSetupOutput={(worktree) => showSetupOutput(worktree.worktreeId)}
              onRetrySetup={(worktree) => void retrySetup(worktree.worktreeId)}
              onContinueSetup={(worktree) => void continueSetup(worktree.worktreeId)}
              onOpenSettings={openSettings}
              onOpenUsage={openUsage}
              updateCard={
                <SidebarUpdateCard
                  status={updates.status}
                  onRestart={restartToUpdate}
                  onOpenRelease={() => void updates.openReleasePage()}
                  onDownload={() => void updates.download()}
                  onOpenSettings={() => openSettings("updates")}
                />
              }
              machine={bridge?.machine}
              openMachineId={framedMachineId}
              onOpenMachine={(machineId, threadId) =>
                void machineFrames.show(machineId, threadId ? { machineId, show: { threadId } } : undefined)
              }
              onOpenSearch={() => setPaletteOpen(true)}
              runGroups={workbench.groups}
              runStates={runStates}
              onCompareRuns={(group) => setCompareGroupId(group.groupId)}
              projectAgentActions={projectAgentActions}
              onOpenBuddies={openBuddies}
              activeBuddyId={shownBuddy}
              onOpenPullRequests={openPullRequests}
              pullRequestsOpen={pullView !== undefined}
            />
          ) : null}
          {sidebarOpen ? <SidebarResizer width={sidebarWidth} onChange={setSidebarWidth} /> : null}
          <main className="main-workspace">
            <div className="notice-stack">
              {notice ? (
                <div className={`banner banner-${notice.tone}`} role={notice.tone === "danger" ? "alert" : "status"}>
                  <Icon name={notice.tone === "danger" ? "alert" : "check"} size={14} />
                  <span className="banner-message">{notice.message}</span>
                  {notice.action ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        notice.action?.run();
                        setNotice(undefined);
                      }}
                    >
                      {notice.action.label}
                    </Button>
                  ) : null}
                  <IconButton label="Dismiss message" icon="x" size="sm" onClick={() => setNotice(undefined)} />
                </div>
              ) : null}
              {bridge ? <ExpiredSignInNotice onSignInAgain={openConnectors} /> : null}
              {bridge?.machine?.peer && bridge.machine.current().kind === "local" ? (
                <JoinRequestNotice peer={bridge.machine.peer} />
              ) : null}
              {bridge?.machine?.sandbox && bridge.machine.current().kind === "local" ? (
                <SandboxStarts
                  sandbox={bridge.machine.sandbox}
                  place={framedMachineId ?? (settingsSection ? "settings" : (activeSession?.sessionId ?? "start"))}
                />
              ) : null}
            </div>
            {!bridge ? (
              <DisconnectedState />
            ) : !projection ? (
              <RuntimeLoadingState />
            ) : (
              <div className="workspace-body" ref={workspaceBodyRef} inert={framedMachineId !== undefined}>
                <div className="workbench-column">
                  <section className="agent-grid-region" aria-label="Agents" ref={gridRegionRef}>
                    {pullView ? (
                      <ErrorBoundary label="Pull requests">
                        <Suspense fallback={<LoadingState label="Loading pull requests" />}>
                          <PullRequestsPage
                            projection={projection}
                            selectedId={pullView === "all" ? undefined : pullView}
                            onSelect={setPullView}
                            onShowAgent={showAgent}
                            onWorkOn={workOnPullRequest}
                            onOpenChanges={(worktreeId) => {
                              const session = sessions.find((entry) => entry.worktreeId === worktreeId);
                              if (session) showAgent(session.sessionId);
                              setSidePane("review");
                            }}
                          />
                        </Suspense>
                      </ErrorBoundary>
                    ) : buddyView ? (
                      <ErrorBoundary label="Buddies">
                        <Suspense fallback={<LoadingState label="Loading buddies" />}>
                          <BuddiesPane
                            projection={projection}
                            selectedId={shownBuddy === "team" ? undefined : shownBuddy}
                            onSelect={(next) => setBuddyView(next ?? "team")}
                            projectId={contextProject?.projectId}
                            onOpenThread={(threadId) => {
                              const thread = projection.threads.find((entry) => entry.threadId === threadId);
                              if (thread) showAgent(thread.sessionId ?? thread.threadId);
                            }}
                            onOpenPullRequest={(threadId) => {
                              const thread = projection.threads.find((entry) => entry.threadId === threadId);
                              if (thread) showAgent(thread.sessionId ?? thread.threadId);
                              setSidePane("pullRequest");
                            }}
                            onOpenChanges={() => setSidePane("review")}
                          />
                        </Suspense>
                      </ErrorBoundary>
                    ) : visibleTiles.length === 0 &&
                      projection.projects.length === 0 &&
                      workStyleOf(settings.defaults) !== "terminal" ? (
                      // In chat, the first screen is already a chat: its folder tab adds the first project.
                      <NoProjectChat
                        agent={firstChatAgent}
                        onPickFolder={pickChatFolder}
                        onOpenChat={openFirstChat}
                        onCloneProject={(typed) => {
                          cloneTyped.current = typed;
                          setCloneOpen(true);
                        }}
                        onScratchChat={bridge.scratch ? (typed) => void startScratchChat(typed) : undefined}
                      />
                    ) : visibleTiles.length === 0 ? (
                      <GridEmptyState
                        projection={projection}
                        project={emptySelectedProject}
                        closedCount={sessions.length}
                        onOpenProject={() => void openProject()}
                        onCloneProject={() => setCloneOpen(true)}
                        onNewAgent={() => openNewAgent()}
                        startProject={contextProject}
                        onStartChat={(text, project, choice) => openNewAgent(project, text, choice)}
                        folderOf={async (project) => {
                          const checkout = await ensureCheckout(dispatch, projectionRef.current ?? projection, project);
                          if ("error" in checkout) throw new Error(checkout.error);
                          return WorktreeId.parse(checkout.worktreeId);
                        }}
                        onScratchChat={bridge.scratch ? () => void startScratchChat() : undefined}
                      />
                    ) : (
                      <>
                        {emptySelectedProject ? (
                          <ProjectEmptyNotice
                            project={emptySelectedProject}
                            onNewAgent={() => openNewAgent(emptySelectedProject)}
                            onDismiss={() => setSelectedProjectId(undefined)}
                          />
                        ) : null}
                        <div
                          className="agent-grid"
                          style={{
                            gridTemplateColumns: boardColumns(columns, boardSizes?.columns),
                            // Rows keep a usable height; past that the grid scrolls.
                            gridTemplateRows: boardTracks(rows, boardSizes?.rows, rows > 1 ? MIN_ROW_HEIGHT : 0),
                          }}
                        >
                          {visibleTiles.map((session, index) => (
                            <DeferredTile
                              key={session.sessionId}
                              sessionId={session.sessionId}
                              title={sessionTitle(session, projection.messages, projection.providers)}
                              tall={index < tall}
                              corners={tileCorners(index, { columns, tall }, gridScrolls)}
                              now={visibleTiles.length === 1 || session.sessionId === activeSession?.sessionId}
                            >
                              {() => (
                                <AgentTile
                                  projection={projection}
                                  session={session}
                                  tall={index < tall}
                                  corners={tileCorners(index, { columns, tall }, gridScrolls)}
                                  accountLabel={accountLabel(loadedAccounts, sessionAccountId(session))}
                                  worktree={findWorktree(session.worktreeId)}
                                  active={session.sessionId === activeSession?.sessionId}
                                  maximized={maximized?.sessionId === session.sessionId}
                                  canMaximize={severalOnScreen && tiles.length > 1}
                                  closable={severalOnScreen || session.mode !== "chat"}
                                  onFocus={() => focusSession(session)}
                                  onToggleMaximize={() =>
                                    updateWorkbench((state) => ({
                                      ...state,
                                      maximizedSessionId:
                                        state.maximizedSessionId === session.sessionId ? undefined : session.sessionId,
                                    }))
                                  }
                                  onStop={() => void stopSession(session)}
                                  onClose={() => closeTile(session)}
                                  onRename={
                                    sessionRenameCommand(session, null)
                                      ? () => setRenameRequestId(session.sessionId)
                                      : undefined
                                  }
                                  startedBy={parentChip(session)}
                                  onOpenUrl={(url) => {
                                    focusSession(session);
                                    setBrowserOpen({ url, worktreeId: session.worktreeId, key: Date.now() });
                                    setSidePane("browser");
                                  }}
                                  onOpenPullRequest={() => {
                                    focusSession(session);
                                    setSidePane("pullRequest");
                                  }}
                                  onOpenDiff={(path) => {
                                    focusSession(session);
                                    setSidePane("review");
                                    setReviewFocus(path ? { path, nonce: Date.now() } : undefined);
                                  }}
                                  onStart={(mode) => startInSession(session, mode)}
                                  onRetryPending={() => retryPending(session)}
                                  onDismissPending={() => closeTileNow(session)}
                                  onReviewSetup={() => reviewSetup(session.worktreeId)}
                                  onShowSetupOutput={() => showSetupOutput(session.worktreeId)}
                                  onRetrySetup={() => void retrySetup(session.worktreeId)}
                                  onContinueSetup={() => void continueSetup(session.worktreeId)}
                                  onSwitchAgent={
                                    newChatTarget(session)
                                      ? (provider, model, accountId) =>
                                          switchChatAgent(session, provider, model, accountId)
                                      : undefined
                                  }
                                  onDraftChange={(change) => changeDraft(session.sessionId, change)}
                                  onDraftMove={(place) => moveDraft(session.sessionId, place)}
                                  onAddFolder={bridge ? addChatFolder : undefined}
                                  onDraftSend={(message) => sendDraft(session, message)}
                                  onMoveChat={
                                    newChatTarget(session) &&
                                    !sentDrafts.current.has(session.sessionId) &&
                                    !sessionHasMessages(session, projection.messages)
                                      ? (place) => moveChat(session, place)
                                      : undefined
                                  }
                                  onSwitchBranch={
                                    newChatTarget(session) && session.thread
                                      ? (place) => switchChatBranch(session, place)
                                      : undefined
                                  }
                                  onNewChat={newChatTarget(session) ? () => newChatOnBranch(session, true) : undefined}
                                  canCarryContext={canHandOff(session, projection.messages)}
                                  onOpenChat={(threadId) => void openChat(session, threadId)}
                                  onOpenConnectors={openConnectors}
                                  run={runPosition(workbench.groups, session.sessionId)}
                                  runsCard={runsCardFor(session.sessionId)}
                                  onStartRuns={
                                    runPosition(workbench.groups, session.sessionId)
                                      ? undefined
                                      : (request) => startRuns(session, request)
                                  }
                                  onBringIn={session.thread ? (request) => bringIntoChat(session, request) : undefined}
                                  onDiscardGuest={discardGuest}
                                  onRemoveGuest={removeGuest}
                                  onOpenAgent={openAgent}
                                  onBranch={(branch) => branchChat(session, branch)}
                                  onNewChatWithPrompt={(text) => newChatWithPrompt(session, text)}
                                  onAskAside={(question, start) => askAside(session, question, start)}
                                  onCloseAside={closeAside}
                                  sideChatPanel={{
                                    host: sideChatHost,
                                    // Only once the panel holds this chat's tabs, not the chat focus just left.
                                    tabOpen: panelOwner.current === session.sessionId && panelTabs.includes("sideChat"),
                                    onShow: () => setSidePane("sideChat"),
                                    onHide: () => closePanelTab("sideChat"),
                                  }}
                                />
                              )}
                            </DeferredTile>
                          ))}
                          <BoardDividers
                            columns={columns}
                            rows={rows}
                            tall={tall}
                            scrolls={gridScrolls}
                            sizes={boardSizes}
                            onResize={(change) =>
                              updateWorkbench((state) => ({
                                ...state,
                                boardSizes: {
                                  ...state.boardSizes,
                                  [boardShape]: { ...state.boardSizes?.[boardShape], ...change },
                                },
                              }))
                            }
                          />
                        </div>
                      </>
                    )}
                  </section>
                  {workbench.drawerOpen ? (
                    <TerminalDrawer
                      projection={projection}
                      worktree={contextWorktree}
                      sessionId={activeSession?.sessionId}
                      height={shownDrawerHeight}
                      maxHeight={drawerMax}
                      onHeightChange={(drawerHeight) => updateWorkbench((state) => ({ ...state, drawerHeight }))}
                      autoStart={drawerAutoStart}
                      onClose={() => updateWorkbench((state) => ({ ...state, drawerOpen: false }))}
                    />
                  ) : null}
                </div>
                {sidePane ? (
                  <WorkspaceSidePane
                    sidePane={sidePane}
                    panelTabs={panelTabs}
                    shownPanelWidth={shownPanelWidth}
                    panelMax={panelMax}
                    setPanelWidth={setPanelWidth}
                    launcherItems={launcherItems}
                    shortcuts={shortcuts}
                    filesTabsHost={filesTabsHost}
                    setFilesTabsHost={setFilesTabsHost}
                    terminalTabsHost={terminalTabsHost}
                    setTerminalTabsHost={setTerminalTabsHost}
                    terminalRequest={terminalRequest}
                    setSideChatHost={setSideChatHost}
                    setSidePane={setSidePane}
                    closePanelTab={closePanelTab}
                    setPanelMenuOpen={setPanelMenuOpen}
                    projection={projection}
                    contextWorktree={contextWorktree}
                    activeSession={activeSession}
                    filesWorktree={files.worktree}
                    filesFocus={filesFocus}
                    askAgent={askAgent}
                    openFilesInProject={openFilesInProject}
                    openQuickOpen={openQuickOpen}
                    setReviewFocus={setReviewFocus}
                    // A native browser page would show over the open machine too.
                    overlayOpen={overlayOpen || framedMachineId !== undefined}
                    panelMenuOpen={panelMenuOpen}
                    browserReveal={contextWorktree && browserReveals[contextWorktree.worktreeId]}
                    onBrowserRevealed={forgetBrowserReveal}
                    browserOpen={browserOpen}
                    showAgent={showAgent}
                    showSent={showSent}
                    openBrowserInProject={openBrowserInProject}
                    groups={workbench.groups}
                    mobileReveal={mobileReveal}
                    mobileDevServers={mobileDevServers}
                    mobilePopOutRequest={mobilePopOutRequest}
                    onPopOutRequestDone={() => setMobilePopOutRequest(undefined)}
                    openTerminalDrawer={openTerminalDrawer}
                    reviewFocus={reviewFocus}
                  />
                ) : null}
              </div>
            )}
            {framedMachineId ? null : topbar}
            {framed && bridge?.machine ? (
              <MachineFrameView
                key={framed.machineId}
                machine={bridge.machine}
                framed={framed}
                frameRef={machineFrames.frameRef}
                onBack={machineFrames.back}
              />
            ) : null}
            {/* The sidebar's switch sits in the main panel's corner, by the chat's title, open or closed. A framed remote page uses the parent window's switch. */}
            {isMachineFrame() ? null : (
              <div className={`columns-lead${sidebarOpen ? "" : " is-sidebar-hidden"}`}>
                <IconButton
                  label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
                  icon="panelLeft"
                  shortcut={shortcuts.toggleSidebar}
                  onClick={toggleSidebar}
                />
                {/* Buddies and Pull requests are pages, not chats: their corner keeps only the switch. */}
                {!sidebarOpen && hasProjects && !buddyView && !pullView && !framedMachineId ? (
                  <IconButton
                    label="New chat"
                    icon="squarePen"
                    shortcut={shortcuts.newAgent}
                    onClick={() => openNewAgent()}
                  />
                ) : null}
              </div>
            )}
          </main>
          <ErrorBoundary label="Dialog">
            <Suspense fallback={null}>
              {paletteOpen ? (
                <CommandPalette
                  commands={framed ? commands.map(leavingFrame) : commands}
                  onClose={() => setPaletteOpen(false)}
                />
              ) : null}
              {quickOpen && contextWorktree ? (
                <QuickOpen
                  worktreeId={contextWorktree.worktreeId}
                  branch={contextWorktree.branch}
                  onOpen={(location) => openFile({ worktreeId: contextWorktree.worktreeId, ...location })}
                  onClose={() => setQuickOpen(false)}
                />
              ) : null}
              {legacyImportBatchId && projection && (
                <LegacyImportDialog
                  projection={projection}
                  batchId={legacyImportBatchId}
                  onImport={(selected) => void importLegacyRecords(selected)}
                  onRollback={() => void rollbackLegacyImport()}
                  onClose={() => setLegacyImportBatchId(undefined)}
                />
              )}
              {helpOpen && (
                <HelpDialog
                  version={version}
                  onSupportBundle={() => {
                    setHelpOpen(false);
                    void exportSupportBundle();
                  }}
                  onImportLegacy={() => {
                    setHelpOpen(false);
                    void startLegacyImport();
                  }}
                  onOpenUpdates={
                    updates.available
                      ? () => {
                          setHelpOpen(false);
                          openSettings("updates");
                        }
                      : undefined
                  }
                  onClose={() => setHelpOpen(false)}
                />
              )}
              {settingsSection ? (
                <ErrorBoundary label="Settings">
                  <Suspense fallback={null}>
                    <SettingsDialog
                      key={settingsKey}
                      projection={projection}
                      initialProjectId={contextProject?.projectId}
                      initialSection={settingsSection}
                      integrationsView={integrationsView}
                      focusConnector={focusConnector}
                      notifications={{
                        settings: notifications.settings,
                        update: (patch) => void notifications.update(patch),
                      }}
                      updates={updates}
                      onRestartToUpdate={restartToUpdate}
                      onSignIn={signInAccount}
                      onAddProject={() => void openProject({ startAgent: false })}
                      onRemoveProject={removeProject}
                      onRunSetup={() => {
                        setSettingsSection(undefined);
                        setWelcomeOpen(true);
                      }}
                      onClose={() => setSettingsSection(undefined)}
                    />
                  </Suspense>
                </ErrorBoundary>
              ) : null}
              {closeRequest && projection && (
                <CloseAgentDialog
                  title={sessionTitle(closeRequest, projection.messages, projection.providers)}
                  provider={
                    sessionAgentName(closeRequest) ?? providerDisplayName(closeRequest.provider, projection.providers)
                  }
                  onStopAndClose={() => {
                    const session = closeRequest;
                    setCloseRequest(undefined);
                    void stopSession(session);
                    closeTileNow(session);
                  }}
                  onKeepRunning={() => {
                    const session = closeRequest;
                    setCloseRequest(undefined);
                    closeTileNow(session);
                  }}
                  onCancel={() => setCloseRequest(undefined)}
                />
              )}
              {deleteRequest && projection && (
                <DeleteAgentDialog
                  title={sessionTitle(deleteRequest, projection.messages, projection.providers)}
                  provider={
                    sessionAgentName(deleteRequest) ?? providerDisplayName(deleteRequest.provider, projection.providers)
                  }
                  running={sessionStopCommands(deleteRequest).length > 0}
                  worktree={deletableWorktree(projection, sessions, deleteRequest)}
                  onDelete={(removeWorktree) => {
                    const session = deleteRequest;
                    setDeleteRequest(undefined);
                    void deleteSession(session, removeWorktree);
                  }}
                  onCancel={() => setDeleteRequest(undefined)}
                />
              )}
              {renaming && projection ? (
                <RenameAgentDialog
                  current={sessionAgentName(renaming)}
                  agent={renameSubtitle(renaming, projection)}
                  problem={(name) =>
                    agentNameProblem(projection, findWorktree(renaming.worktreeId)?.projectId, name, renaming)
                  }
                  onRename={(name) => renameSession(renaming, name)}
                  onCancel={() => setRenameRequestId(undefined)}
                />
              ) : null}
              {handing && handingId && projection ? (
                <Suspense fallback={null}>
                  <HandChatDialog
                    projection={projection}
                    chat={{
                      id: handingId,
                      title:
                        sessionAgentName(handing) ?? sessionTitle(handing, projection.messages, projection.providers),
                      project: projection.projects.find(
                        (entry) => entry.projectId === findWorktree(handing.worktreeId)?.projectId,
                      )?.name,
                    }}
                    onClose={() => setHandRequestId(undefined)}
                    onSent={(pageId) => {
                      setHandRequestId(undefined);
                      openBuddies(pageId);
                    }}
                  />
                </Suspense>
              ) : null}
              {actionRequest ? (
                <PluginActionDialog
                  action={actionRequest.action}
                  pluginName={actionRequest.pluginName}
                  origin={actionRequest.origin}
                  canRemember={actionRequest.key !== undefined}
                  onRun={(remember) => {
                    const { action, key } = actionRequest;
                    setActionRequest(undefined);
                    if (remember && key) rememberActionApproval(key);
                    void startPluginAction(action);
                  }}
                  onCancel={() => setActionRequest(undefined)}
                />
              ) : null}
              {handoffSession && handoffWorktree && projection ? (
                <Suspense fallback={null}>
                  <HandoffDialog
                    projection={projection}
                    session={handoffSession}
                    worktree={handoffWorktree}
                    onClose={() => setHandoffRequest(undefined)}
                    onSubmit={(request) => submitHandoff(handoffSession, request)}
                  />
                </Suspense>
              ) : null}

              {moveRequest && bridge?.machine && moveApi ? (
                <Suspense fallback={null}>
                  <MoveDialog
                    machine={bridge.machine}
                    move={moveApi}
                    request={moveRequest}
                    providers={projection?.providers}
                    onClose={() => setMoveRequest(undefined)}
                  />
                </Suspense>
              ) : null}

              {compareGroup ? (
                <ErrorBoundary label="Compare runs">
                  <Suspense fallback={null}>
                    <CompareRunsDialog
                      group={compareGroup}
                      sessions={sessions}
                      onViewDiff={(session) => {
                        setCompareGroupId(undefined);
                        focusSession(session);
                        setSidePane("review");
                        setReviewFocus(undefined);
                      }}
                      onOpenChat={(session) => {
                        setCompareGroupId(undefined);
                        focusSession(session);
                      }}
                      onStop={(session) => void stopSession(session)}
                      onAskReviewer={
                        compareSource
                          ? (question, context) =>
                              askAside(compareSource, question, { threadId: makeCommandId(), context })
                          : undefined
                      }
                      onReviewerDone={closeAside}
                      onVerdict={(verdict) => saveVerdict(compareGroup.groupId, verdict)}
                      onKeep={(session) => setKeepRequest({ group: compareGroup, session })}
                      onKeepParts={(session, parts) => setKeepRequest({ group: compareGroup, session, parts })}
                      onOpenPreview={(session, url) => {
                        // The browser page is drawn over the window, so Compare closes to show it.
                        setCompareGroupId(undefined);
                        focusSession(session);
                        setBrowserOpen({ url, worktreeId: session.worktreeId, key: Date.now() });
                        setSidePane("browser");
                      }}
                      onClose={() => setCompareGroupId(undefined)}
                    />
                  </Suspense>
                </ErrorBoundary>
              ) : null}
              {keepRequest && projection ? (
                <KeepRunDialog
                  index={keepRequest.group.sessionIds.indexOf(keepRequest.session.sessionId) + 1}
                  count={keepRequest.group.sessionIds.length}
                  branch={findWorktree(keepRequest.session.worktreeId)?.branch ?? "its worktree"}
                  discarded={keepRunCleanup(projection, sessions, keepRequest.group, keepRequest.session.sessionId).map(
                    ({ session, worktree }) => ({
                      title: `Run ${keepRequest.group.sessionIds.indexOf(session.sessionId) + 1}, ${providerDisplayName(session.provider, projection.providers)}`,
                      branch: worktree?.branch,
                    }),
                  )}
                  brought={(keepRequest.parts ?? []).flatMap(({ from, paths }) =>
                    paths.map((path) => ({
                      path,
                      from: `run ${keepRequest.group.sessionIds.indexOf(from.sessionId) + 1}`,
                    })),
                  )}
                  stacked={compareGroup !== undefined}
                  onKeep={() => void keepRun(keepRequest.group, keepRequest.session, keepRequest.parts)}
                  onCancel={() => setKeepRequest(undefined)}
                />
              ) : null}
              {cloneOpen ? (
                <CloneDialog
                  nearProject={(contextProject ?? projection?.projects[0])?.path}
                  onClose={() => {
                    cloneTyped.current = undefined;
                    setCloneOpen(false);
                  }}
                  onCloned={async (path) => {
                    setCloneOpen(false);
                    const typed = cloneTyped.current;
                    cloneTyped.current = undefined;
                    if (typed) {
                      await openFirstChat({ path, name: path.split(/[\\/]/u).at(-1) ?? path }, typed);
                      return;
                    }
                    const added = await registerProjectPath(path);
                    if ("error" in added) {
                      if (!added.late) showError(added.error);
                    } else showAddedProject(added.project, { startAgent: true, existing: added.existing });
                  }}
                />
              ) : null}
              {worktreeDialogProject && (
                <WorktreeDialog
                  onClose={() => setWorktreeDialogProject(undefined)}
                  onSubmit={(branch, baseRef) => void submitWorktree(worktreeDialogProject, branch, baseRef)}
                />
              )}
              {welcomeOpen && projection && (
                <ErrorBoundary label="Welcome">
                  <Suspense fallback={null}>
                    <WelcomeDialog
                      projection={projection}
                      dispatch={dispatch}
                      pickFolder={bridge?.dialog?.openProject}
                      registerProjectPath={registerProjectPath}
                      onStart={async (request) => {
                        const current = projectionRef.current;
                        if (!current) return "The runtime is not connected.";
                        // The checkout may have been added a moment ago, after this render's projection.
                        const checkout = await ensureCheckout(dispatch, current, request.project);
                        if ("error" in checkout) return checkout.error;
                        const accountId = launchAccountId(
                          accounts,
                          request.provider,
                          undefined,
                          readAppSettings().accountsOff,
                        );
                        const failure = await submitNewAgent({
                          ...request,
                          placement: { kind: "existing", worktreeId: checkout.worktreeId },
                          ...(accountId ? { accountId } : {}),
                        });
                        if (!failure) setSelectedProjectId(request.project.projectId);
                        return failure;
                      }}
                      onDone={() => setWelcomeOpen(false)}
                    />
                  </Suspense>
                </ErrorBoundary>
              )}
              {newAgentProject && projection && (
                <NewAgentDialog
                  projection={projection}
                  initialProject={
                    newAgentProject === "default"
                      ? (selectedProject ?? contextProject ?? projection.projects[0])
                      : newAgentProject
                  }
                  initialWorktreeId={selectedWorktreeId ?? contextWorktree?.worktreeId}
                  prefill={issueStart?.prefill}
                  onClose={() => {
                    setNewAgentProject(undefined);
                    setIssueStart(undefined);
                  }}
                  accounts={accounts}
                  dispatch={dispatch}
                  onSubmit={submitNewAgent}
                />
              )}
              {issuesProject && projection ? (
                <Suspense fallback={null}>
                  <IssuesDialog
                    projection={projection}
                    initialProject={
                      issuesProject === "default" ? (contextProject ?? projection.projects[0]) : issuesProject
                    }
                    attach={issueAttach !== undefined}
                    onClose={() => {
                      setIssuesProject(undefined);
                      setIssueAttach(undefined);
                    }}
                    onConnectLinear={() => {
                      setIssuesProject(undefined);
                      setIssueAttach(undefined);
                      openSettings("issues");
                    }}
                    onStart={(project, issue) => {
                      const { source, key, reference, title, url } = issue;
                      setIssuesProject(undefined);
                      if (issueAttach) {
                        issueAttach.onPick(issue);
                        setIssueAttach(undefined);
                        return;
                      }
                      setIssueStart({
                        link: { source, key, reference, title, url },
                        prefill: { issue: { source, key, reference, title }, prompt: issuePrompt(issue) },
                      });
                      setNewAgentProject(project);
                    }}
                    onStartWithoutIssue={(project) => {
                      setIssuesProject(undefined);
                      setNewAgentProject(project);
                    }}
                  />
                </Suspense>
              ) : null}
              {promptManager && projection ? (
                <PromptsDialog
                  project={
                    projection.projects.find((project) => project.projectId === promptManager.projectId) ??
                    contextProject
                  }
                  initialDraft={promptManager.draft}
                  onClose={() => setPromptManager(undefined)}
                />
              ) : null}
              {setupApproval && projection ? (
                <SetupApprovalDialog
                  key={setupDeferKey(setupApproval)}
                  setup={setupApproval}
                  project={projection.projects.find((project) => project.projectId === setupApproval.projectId)}
                  worktree={findWorktree(setupApproval.worktreeId)}
                  onRespond={(decision) => respondToSetup(setupApproval, decision)}
                  onDefer={() => deferSetup(setupApproval)}
                />
              ) : null}
              {agentTrustProjectId && projection ? (
                <AgentTrustDialog
                  key={agentTrustProjectId}
                  project={projection.projects.find((project) => project.projectId === agentTrustProjectId)}
                  onTrust={() => trustAgents(agentTrustProjectId)}
                  onDecline={() => answerTrust(agentTrustProjectId, false)}
                />
              ) : null}
              {reachRequest ? (
                <AgentReachDialog key={reachRequest.requestId} request={reachRequest} onAnswer={answerReach} />
              ) : null}
              {restartConfirm && readyUpdate ? (
                <RestartToUpdateDialog
                  version={readyUpdate.version}
                  busyCount={busyAgents}
                  onRestart={() => {
                    setRestartConfirm(false);
                    void updates.install();
                  }}
                  onCancel={() => setRestartConfirm(false)}
                />
              ) : null}
              {whatsNew ? (
                <Suspense fallback={null}>
                  <WhatsNewDialog
                    whatsNew={whatsNew}
                    bridge={bridge}
                    onOpenRelease={() => void updates.openReleasePage()}
                    onClose={updates.dismissWhatsNew}
                  />
                </Suspense>
              ) : null}
              {themeEditorOpen ? (
                <ErrorBoundary label="Theme editor">
                  <Suspense fallback={null}>
                    <ThemeEditor />
                  </Suspense>
                </ErrorBoundary>
              ) : null}
            </Suspense>
          </ErrorBoundary>
          <DesktopWarnings bridge={bridge} />
          <TooltipLayer />
        </div>
      </FileIndexProvider>
    </ShellContexts>
  );
}
