import type { RuntimeProjection, WorktreeProjection } from "@zli-v2/contracts";
import { Suspense } from "react";

import type { BrowserOpenRequest, BrowserReveal } from "../browser/BrowserPane.js";
import type { AskAgentTarget, FilesFocus } from "../files/FilesPane.js";
import type { MobileReveal } from "../mobile/MobilePane.js";
import type { ReviewFocus } from "../review/ReviewPane.js";
import type { SentNotice } from "../review/SendToAgentButton.js";
import { getBridge } from "../runtime/bridge.js";
import { isRemoteMachine } from "../runtime/machine.js";
import { type RunGroup, runPosition } from "../sessions/bestOf.js";
import type { AgentSession } from "../sessions/sessions.js";
import { TerminalDrawer } from "../terminal/TerminalDrawer.js";
import { ErrorBoundary } from "../ui/ErrorBoundary.js";
import { LoadingState } from "../ui/Pane.js";
import { shortcutText } from "../ui/shortcuts.js";
import { PanelResizer } from "../workspace/PanelResizer.js";
import type { useShortcuts } from "./keybindings.js";
import type { launcherItems as buildLauncherItems } from "./launcherItems.js";
import { BrowserPane, FilesPane, MachineAppPane, MobilePane, PullRequestPane, ReviewPane } from "./lazyPanes.js";
import { PanelStart, PanelTabs } from "./PanelTabs.js";
import { LoadingFilesPane } from "./ShellStates.js";
import { panelIcon } from "./shellLayout.js";
import { type SidePane, sidePaneLabel, sidePaneShortcut } from "./Topbar.js";

export type WorkspaceSidePaneProps = {
  sidePane: SidePane;
  panelTabs: readonly SidePane[];
  shownPanelWidth: number;
  panelMax: number;
  setPanelWidth(width: number): void;
  launcherItems: ReturnType<typeof buildLauncherItems>;
  shortcuts: ReturnType<typeof useShortcuts>;
  filesTabsHost: HTMLSpanElement | null;
  setFilesTabsHost(el: HTMLSpanElement | null): void;
  terminalTabsHost: HTMLSpanElement | null;
  setTerminalTabsHost(el: HTMLSpanElement | null): void;
  terminalRequest: number;
  /** Where the chat in focus puts its side question while the Side question tab is open. */
  setSideChatHost(el: HTMLDivElement | null): void;
  setSidePane(pane: SidePane): void;
  closePanelTab(pane: SidePane): void;
  setPanelMenuOpen(open: boolean): void;
  projection: RuntimeProjection;
  contextWorktree: WorktreeProjection | undefined;
  activeSession: AgentSession | undefined;
  filesWorktree: WorktreeProjection | undefined;
  filesFocus: FilesFocus | undefined;
  askAgent: AskAgentTarget | undefined;
  openFilesInProject(projectId: string): Promise<void>;
  openQuickOpen(): void;
  setReviewFocus(focus: ReviewFocus): void;
  overlayOpen: boolean;
  panelMenuOpen: boolean;
  browserReveal: BrowserReveal | undefined;
  onBrowserRevealed: (reveal: BrowserReveal) => void;
  browserOpen: BrowserOpenRequest | undefined;
  showAgent(target: string): void;
  showSent(notice: SentNotice): void;
  openBrowserInProject(projectId: string): Promise<void>;
  groups: readonly RunGroup[];
  mobileReveal: MobileReveal | undefined;
  mobileDevServers: readonly { port: number; url: string; name?: string | undefined }[];
  mobilePopOutRequest: number | undefined;
  onPopOutRequestDone(): void;
  openTerminalDrawer(): void;
  reviewFocus: ReviewFocus | undefined;
};

export function WorkspaceSidePane({
  sidePane,
  panelTabs,
  shownPanelWidth,
  panelMax,
  setPanelWidth,
  launcherItems,
  shortcuts,
  filesTabsHost,
  setFilesTabsHost,
  terminalTabsHost,
  setTerminalTabsHost,
  terminalRequest,
  setSideChatHost,
  setSidePane,
  closePanelTab,
  setPanelMenuOpen,
  projection,
  contextWorktree,
  activeSession,
  filesWorktree,
  filesFocus,
  askAgent,
  openFilesInProject,
  openQuickOpen,
  setReviewFocus,
  overlayOpen,
  panelMenuOpen,
  browserReveal,
  onBrowserRevealed,
  browserOpen,
  showAgent,
  showSent,
  openBrowserInProject,
  groups,
  mobileReveal,
  mobileDevServers,
  mobilePopOutRequest,
  onPopOutRequestDone,
  openTerminalDrawer,
  reviewFocus,
}: WorkspaceSidePaneProps) {
  const remote = isRemoteMachine() ? getBridge()?.machine : undefined;
  return (
    <>
      <PanelResizer width={shownPanelWidth} max={panelMax} onChange={setPanelWidth} />
      <aside
        className="tool-panel"
        // The drawer at the bottom is the "Terminal panel"; this one is the right panel's own.
        aria-label={sidePane === "terminal" ? "Terminal side panel" : `${sidePaneLabel[sidePane]} panel`}
        style={{ width: shownPanelWidth }}
      >
        <div className="panel-tabs">
          <PanelTabs
            tabs={panelTabs.map((pane) => ({
              id: pane,
              label: sidePaneLabel[pane],
              icon: panelIcon(pane),
            }))}
            active={sidePane}
            items={launcherItems}
            shortcutFor={(id) =>
              id in sidePaneShortcut
                ? shortcutText(shortcuts[sidePaneShortcut[id as keyof typeof sidePaneShortcut]])
                : undefined
            }
            slots={{ files: setFilesTabsHost, terminal: setTerminalTabsHost }}
            onSelect={(pane) => setSidePane(pane as SidePane)}
            onClose={(pane) => closePanelTab(pane as SidePane)}
            onMenuChange={setPanelMenuOpen}
          />
        </div>
        <div className="panel-body">
          <div className="panel-main">
            {sidePane === "start" ? <PanelStart items={launcherItems} /> : null}
            {/* Files and the terminal stay put while another tab shows, so their own tabs stay in the
              strip and a shell keeps running where it was. */}
            {sidePane === "terminal" || panelTabs.includes("terminal") ? (
              <div className="panel-keep" hidden={sidePane !== "terminal"}>
                <TerminalDrawer
                  place="side"
                  projection={projection}
                  worktree={contextWorktree}
                  sessionId={activeSession?.sessionId}
                  tabsHost={terminalTabsHost}
                  newRequest={terminalRequest}
                  // Kept mounted behind other panels: only the shown terminal starts a shell for a chat.
                  autoStart={sidePane === "terminal"}
                  onClose={() => closePanelTab("terminal")}
                />
              </div>
            ) : null}
            {sidePane === "files" || panelTabs.includes("files") ? (
              <div className="panel-keep" hidden={sidePane !== "files"}>
                <Suspense fallback={<LoadingFilesPane />}>
                  <FilesPane
                    worktree={filesWorktree}
                    shown={sidePane === "files"}
                    tabsHost={filesTabsHost}
                    onLastClosed={() => closePanelTab("files")}
                    focus={filesFocus}
                    askAgent={askAgent}
                    projects={projection?.projects}
                    onOpenProject={openFilesInProject}
                    onQuickOpen={openQuickOpen}
                    onOpenDiff={(path) => {
                      setSidePane("review");
                      setReviewFocus({ path, nonce: Date.now() });
                    }}
                  />
                </Suspense>
              </div>
            ) : null}
            {/* The chat in focus fills this with its side question, and keeps it while another tab shows. */}
            {sidePane === "sideChat" || panelTabs.includes("sideChat") ? (
              <div className="panel-keep side-chat-host" hidden={sidePane !== "sideChat"} ref={setSideChatHost} />
            ) : null}
            {sidePane === "start" ||
            sidePane === "terminal" ||
            sidePane === "files" ||
            sidePane === "sideChat" ? null : sidePane === "browser" && remote ? (
              <ErrorBoundary key="machine-app" label="Browser">
                <Suspense fallback={<LoadingState label="Loading browser" />}>
                  <MachineAppPane machine={remote} covered={overlayOpen || panelMenuOpen} openRequest={browserOpen} />
                </Suspense>
              </ErrorBoundary>
            ) : sidePane === "browser" ? (
              <ErrorBoundary key="browser" label="Browser">
                <Suspense fallback={<LoadingState label="Loading browser" />}>
                  <BrowserPane
                    worktree={contextWorktree}
                    obscured={overlayOpen || panelMenuOpen}
                    reveal={browserReveal}
                    onRevealed={onBrowserRevealed}
                    openRequest={browserOpen}
                    onShowAgent={showAgent}
                    onNotice={showSent}
                    projects={projection?.projects}
                    onOpenProject={openBrowserInProject}
                    showBranch={!!activeSession && runPosition(groups, activeSession.sessionId) !== undefined}
                  />
                </Suspense>
              </ErrorBoundary>
            ) : sidePane === "pullRequest" ? (
              <ErrorBoundary key="pullRequest" label="Pull request">
                <Suspense fallback={<LoadingState label="Loading pull request" />}>
                  <PullRequestPane
                    worktree={contextWorktree}
                    onOpenChanges={() => setSidePane("review")}
                    onShowAgent={showAgent}
                  />
                </Suspense>
              </ErrorBoundary>
            ) : sidePane === "mobile" ? (
              <ErrorBoundary key="mobile" label="Mobile">
                <Suspense fallback={<LoadingState label="Loading mobile" />}>
                  <MobilePane
                    reveal={mobileReveal}
                    devServers={mobileDevServers}
                    worktreeId={contextWorktree?.worktreeId}
                    worktreeName={contextWorktree?.branch}
                    popOutRequest={mobilePopOutRequest}
                    onPopOutRequestDone={onPopOutRequestDone}
                    onOpenTerminal={openTerminalDrawer}
                  />
                </Suspense>
              </ErrorBoundary>
            ) : (
              <ErrorBoundary key="review" label="Changes">
                <Suspense fallback={<LoadingState label="Loading the changes" />}>
                  <ReviewPane
                    worktree={contextWorktree}
                    focus={reviewFocus}
                    onShowAgent={showAgent}
                    onNotice={showSent}
                  />
                </Suspense>
              </ErrorBoundary>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
