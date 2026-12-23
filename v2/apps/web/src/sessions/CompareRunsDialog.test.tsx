// @vitest-environment jsdom

import { CommandId, EnvironmentId, type RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import type { RunGroup } from "./bestOf.js";
import { CompareRunsDialog } from "./CompareRunsDialog.js";
import type { AgentSession } from "./sessions.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const projectId = "00000000-0000-4000-8000-000000000010";
const worktreeIds = ["00000000-0000-4000-8000-000000000101", "00000000-0000-4000-8000-000000000102"];
const threadIds = ["00000000-0000-4000-8000-000000000201", "00000000-0000-4000-8000-000000000202"];
const checkpointIds = [
  "00000000-0000-4000-8000-000000000301",
  "00000000-0000-4000-8000-000000000302",
  "00000000-0000-4000-8000-000000000303",
];

const sessions: AgentSession[] = [0, 1].map((index) => ({
  sessionId: `s${index + 1}`,
  worktreeId: worktreeIds[index] ?? "",
  provider: index === 0 ? "codex" : "claude",
  status: "ready",
  mode: "chat",
  thread: {
    threadId: threadIds[index],
    worktreeId: worktreeIds[index],
    provider: index === 0 ? "codex" : "claude",
    status: "idle",
    createdAt: "2026-11-01T10:00:00.000Z",
    updatedAt: `2026-11-01T10:0${index + 2}:30.000Z`,
    ...(index === 1 ? { model: "sonnet" } : {}),
  },
})) as unknown as AgentSession[];

const group: RunGroup = {
  groupId: "g",
  sourceSessionId: "source",
  label: "main",
  prompt: "Add a login page\nwith tests",
  sessionIds: ["s1", "s2"],
  createdAt: "2026-11-01T10:00:00.000Z",
};

function checkpoint(checkpointId: string, threadId: string, worktreeId: string, files: [string, number, number][]) {
  return {
    checkpointId,
    threadId,
    worktreeId,
    turnId: checkpointId,
    startTree: "a".repeat(40),
    endTree: "b".repeat(40),
    files: files.map(([path, additions, deletions]) => ({
      path,
      kind: "modified",
      additions,
      deletions,
      binary: false,
    })),
    fileCount: files.length,
    additions: files.reduce((sum, [, additions]) => sum + additions, 0),
    deletions: files.reduce((sum, [, , deletions]) => sum + deletions, 0),
  };
}

function baseProjection(): RuntimeProjection {
  return {
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
      label: "Local",
      protocolVersion: 1,
      capabilities: {},
    },
    projects: [{ projectId, path: "/repo", name: "repo" }],
    worktrees: worktreeIds.map((worktreeId, index) => ({
      worktreeId,
      projectId,
      path: `/repo-run${index + 1}`,
      branch: `main-run${index + 1}`,
      status: "ready",
      kind: "worktree",
    })),
    threads: sessions.map((session) => session.thread),
    terminals: [],
    browserTabs: [],
    attention: [],
    messages: [
      { messageId: "m1", threadId: threadIds[0], role: "user", text: "Add a login page" },
      { messageId: "m2", threadId: threadIds[0], role: "assistant", text: "Added the page and two tests." },
      { messageId: "m3", threadId: threadIds[1], role: "user", text: "Add a login page" },
      { messageId: "m4", threadId: threadIds[1], role: "assistant", text: "Built the form." },
    ],
    usage: [{ threadId: threadIds[0], usage: { inputTokens: 12_000, outputTokens: 3_000, costUsd: 0.42 } }],
    activities: [
      { activityId: "a1", threadId: threadIds[0], kind: "command", title: "pnpm test", status: "completed" },
    ],
    checkpoints: [
      checkpoint(checkpointIds[0] ?? "", threadIds[0] ?? "", worktreeIds[0] ?? "", [
        ["src/login.tsx", 40, 0],
        ["src/app.tsx", 2, 1],
      ]),
      checkpoint(checkpointIds[1] ?? "", threadIds[1] ?? "", worktreeIds[1] ?? "", [["src/login.tsx", 30, 0]]),
      checkpoint(checkpointIds[2] ?? "", threadIds[1] ?? "", worktreeIds[1] ?? "", [
        ["src/login.tsx", 5, 2],
        ["src/form.css", 12, 0],
      ]),
    ],
    lastSequence: 1,
  } as unknown as RuntimeProjection;
}

type Respond = (command: Record<string, unknown>) => { result: unknown } | { error: string };

const roots: Root[] = [];

async function render(
  respond: Respond,
  props: Partial<Parameters<typeof CompareRunsDialog>[0]> = {},
  previews?: ZliBridge["previews"],
) {
  const commands: Record<string, unknown>[] = [];
  let projection = baseProjection();
  let listener: ((next: RuntimeProjection) => void) | undefined;
  const bridge = {
    ...(previews ? { previews } : {}),
    runtime: {
      dispatch: async (request: { command: Record<string, unknown> }) => {
        commands.push(request.command);
        const reply = respond(request.command);
        const commandId = CommandId.parse("00000000-0000-4000-8000-000000000099");
        return "error" in reply
          ? { commandId, accepted: false, error: { code: "invalid_request", message: reply.error, retryable: false } }
          : { commandId, accepted: true, result: reply.result };
      },
      getProjection: async () => projection,
      onProjection: (next: (value: RuntimeProjection) => void) => {
        listener = next;
        return () => undefined;
      },
    },
  } as unknown as ZliBridge;
  const handlers = {
    onViewDiff: vi.fn(),
    onOpenChat: vi.fn(),
    onStop: vi.fn(),
    onReviewerDone: vi.fn(),
    onVerdict: vi.fn(),
    onKeep: vi.fn(),
    onKeepParts: vi.fn(),
    onOpenPreview: vi.fn(),
    onClose: vi.fn(),
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <RuntimeProvider bridge={bridge}>
        <CompareRunsDialog group={group} sessions={sessions} {...handlers} {...props} />
      </RuntimeProvider>,
    );
  });
  const update = async (change: (current: RuntimeProjection) => RuntimeProjection) => {
    projection = { ...change(projection), lastSequence: projection.lastSequence + 1 };
    await act(async () => listener?.(projection));
  };
  return { commands, handlers, update };
}

afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  localStorage.clear();
});

const button = (text: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll("button")].find((item) => item.textContent === text);
const byLabel = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const click = async (element: Element | null | undefined) => {
  if (!element) throw new Error("Nothing to click.");
  await act(async () => (element as HTMLElement).click());
};
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

describe("CompareRunsDialog", () => {
  it("shows each run's numbers, reply and files side by side", async () => {
    await render(() => ({ result: {} }));
    const first = byLabel("Run 1");
    const second = byLabel("Run 2");
    expect(first?.textContent).toContain("Done");
    expect(first?.textContent).toContain("2m 30s");
    expect(first?.textContent).toContain("$0.42");
    expect(first?.textContent).toContain("15k");
    expect(first?.textContent).toContain("2 files");
    expect(first?.textContent).toContain("1 passed");
    // Only one run reported a cost, so nobody is the cheapest; run 1 took less time.
    expect(first?.textContent).toContain("Fastest");
    expect(document.body.textContent).not.toContain("Cheapest");
    expect(second?.textContent).toContain("sonnet");
    expect(second?.textContent).toContain("Not reported");
    // No check commands ran in run 2, so the number is left out instead of guessed.
    expect(first?.textContent).toContain("Its own checks");
    expect(second?.textContent).not.toContain("Its own checks");
    await click(button("Answers"));
    expect(byLabel("Run 1's answer")?.textContent).toContain("Added the page and two tests.");
    expect(byLabel("Run 2's answer")?.textContent).toContain("Built the form.");
  });

  it("puts every changed file in one table with what each run did to it", async () => {
    await render(() => ({ result: {} }));
    const rows = [...document.querySelectorAll(".runs-compare-matrix tbody tr")];
    expect(rows.map((row) => row.querySelector("th")?.textContent)).toEqual([
      "src/app.tsx",
      "src/form.css",
      "src/login.tsx",
    ]);
    // Run 2 changed login.tsx in two turns; the cell adds them up.
    expect(rows[2]?.textContent).toContain("Run 1, src/login.tsx: 40 added, 0 removed");
    expect(rows[2]?.textContent).toContain("Run 2, src/login.tsx: 35 added, 2 removed");
    expect(document.querySelector('[title="Run 2, src/app.tsx: not changed"]')).not.toBeNull();
    // The file both runs changed opens first, since that is where they can be compared.
    expect(button("src/login.tsx")?.getAttribute("aria-pressed")).toBe("true");
  });

  const diffOf =
    (patchFor: (command: Record<string, unknown>) => string): Respond =>
    (command) =>
      command.type === "checkpoint.diff"
        ? { result: { path: command.path, binary: false, truncated: false, patch: patchFor(command) } }
        : { result: {} };
  const patch = (line: string) => `diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+${line}\n`;

  it("shows a file from every run side by side, across all of a run's turns", async () => {
    const { commands } = await render(
      diffOf((command) => patch(command.checkpointId === checkpointIds[0] ? "from one" : "from two")),
    );
    await flush();
    expect(byLabel("Run 1 diff")?.textContent).toContain("from one");
    expect(byLabel("Run 2 diff")?.textContent).toContain("from two");
    expect(commands).toContainEqual({
      type: "checkpoint.diff",
      checkpointId: checkpointIds[1],
      path: "src/login.tsx",
      throughCheckpointId: checkpointIds[2],
    });
    await click(button("src/form.css"));
    await flush();
    expect(byLabel("Run 1 diff")).toBeNull();
    expect(document.body.textContent).toContain("Run 1 did not change this file.");
  });

  it("folds runs that made the same change into one column", async () => {
    await render(diffOf(() => patch("same")));
    await flush();
    expect(byLabel("Run 1 and 2 diff")?.textContent).toContain("Runs 1 and 2 made the same change");
  });

  it("hides which agent made each run", async () => {
    await render(() => ({ result: {} }));
    await click(button("Hide agents"));
    expect(byLabel("Run 1")?.textContent).toContain("Agent hidden");
    expect(byLabel("Run 2")?.textContent).not.toContain("sonnet");
    expect(document.querySelector(".runs-compare-matrix-agent")).toBeNull();
  });

  it("runs one check in every run and shows how each ended", async () => {
    const outputs = ["2 tests ok\nZLI_CHECK_PASSED\n", "1 test failed\nZLI_CHECK_FAILED\n"];
    localStorage.setItem(`zli.checkCommand.${projectId}`, "npm test");
    const terminals: Record<string, unknown>[] = [];
    const { commands, update } = await render((command) => {
      if (command.type === "terminal.read") {
        const index = terminals.findIndex((terminal) => terminal.terminalId === command.terminalId);
        return { result: { terminalId: command.terminalId, text: outputs[index], truncated: false } };
      }
      return { result: {} };
    });
    await click(button("Run the same check"));
    await flush();
    const started = commands.filter((command) => command.type === "terminal.create");
    expect(started.map((command) => command.worktreeId)).toEqual(worktreeIds);
    terminals.push(...started);
    const project = (status: string) => (current: RuntimeProjection) =>
      ({
        ...current,
        terminals: terminals.map(({ terminalId, worktreeId, title }) => ({
          terminalId,
          worktreeId,
          title,
          status,
          lastSequence: 1,
        })),
      }) as unknown as RuntimeProjection;
    await update(project("running"));
    expect(byLabel("Run 1")?.textContent).toContain("Same checkRunning");
    await update(project("exited"));
    await flush();
    expect(byLabel("Passed, output of run 1's check")).not.toBeNull();
    await click(byLabel("Failed, output of run 2's check"));
    expect(byLabel("Run 2")?.querySelector("pre")?.textContent).toBe("1 test failed");
  });

  it("asks a reviewer that never sees the agents' names, then saves its pick and closes its chat", async () => {
    const reviewer = "00000000-0000-4000-8000-000000000900";
    const onAskReviewer = vi.fn(async (_question: string, _context: string) => ({ threadId: reviewer }));
    const { handlers, update } = await render(
      diffOf(() => patch("x")),
      { onAskReviewer },
    );
    await click(button("Ask a blind reviewer"));
    await flush();
    const context = onAskReviewer.mock.calls[0]?.[1] ?? "";
    expect(context).toContain("## Run 2");
    expect(context).toContain("+x");
    expect(context).not.toMatch(/codex|claude|sonnet/iu);
    const answered = (status: string) => (current: RuntimeProjection) =>
      ({
        ...current,
        threads: [...current.threads.slice(0, 2), { threadId: reviewer, status }],
        messages: [
          ...(current.messages ?? []).slice(0, 4),
          { messageId: "r", threadId: reviewer, role: "assistant", text: "Keep run 2\nIt has tests." },
        ],
      }) as unknown as RuntimeProjection;
    await update(answered("working"));
    expect(handlers.onVerdict).not.toHaveBeenCalled();
    await update(answered("idle"));
    expect(handlers.onVerdict).toHaveBeenCalledExactlyOnceWith({
      text: "Keep run 2\nIt has tests.",
      pickedSessionId: "s2",
    });
    expect(handlers.onReviewerDone).toHaveBeenCalledExactlyOnceWith(reviewer);
  });

  it("closes the reviewer's chat when Compare closes first", async () => {
    const { handlers } = await render(
      diffOf(() => patch("x")),
      { onAskReviewer: async () => ({ threadId: "t9" }) },
    );
    await click(button("Ask a blind reviewer"));
    await flush();
    await act(async () => roots.pop()?.unmount());
    expect(handlers.onReviewerDone).toHaveBeenCalledExactlyOnceWith("t9");
    expect(handlers.onVerdict).not.toHaveBeenCalled();
  });

  it("keeps one run with files picked from another", async () => {
    const { handlers } = await render(() => ({ result: {} }));
    await click(button("Keep parts", byLabel("Run 1") ?? document));
    expect(document.body.textContent).toContain("Keeping run 1.");
    // Run 1 never touched form.css, so its choice reads "as is"; run 2's version can be picked instead.
    const formRow = [...document.querySelectorAll(".runs-compare-matrix tbody tr")].find(
      (row) => row.querySelector("th")?.textContent === "src/form.css",
    );
    expect(formRow?.textContent).toContain("as is");
    await click(byLabel("Use Run 2, src/form.css: 12 added, 0 removed"));
    await click(byLabel("Use Run 2, src/login.tsx: 35 added, 2 removed"));
    expect(document.body.textContent).toContain("2 files from other runs go into run 1.");
    await click(byLabel("Keep run 1's src/login.tsx"));
    expect(document.body.textContent).toContain("1 file from other runs go into run 1.");
    await click(button("Keep run 1"));
    expect(handlers.onKeepParts).toHaveBeenCalledWith(sessions[0], [{ from: sessions[1], paths: ["src/form.css"] }]);
  });

  it("starts a run's app with the detected command and opens it once it prints an address", async () => {
    const { commands, handlers, update } = await render((command) => {
      if (command.type === "files.read" && command.path === "package.json") {
        return {
          result: {
            path: "package.json",
            size: 10,
            version: "v",
            content: JSON.stringify({ scripts: { dev: "vite" } }),
            binary: false,
            tooLarge: false,
            bom: false,
            lineEnding: "lf",
          },
        };
      }
      if (command.type === "files.read") return { error: "missing" };
      return { result: {} };
    });
    // A second click while the command is looked up starts nothing more.
    const preview = button("Preview", byLabel("Run 2") ?? document);
    await act(async () => {
      preview?.click();
      preview?.click();
    });
    await flush();
    expect(commands.filter((command) => command.type === "terminal.create")).toHaveLength(1);
    const started = commands.find((command) => command.type === "terminal.create");
    expect(started).toMatchObject({
      worktreeId: worktreeIds[1],
      cwd: "/repo-run2",
      title: "Preview, run 2",
    });
    expect(JSON.stringify(started?.args)).toContain("npm install && npm run dev");
    expect(button("Starting", byLabel("Run 2") ?? document)).toBeDefined();
    expect(document.body.textContent).toContain("npm install && npm run dev");

    await update(
      (current) =>
        ({
          ...current,
          devServers: [
            {
              worktreeId: worktreeIds[1],
              terminalId: started?.terminalId,
              url: "http://localhost:5174/",
              port: 5174,
              detectedAt: "2026-11-01T10:05:00.000Z",
            },
          ],
        }) as unknown as RuntimeProjection,
    );
    await click(button("Open preview", byLabel("Run 2") ?? document));
    expect(handlers.onOpenPreview).toHaveBeenCalledWith(sessions[1], "http://localhost:5174/");
    // Run 1 has its own worktree and no server yet.
    expect(button("Preview", byLabel("Run 1") ?? document)).toBeDefined();
  });

  it("starts every run's app on its own port and shows them side by side", async () => {
    localStorage.setItem(`zli.previewCommand.${projectId}`, "npm run dev");
    const previews = {
      set: vi.fn(async (_input: { previews: readonly { worktreeId: string; url: string }[] }) => undefined),
      reload: vi.fn(async () => undefined),
      freePorts: vi.fn(async (count: number) => Array.from({ length: count }, (_, index) => 4100 + index)),
    };
    const { commands, update } = await render(() => ({ result: {} }), {}, previews);
    await click(button("Previews"));
    await click(button("Start all previews"));
    await flush();
    const started = commands.filter((command) => command.type === "terminal.create");
    expect(started.map((command) => command.worktreeId)).toEqual(worktreeIds);
    // The first keeps the project's usual port, so only the second needs one of its own.
    expect(JSON.stringify(started[0]?.args)).not.toContain("PORT");
    expect(JSON.stringify(started[1]?.args)).toContain("PORT=4100");
    await update(
      (current) =>
        ({
          ...current,
          devServers: started.map(({ worktreeId, terminalId }, index) => ({
            worktreeId,
            terminalId,
            url: `http://localhost:${4000 + index * 100}/`,
            port: 4000 + index * 100,
            detectedAt: "2026-11-01T10:05:00.000Z",
          })),
        }) as unknown as RuntimeProjection,
    );
    expect(previews.set.mock.lastCall?.[0].previews.map(({ url }) => url)).toEqual([
      "http://localhost:4000/",
      "http://localhost:4100/",
    ]);
    await click(button("Code"));
    expect(previews.set.mock.lastCall?.[0]).toEqual({ previews: [] });
  });

  it("moves a preview to a free port once when something else holds the project's port", async () => {
    localStorage.setItem(`zli.previewCommand.${projectId}`, "npm run dev");
    const previews = {
      set: vi.fn(async () => undefined),
      reload: vi.fn(async () => undefined),
      freePorts: vi.fn(async () => [4100]),
    };
    const { commands, update } = await render(
      (command) => ({
        result:
          command.type === "terminal.read"
            ? { terminalId: command.terminalId, text: "Error: listen EADDRINUSE :::3000", truncated: false }
            : {},
      }),
      {},
      previews,
    );
    const started = () => commands.filter((command) => command.type === "terminal.create");
    const stopLast = () =>
      update(
        (current) =>
          ({
            ...current,
            terminals: started().map(({ terminalId, worktreeId, title }) => ({
              terminalId,
              worktreeId,
              title,
              status: "exited",
            })),
          }) as unknown as RuntimeProjection,
      );
    await click(button("Preview", byLabel("Run 1") ?? document));
    await flush();
    expect(JSON.stringify(started()[0]?.args)).not.toContain("PORT");
    await stopLast();
    await flush();
    expect(started()).toHaveLength(2);
    expect(started()[1]?.worktreeId).toBe(worktreeIds[0]);
    expect(JSON.stringify(started()[1]?.args)).toContain("PORT=4100");
    await stopLast();
    await flush();
    expect(started()).toHaveLength(2);
  });

  it("asks the reviewer about written answers when no run changed a file", async () => {
    const onAskReviewer = vi.fn(async (_question: string, _context: string) => ({ threadId: "t9" }));
    const { update } = await render(() => ({ result: {} }), { onAskReviewer });
    await update((current) => ({ ...current, checkpoints: [] }));
    await click(button("Ask a blind reviewer"));
    await flush();
    expect(onAskReviewer.mock.calls[0]?.[1]).toContain("Its answer:\nBuilt the form.");
  });

  it("asks once for the command when the project names none, then remembers it", async () => {
    const { commands } = await render((command) =>
      command.type === "files.read" ? { error: "missing" } : { result: {} },
    );
    await click(button("Preview", byLabel("Run 1") ?? document));
    await flush();
    const input = document.querySelector<HTMLInputElement>('[aria-label="Preview command"] input');
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "make serve");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button("Start preview"));
    await flush();
    expect(commands.filter((command) => command.type === "terminal.create")).toHaveLength(1);
    expect(localStorage.getItem(`zli.previewCommand.${projectId}`)).toBe("make serve");

    await click(button("Preview", byLabel("Run 2") ?? document));
    await flush();
    expect(document.querySelector('[aria-label="Preview command"]')).toBeNull();
    expect(commands.filter((command) => command.type === "terminal.create")).toHaveLength(2);
  });
});
