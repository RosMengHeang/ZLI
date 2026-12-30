import {
  type PhoneRun,
  type PhoneRunAction,
  type PhoneRunAnswer,
  type PhoneRunGroup,
  RuntimeProjection,
  type ScratchAnswer,
} from "@zli-v2/contracts";

import { ids } from "./fixtures.js";

/** How long a run started in the demo works, times its number, so they finish one after another. */
const DEMO_RUN_MS = 2_500;
const SCRATCH_ID = "0d3c1f8a-6b1e-4a35-9c2f-4f6e2c1a9b99";

const uuid = (prefix: string, index: number) => `${prefix}000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

type NewRun = { provider: string; model?: string | undefined };
type DemoRun = Pick<
  PhoneRun,
  "state" | "files" | "additions" | "deletions" | "checks" | "costUsd" | "tokens" | "durationMs"
> &
  NewRun & { reply?: string };

const FINISHED: DemoRun[] = [
  {
    provider: "claude-code",
    model: "claude-opus-5-5",
    state: "done",
    files: 3,
    additions: 42,
    deletions: 11,
    checks: { passed: 3, failed: 0 },
    costUsd: 0.42,
    tokens: 184_000,
    durationMs: 134_000,
    reply: "Enter now signs in once. I moved the check into the form's submit and added a test for it.",
  },
  {
    provider: "codex",
    model: "gpt-5.5-codex",
    state: "done",
    files: 2,
    additions: 18,
    deletions: 6,
    checks: { passed: 2, failed: 1 },
    costUsd: 0.19,
    tokens: 96_000,
    durationMs: 88_000,
    reply: "The key handler is gone, so the form submits once. One older session test still fails.",
  },
  {
    provider: "gemini",
    model: "gemini-3.1-pro",
    state: "failed",
    files: 1,
    additions: 4,
    deletions: 0,
    durationMs: 21_000,
  },
];

/** Best-of runs and the no-project folder in the demo. The real desktop's window does this work. */
export class DemoRuns {
  #groups: PhoneRunGroup[] = [];
  #made = 0;
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly desktop: {
      projection: () => RuntimeProjection;
      show: (projection: RuntimeProjection) => void;
      onChange: (groups: PhoneRunGroup[]) => void;
    },
  ) {}

  groups = (): PhoneRunGroup[] => this.#groups;

  /** Puts a finished set of three under the login chat, before the phone sees anything. */
  seed(projection: RuntimeProjection): RuntimeProjection {
    const seeded = this.#add(
      projection,
      ids.working,
      "Pressing Enter in the login form signs in twice. Fix it.",
      FINISHED,
    );
    this.#groups = this.#groups.map((group) => ({
      ...group,
      verdict: {
        text: "Run 1 fixes the cause and adds a test for it. Run 2 is smaller, but a session test still fails.",
        ...(group.runs[0] ? { sessionId: group.runs[0].sessionId } : {}),
      },
    }));
    return seeded;
  }

  act(action: PhoneRunAction): PhoneRunAnswer {
    return action.action === "start" ? this.#start(action) : this.#keep(action);
  }

  scratch(): ScratchAnswer {
    const projection = this.desktop.projection();
    const known = projection.projects.find((project) => project.projectId === SCRATCH_ID);
    if (known) return { projectId: known.projectId };
    const next = RuntimeProjection.parse({
      ...projection,
      projects: [
        ...projection.projects,
        { projectId: SCRATCH_ID, path: "C:/Users/demo/.zli/scratch", name: "Scratch", git: false },
      ],
      worktrees: [
        ...projection.worktrees,
        {
          worktreeId: uuid("a3", 1),
          projectId: SCRATCH_ID,
          path: "C:/Users/demo/.zli/scratch",
          branch: "HEAD",
          status: "ready",
          kind: "checkout",
        },
      ],
    });
    this.desktop.show(next);
    return this.scratch();
  }

  stop(): void {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
  }

  #start({ threadId, prompt, runs }: Extract<PhoneRunAction, { action: "start" }>): PhoneRunAnswer {
    const projection = this.desktop.projection();
    if (!projection.threads.some((thread) => thread.threadId === threadId)) {
      return { error: "That chat is no longer on the computer." };
    }
    if (this.#groups.some((group) => group.runs.some((run) => run.threadId === threadId))) {
      return { error: "This chat is a run itself. Keep one of its runs before starting more." };
    }
    const working = runs.map((run): DemoRun => ({ ...run, state: "running", files: 0, additions: 0, deletions: 0 }));
    this.desktop.show(this.#add(projection, threadId, prompt, working));
    this.desktop.onChange(this.#groups);
    const group = this.#groups.at(-1);
    for (const run of group?.runs ?? []) this.#finishLater(run);
    return {};
  }

  #finishLater(run: PhoneRun): void {
    const durationMs = DEMO_RUN_MS * run.number;
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      const projection = this.desktop.projection();
      const thread = projection.threads.find((entry) => entry.threadId === run.threadId);
      if (!thread) return;
      const result = { files: 1, additions: 8 * run.number, deletions: 2, checks: { passed: 1, failed: 0 } };
      this.#groups = this.#groups.map((group) => ({
        ...group,
        runs: group.runs.map((entry) =>
          entry.sessionId === run.sessionId ? { ...entry, ...result, state: "done", durationMs } : entry,
        ),
      }));
      this.desktop.show(
        RuntimeProjection.parse({
          ...projection,
          threads: projection.threads.map((entry) =>
            entry === thread ? { ...entry, status: "idle", activeTurnId: undefined } : entry,
          ),
          messages: [
            ...(projection.messages ?? []),
            reply(thread.threadId, `Done. Run ${run.number} changed one file and its check passes.`),
          ],
        }),
      );
      this.desktop.onChange(this.#groups);
    }, durationMs);
    this.#timers.add(timer);
  }

  #keep({ groupId, threadId }: Extract<PhoneRunAction, { action: "keep" }>): PhoneRunAnswer {
    const group = this.#groups.find((entry) => entry.groupId === groupId);
    if (!group) return { error: "Those runs are gone. One may have been kept on the computer already." };
    const kept = group.runs.find((run) => run.threadId === threadId);
    if (!kept) return { error: "That chat is not one of these runs." };
    if (kept.state === "running") return { error: "That run is still working. Wait for it to finish first." };
    const others = group.runs.filter((run) => run !== kept);
    const threads = new Set<string | undefined>(others.map((run) => run.threadId));
    const worktrees = new Set<string | undefined>(others.map((run) => run.worktreeId));
    const projection = this.desktop.projection();
    this.#groups = this.#groups.filter((entry) => entry !== group);
    this.desktop.show({
      ...projection,
      threads: projection.threads.filter((thread) => !threads.has(thread.threadId)),
      worktrees: projection.worktrees.filter((worktree) => !worktrees.has(worktree.worktreeId)),
      messages: (projection.messages ?? []).filter((message) => !threads.has(message.threadId)),
      reviews: (projection.reviews ?? []).filter((review) => !worktrees.has(review.worktreeId)),
    });
    this.desktop.onChange(this.#groups);
    return {};
  }

  #add(
    projection: RuntimeProjection,
    sourceThreadId: string,
    prompt: string,
    runs: readonly DemoRun[],
  ): RuntimeProjection {
    const source = projection.threads.find((thread) => thread.threadId === sourceThreadId);
    const worktree = projection.worktrees.find((entry) => entry.worktreeId === source?.worktreeId);
    if (!source || !worktree) return projection;
    this.#made += 1;
    const base = this.#made * 10;
    const label = worktree.branch;
    const prefix = this.#made === 1 ? label : `${label}-${this.#made}`;
    const createdAt = new Date().toISOString();
    const planned = runs.map((run, index) => {
      const number = index + 1;
      const known = projection.providers?.find((entry) => entry.provider === run.provider);
      const models = known?.status === "found" ? known.models : undefined;
      return {
        run,
        number,
        threadId: uuid("a1", base + number),
        worktreeId: uuid("a2", base + number),
        branch: `${prefix}-run${number}`,
        agent: known?.displayName ?? run.provider,
        modelLabel: models?.find((model) => model.id === run.model)?.label ?? run.model ?? "Auto",
      };
    });
    const review = projection.reviews?.find((entry) => entry.worktreeId === worktree.worktreeId);
    this.#groups = [
      ...this.#groups,
      {
        groupId: `demo-runs-${this.#made}`,
        sourceSessionId: source.sessionId ?? source.threadId,
        sourceThreadId,
        label,
        prompt: prompt.slice(0, 600),
        createdAt,
        runs: planned.map(({ run: { reply: _reply, ...run }, number, threadId, worktreeId, branch, ...names }) => ({
          ...run,
          ...names,
          number,
          sessionId: threadId,
          threadId,
          worktreeId,
          branch,
          deletesBranch: true,
        })),
      },
    ];
    return RuntimeProjection.parse({
      ...projection,
      worktrees: [
        ...projection.worktrees,
        ...planned.map(({ worktreeId, branch }) => ({
          worktreeId,
          projectId: worktree.projectId,
          path: `${worktree.path}-${branch.split("/").at(-1)}`,
          branch,
          status: "ready",
        })),
      ],
      threads: [
        ...projection.threads,
        ...planned.map(({ run, number, threadId, worktreeId }) => ({
          threadId,
          sessionId: threadId,
          worktreeId,
          provider: run.provider,
          ...(run.model ? { model: run.model } : {}),
          name: `Run ${number}`,
          status: run.state === "running" ? "working" : run.state === "failed" ? "failed" : "idle",
          createdAt,
          capabilities: source.capabilities,
        })),
      ],
      messages: [
        ...(projection.messages ?? []),
        ...planned.flatMap(({ run, threadId }) => [
          { messageId: `${threadId}-ask`, threadId, role: "user", text: prompt, createdAt },
          ...(run.reply ? [reply(threadId, run.reply)] : []),
        ]),
      ],
      reviews: [
        ...(projection.reviews ?? []),
        ...(review
          ? planned.map(({ run, worktreeId, branch }) => ({
              ...review,
              worktreeId,
              branch,
              files: review.files.slice(0, run.files),
            }))
          : []),
      ],
    });
  }
}

function reply(threadId: string, text: string) {
  return { messageId: `${threadId}-reply`, threadId, role: "assistant", text, createdAt: new Date().toISOString() };
}
