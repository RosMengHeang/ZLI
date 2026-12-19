// @vitest-environment jsdom

import {
  EnvironmentId,
  isWorktreeSetupBlocking,
  ProjectId,
  type RuntimeProjection,
  TerminalId,
  WorktreeId,
  type WorktreeSetupProjection,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { AgentTile } from "../sessions/AgentTile.js";
import type { AgentSession } from "../sessions/sessions.js";
import { updateAppSettings } from "../settings/appSettings.js";
import { Sidebar } from "../sidebar/Sidebar.js";
import { SetupApprovalDialog } from "./SetupApprovalDialog.js";
import { setupBadge, setupProgress, setupRetryLabel } from "./setup.js";

const bridge = {
  runtime: {
    dispatch: async () => undefined,
    getProjection: async () => undefined,
    onProjection: () => () => undefined,
  },
} as unknown as ZliBridge;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mountedRoots = new Set<Root>();
const noop = () => undefined;

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const checkoutId = WorktreeId.parse("00000000-0000-4000-8000-000000000011");
const featureId = WorktreeId.parse("00000000-0000-4000-8000-000000000012");
const terminalId = TerminalId.parse("00000000-0000-4000-8000-000000000013");

beforeEach(() => {
  updateAppSettings((current) => ({ ...current, compactChats: false, sidebarView: "projects" }));
});

afterEach(async () => {
  for (const root of [...mountedRoots]) {
    mountedRoots.delete(root);
    await act(async () => {
      root.unmount();
    });
  }
  document.body.replaceChildren();
  window.localStorage.clear();
});

function makeProjection(
  setup: WorktreeSetupProjection | undefined,
  worktreeStatus: RuntimeProjection["worktrees"][number]["status"] = "ready",
): RuntimeProjection {
  return {
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
      label: "Local",
      protocolVersion: 1,
      capabilities: {
        worktrees: true,
        terminals: true,
        browser: true,
        eventReplay: true,
      },
    },
    projects: [{ projectId, path: "/work/repo", name: "repo" }],
    worktrees: [
      {
        worktreeId: checkoutId,
        projectId,
        path: "/work/repo",
        branch: "main",
        kind: "checkout",
        status: "ready",
      },
      {
        worktreeId: featureId,
        projectId,
        path: "/work/repo-wt/feature",
        branch: "feature/setup",
        kind: "worktree",
        status: worktreeStatus,
        ...(worktreeStatus === "failed" ? { errorMessage: "git worktree add failed" } : {}),
      },
    ],
    worktreeSetups: setup ? [setup] : [],
    threads: [],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
  };
}

function makeSetup(overrides: Partial<WorktreeSetupProjection> = {}): WorktreeSetupProjection {
  return {
    worktreeId: featureId,
    projectId,
    status: "failed",
    commands: ["pnpm install", "pnpm db:migrate", "pnpm build"],
    commandsHash: "hash-1",
    copied: [".env"],
    skipped: [],
    copyDone: true,
    completedCommands: 1,
    commandIndex: 1,
    terminalId,
    exitCode: 2,
    errorMessage: "Setup command 2 of 3 exited with code 2: pnpm db:migrate",
    ...overrides,
  };
}

async function mount(node: React.ReactNode): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mountedRoots.add(root);
  await act(async () => {
    root.render(<RuntimeProvider bridge={bridge}>{node}</RuntimeProvider>);
  });
  return host;
}

describe("worktree setup recovery UI", () => {
  it("maps setup states to badges, labels, and blocking checks", () => {
    const failed = makeSetup({ status: "failed" });
    expect(isWorktreeSetupBlocking(failed)).toBe(true);
    expect(setupBadge({ status: "ready" }, failed)).toEqual({ label: "Setup failed", tone: "danger" });
    expect(setupRetryLabel(failed)).toBe("Retry setup");

    const continued = makeSetup({ status: "failed", continued: true });
    expect(isWorktreeSetupBlocking(continued)).toBe(false);
    expect(setupBadge({ status: "ready" }, continued)).toEqual({ label: "Setup bypassed", tone: "muted" });

    const interrupted = makeSetup({
      status: "interrupted",
      errorMessage: "ZLI closed while running setup command 2 of 3: pnpm db:migrate",
    });
    expect(isWorktreeSetupBlocking(interrupted)).toBe(true);
    expect(setupBadge({ status: "ready" }, interrupted)).toEqual({ label: "Setup interrupted", tone: "attention" });
    expect(setupRetryLabel(interrupted)).toBe("Resume setup");
    expect(setupProgress(interrupted)).toContain("ZLI closed");

    const waitingAfterRestart = makeSetup({ status: "waiting", errorMessage: undefined });
    expect(isWorktreeSetupBlocking(waitingAfterRestart)).toBe(true);
    expect(setupBadge({ status: "ready" }, waitingAfterRestart)).toEqual({
      label: "Needs approval",
      tone: "attention",
    });
  });

  it("shows Retry setup, Setup output, and Continue anyway in Sidebar when setup fails", async () => {
    const onRetrySetup = vi.fn();
    const onShowSetupOutput = vi.fn();
    const onContinueSetup = vi.fn();
    const proj = makeProjection(makeSetup({ status: "failed" }));

    const host = await mount(
      <Sidebar
        projection={proj}
        sessions={[]}
        activeSessionId={undefined}
        backgroundSessionIds={new Set()}
        activeWorktreeId={featureId}
        onSelectSession={noop}
        onDeleteSession={noop}
        onSelectWorktree={noop}
        onNewAgent={noop}
        onOpenProject={noop}
        onRemoveProject={async () => undefined}
        onRenameProject={noop}
        onWorktreeAction={noop}
        onReviewSetup={noop}
        onShowSetupOutput={onShowSetupOutput}
        onRetrySetup={onRetrySetup}
        onContinueSetup={onContinueSetup}
        onOpenSettings={noop}
        onOpenUsage={noop}
      />,
    );

    const buttons = [...host.querySelectorAll("button")];
    const retryBtn = buttons.find((button) => button.textContent?.trim() === "Retry setup");
    const outputBtn = buttons.find((button) => button.textContent?.trim() === "Setup output");
    const continueBtn = buttons.find((button) => button.textContent?.trim() === "Continue anyway");

    expect(retryBtn).toBeDefined();
    expect(outputBtn).toBeDefined();
    expect(continueBtn).toBeDefined();

    await act(async () => {
      retryBtn?.click();
      outputBtn?.click();
      continueBtn?.click();
    });

    expect(onRetrySetup).toHaveBeenCalledTimes(1);
    expect(onShowSetupOutput).toHaveBeenCalledTimes(1);
    expect(onContinueSetup).toHaveBeenCalledTimes(1);
  });

  it("shows Resume setup for interrupted setup and keeps Git worktree creation Retry intact", async () => {
    const onRetrySetup = vi.fn();
    const onWorktreeAction = vi.fn();

    const interruptedHost = await mount(
      <Sidebar
        projection={makeProjection(makeSetup({ status: "interrupted" }))}
        sessions={[]}
        activeSessionId={undefined}
        backgroundSessionIds={new Set()}
        activeWorktreeId={featureId}
        onSelectSession={noop}
        onDeleteSession={noop}
        onSelectWorktree={noop}
        onNewAgent={noop}
        onOpenProject={noop}
        onRemoveProject={async () => undefined}
        onRenameProject={noop}
        onWorktreeAction={onWorktreeAction}
        onReviewSetup={noop}
        onShowSetupOutput={noop}
        onRetrySetup={onRetrySetup}
        onContinueSetup={noop}
        onOpenSettings={noop}
        onOpenUsage={noop}
      />,
    );

    const resumeBtn = [...interruptedHost.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Resume setup",
    );
    expect(resumeBtn).toBeDefined();
    expect(
      [...interruptedHost.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Review setup"),
    ).toBeUndefined();

    const failedWorktreeHost = await mount(
      <Sidebar
        projection={makeProjection(undefined, "failed")}
        sessions={[]}
        activeSessionId={undefined}
        backgroundSessionIds={new Set()}
        activeWorktreeId={featureId}
        onSelectSession={noop}
        onDeleteSession={noop}
        onSelectWorktree={noop}
        onNewAgent={noop}
        onOpenProject={noop}
        onRemoveProject={async () => undefined}
        onRenameProject={noop}
        onWorktreeAction={onWorktreeAction}
        onReviewSetup={noop}
        onShowSetupOutput={noop}
        onRetrySetup={onRetrySetup}
        onContinueSetup={noop}
        onOpenSettings={noop}
        onOpenUsage={noop}
      />,
    );

    const worktreeRetry = [...failedWorktreeHost.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Retry",
    );
    expect(worktreeRetry).toBeDefined();
    await act(async () => {
      worktreeRetry?.click();
    });
    expect(onWorktreeAction).toHaveBeenCalledWith(expect.objectContaining({ worktreeId: featureId }), "retry");
  });

  it("pauses queued AgentTile on setup failure and offers Retry setup, Setup output, and Continue anyway", async () => {
    const onRetrySetup = vi.fn();
    const onShowSetupOutput = vi.fn();
    const onContinueSetup = vi.fn();
    const proj = makeProjection(makeSetup({ status: "failed" }));
    const pendingSession: AgentSession = {
      sessionId: "00000000-0000-4000-8000-000000000099",
      provider: "codex",
      worktreeId: featureId,
      mode: "chat",
      status: "starting",
      pending: {
        sessionId: "00000000-0000-4000-8000-000000000099",
        provider: "codex",
        worktreeId: featureId,
        mode: "chat",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    };

    const host = await mount(
      <AgentTile
        session={pendingSession}
        worktree={proj.worktrees[1]}
        projection={proj}
        active
        maximized={false}
        canMaximize={false}
        onFocus={noop}
        onToggleMaximize={noop}
        onStop={noop}
        onClose={noop}
        onOpenDiff={noop}
        onStart={async () => undefined}
        onRetryPending={noop}
        onDismissPending={noop}
        onReviewSetup={noop}
        onShowSetupOutput={onShowSetupOutput}
        onRetrySetup={onRetrySetup}
        onContinueSetup={onContinueSetup}
      />,
    );

    expect(host.textContent).toContain("Setup failed in feature/setup");
    expect(host.textContent).toContain("is paused until setup finishes or you continue anyway.");
    const buttons = [...host.querySelectorAll("button")];
    const retryBtn = buttons.find((button) => button.textContent?.trim() === "Retry setup");
    const outputBtn = buttons.find((button) => button.textContent?.trim() === "Setup output");
    const continueBtn = buttons.find((button) => button.textContent?.trim() === "Continue anyway");
    expect(retryBtn).toBeDefined();
    expect(outputBtn).toBeDefined();
    expect(continueBtn).toBeDefined();

    await act(async () => {
      retryBtn?.click();
      outputBtn?.click();
      continueBtn?.click();
    });

    expect(onRetrySetup).toHaveBeenCalledTimes(1);
    expect(onShowSetupOutput).toHaveBeenCalledTimes(1);
    expect(onContinueSetup).toHaveBeenCalledTimes(1);
  });

  it("notes already-completed steps in SetupApprovalDialog when resuming after zli.json changed", async () => {
    const setup = makeSetup({ status: "waiting", completedCommands: 1, errorMessage: undefined });
    const proj = makeProjection(setup);

    await mount(
      <SetupApprovalDialog
        setup={setup}
        project={proj.projects[0]}
        worktree={proj.worktrees[1]}
        onRespond={async () => undefined}
        onDefer={noop}
      />,
    );

    expect(document.body.textContent).toContain("Step 1 already finished. ZLI will resume at step 2.");
  });
});
