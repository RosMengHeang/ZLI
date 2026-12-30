import { ChatSwitches, ChatSwitchRunner } from "@zli-v2/client-runtime";
import {
  applyBuddyEvent,
  type BuddyGroup,
  type BuddyProjection,
  type GitBranchesResult,
  type MobileProposal,
  mutedAs,
  PhoneRunAction,
  type ReviewProjection,
  RuntimeProjection,
} from "@zli-v2/contracts";
import {
  type ClientControl,
  PhoneMachine,
  type RemoteCloseInfo,
  type RemoteSession,
  type RemoteTransport,
  type ServerControl,
  type ServerUpdate,
} from "@zli-v2/remote-protocol";
import { DEMO_FILE_LIST, DEMO_ISSUE, DEMO_ISSUES, DEMO_PROMPTS, DEMO_SKILLS } from "./demoMenus.js";
import { DEMO_PICTURE, DEMO_TALL_PICTURE, DEMO_VIDEO } from "./demoPicture.js";
import { DemoRuns } from "./demoRuns.js";
import { ids, sampleProjection } from "./fixtures.js";
import type { StoredPairing } from "./pairingRecord.js";

/** A pairing with keys the demo desktop never checks. */
export const demoPairing: StoredPairing = {
  v: 1,
  desktopName: "Studio",
  hosts: ["192.168.1.20"],
  port: 47321,
  desktopKey: "A".repeat(43),
  deviceId: `${"B".repeat(21)}A`,
  credential: `${"C".repeat(42)}A`,
  phoneSecret: `${"D".repeat(42)}A`,
  deviceName: "Demo phone",
  lastHost: "192.168.1.20",
  pairedAt: "2026-10-28T09:30:00.000Z",
};

const TERMINAL_TEXT = [
  "~/dev/app-worktrees/feature-login $ pnpm test",
  "",
  " RUN  v4.1.12 /home/dev/app",
  "",
  " ✓ src/auth/session.test.ts (6 tests) 41ms",
  " ✓ src/auth/LoginForm.test.tsx (9 tests) 212ms",
  " ✓ src/api/client.test.ts (4 tests) 18ms",
  "",
  " Test Files  3 passed (3)",
  "      Tests  19 passed (19)",
  "   Duration  1.34s",
  "",
  "~/dev/app-worktrees/feature-login $ git status --short",
  " M src/auth/LoginForm.tsx",
  " M src/auth/session.ts",
  "?? src/auth/LoginForm.test.tsx",
  "~/dev/app-worktrees/feature-login $ ",
].join("\n");

const LOGIN_FORM_PATCH = [
  "diff --git a/src/auth/LoginForm.tsx b/src/auth/LoginForm.tsx",
  "--- a/src/auth/LoginForm.tsx",
  "+++ b/src/auth/LoginForm.tsx",
  "@@ -9,22 +9,17 @@ export function LoginForm({ onSubmit }: LoginFormProps) {",
  '   const [email, setEmail] = useState("");',
  '   const [password, setPassword] = useState("");',
  "-  const [pending, setPending] = useState(false);",
  "+  const pending = useRef(false);",
  " ",
  "-  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {",
  '-    if (event.key === "Enter") {',
  "-      event.preventDefault();",
  "-      void submit();",
  "-    }",
  "-  };",
  "-",
  "   const submit = async () => {",
  "+    if (pending.current) return;",
  "+    pending.current = true;",
  "     await onSubmit({ email, password });",
  "+    pending.current = false;",
  "   };",
  " ",
  "   return (",
  "-    <form onSubmit={submit} onKeyDown={handleKeyDown}>",
  "+    <form",
  "+      onSubmit={(event) => {",
  "+        event.preventDefault();",
  "+        void submit();",
  "+      }}",
  "+    >",
  "",
].join("\n");

const SESSION_PATCH = [
  "diff --git a/src/auth/session.ts b/src/auth/session.ts",
  "--- a/src/auth/session.ts",
  "+++ b/src/auth/session.ts",
  "@@ -21,7 +21,8 @@ export async function signIn(credentials: Credentials): Promise<Session> {",
  '   const response = await client.post("/session", credentials);',
  "-  return response.json();",
  "+  const session: Session = await response.json();",
  "+  return session;",
  " }",
  " ",
  " export function signOut(): Promise<void> {",
  "",
].join("\n");

const LOGIN_TEST_PATCH = [
  "diff --git a/src/auth/LoginForm.test.tsx b/src/auth/LoginForm.test.tsx",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/auth/LoginForm.test.tsx",
  "@@ -0,0 +1,14 @@",
  '+import { fireEvent, render, screen } from "@testing-library/react";',
  '+import { expect, it, vi } from "vitest";',
  "+",
  '+import { LoginForm } from "./LoginForm.js";',
  "+",
  '+it("sends one request when Enter is pressed", async () => {',
  "+  const onSubmit = vi.fn().mockResolvedValue(undefined);",
  "+  render(<LoginForm onSubmit={onSubmit} />);",
  '+  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "dev@example.com" } });',
  '+  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret" } });',
  '+  fireEvent.submit(screen.getByRole("form"));',
  "+",
  "+  expect(onSubmit).toHaveBeenCalledTimes(1);",
  "+});",
  "",
].join("\n");

/** The feature worktree's uncommitted changes, by path. */
const DEMO_PATCHES: Record<string, { kind: "modified" | "untracked"; patch: string }> = {
  "src/auth/LoginForm.tsx": { kind: "modified", patch: LOGIN_FORM_PATCH },
  "src/auth/session.ts": { kind: "modified", patch: SESSION_PATCH },
  "src/auth/LoginForm.test.tsx": { kind: "untracked", patch: LOGIN_TEST_PATCH },
};

function lineCounts(patch: string): { additions: number; deletions: number } {
  const lines = patch.split("\n").filter((line) => !line.startsWith("+++") && !line.startsWith("---"));
  return {
    additions: lines.filter((line) => line.startsWith("+")).length,
    deletions: lines.filter((line) => line.startsWith("-")).length,
  };
}

function demoReview() {
  return {
    worktreeId: ids.feature,
    baseRef: "HEAD",
    branch: "feature/login",
    state: "changes",
    files: Object.entries(DEMO_PATCHES).map(([path, { kind, patch }]) => ({
      path,
      kind,
      staged: false,
      unstaged: true,
      binary: false,
      ...lineCounts(patch),
    })),
    conflictFiles: [],
    updatedAt: "2026-10-28T09:40:00.000Z",
  };
}

/** The sample projection with names and conversations, as the screenshots show it. */
const buddyIds = {
  nova: "8a000000-0000-4000-8000-000000000001",
  tess: "8a000000-0000-4000-8000-000000000002",
  rex: "8a000000-0000-4000-8000-000000000003",
};

function demoBuddy(buddyId: string, name: string, color: string, order: number, extra: Record<string, unknown> = {}) {
  return {
    buddyId,
    name,
    color,
    role: order === 0 ? "primary" : "buddy",
    order,
    engine: { mode: "auto" },
    permissionMode: "supervised",
    maxActiveJobs: 2,
    handoffs: [],
    memory: [],
    pendingMemory: [],
    createdAt: "2026-11-20T09:00:00.000Z",
    updatedAt: "2026-12-01T08:00:00.000Z",
    ...extra,
  };
}

/** A finished chat that shows what a reply can hold: links, sources, pictures, a video, code, and a page. */
const CHANGELOG_CHAT = "3c4d5e6f-7a8b-4c3d-8e4f-5a6b7c8d9e10";
const CHANGELOG_TURNS = ["9e000000-0000-4000-8000-000000000001", "9e000000-0000-4000-8000-000000000002"] as const;

function changelogActivities() {
  let clock = Date.now() - 50 * 60_000;
  const step = (kind: string, title: string, seconds: number, extra: Record<string, unknown> = {}) => {
    const startedAt = new Date(clock).toISOString();
    clock += seconds * 1_000;
    return {
      activityId: `c-${title}`,
      threadId: CHANGELOG_CHAT,
      turnId: CHANGELOG_TURNS[0],
      kind,
      title,
      status: "completed",
      startedAt,
      completedAt: new Date(clock).toISOString(),
      ...extra,
    };
  };
  const second = { turnId: CHANGELOG_TURNS[1] };
  return [
    step("reasoning", "Thinking", 12, {
      text: "**Planning the changelog**\n\nThe merged pull requests since 1.3 say what changed. I should also check how Keep a Changelog orders its sections.",
    }),
    step("file-read", "Read CHANGELOG.md", 1, { files: ["CHANGELOG.md"] }),
    step("search", "Searched for 1.3 in docs", 2),
    step("web", "Searched the web for changelog section order", 6, {
      urls: [
        { url: "https://keepachangelog.com/en/1.1.0/", title: "Keep a Changelog" },
        { url: "https://semver.org/", title: "Semantic Versioning 2.0.0" },
        {
          url: "https://developer.mozilla.org/en-US/docs/Web/API/HTMLFormElement/submit_event",
          title: "HTMLFormElement: submit event",
        },
      ],
    }),
    step("command", "List merged pull requests", 9, {
      command: "gh pr list --state merged --limit 12",
      detail: Array.from(
        { length: 12 },
        (_, index) => `#${43 - index}  Fix or feature number ${12 - index}  merged`,
      ).join("\n"),
    }),
    step("file-edit", "Edited src/auth/session.ts", 4, {
      files: ["src/auth/session.ts"],
      lines: { added: 2, removed: 1 },
    }),
    step("command", "Check the links", 3, {
      command: "pnpm check:links",
      status: "failed",
      detail: "1 link is broken\nhttps://example.com/old-guide",
    }),
    step("tool", "Record the screen", 14, {
      ...second,
      input: [
        { key: "url", value: "http://localhost:5173/login" },
        { key: "seconds", value: "4" },
      ],
      detail: "Saved docs/sign-in.mp4",
    }),
  ];
}

/** Tool steps of the working agent's turn, so the chat shows its folded work line. */
function demoActivities() {
  const step = (activityId: string, kind: string, title: string, extra: Record<string, unknown> = {}) => ({
    activityId,
    threadId: ids.working,
    turnId: ids.turn,
    kind,
    title,
    status: "completed",
    startedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    ...extra,
  });
  return [
    step("a1", "search", "Searched for onKeyDown in src"),
    step("a2", "file-read", "Read src/auth/LoginForm.tsx"),
    step("a3", "file-edit", "Edited src/auth/LoginForm.tsx", {
      files: ["src/auth/LoginForm.tsx"],
      lines: { added: 2, removed: 9 },
    }),
    step("a4", "file-edit", "Added src/auth/LoginForm.test.tsx", {
      files: ["src/auth/LoginForm.test.tsx"],
      lines: { added: 24, removed: 0 },
    }),
    step("a6", "tool", "Updated the plan", {
      todos: [
        { text: "Find what submits the form twice", status: "completed" },
        { text: "Remove the extra key handler", status: "completed" },
        { text: "Test that Enter sends one request", status: "in_progress" },
        { text: "Run the whole test suite", status: "pending" },
      ],
    }),
    step("a7", "tool", "Look for other key handlers", {
      subAgent: "Look for other key handlers",
      originPromptId: "m1",
      input: [
        { key: "prompt", value: "Search src for every onKeyDown handler and say which ones also submit a form." },
      ],
      detail:
        "Three files use `onKeyDown`. Only the login form submitted twice.\n\n- `SearchBox.tsx` opens the results\n- `Dialog.tsx` closes on Escape",
    }),
    step("a5", "command", "Run the tests", { command: "npm test", status: "running" }),
    {
      activityId: "a8",
      threadId: demoHelpers.tests,
      kind: "file-edit",
      title: "Editing src/auth/LoginForm.test.tsx",
      status: "running",
      startedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
    },
  ];
}

/** Agents the working chat's agent started. */
const demoHelpers = {
  tests: "9a000000-0000-4000-8000-000000000001",
  review: "9a000000-0000-4000-8000-000000000002",
};

function demoHelperThreads() {
  const helper = (threadId: string, name: string, provider: string, status: string, startedBy: string) => ({
    threadId,
    worktreeId: ids.feature,
    provider,
    name,
    status,
    startedBy,
    originPromptId: "m1",
    createdAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    capabilities: { modelSwitch: "in-session", permissionSwitch: "in-session" },
  });
  return [
    helper(demoHelpers.tests, "Write the login tests", "claude-code", "working", ids.working),
    helper(demoHelpers.review, "Review the new tests", "codex", "idle", demoHelpers.tests),
  ];
}

/** Threads on the one other computer the demo desktop is connected to. */
const machineIds = {
  main: "aa000000-0000-4000-8000-000000000001",
  dark: "aa000000-0000-4000-8000-000000000002",
  notes: "aa000000-0000-4000-8000-000000000003",
  turn: "aa000000-0000-4000-8000-000000000004",
  load: "aa000000-0000-4000-8000-000000000005",
};

/** The other computer the demo desktop is connected to, with the chats it lists for the phone. */
export function demoMachine(): PhoneMachine {
  return PhoneMachine.parse({
    id: "demo-laptop",
    name: "Laptop upstairs",
    kind: "computer",
    state: "connected",
    chats: [
      {
        threadId: machineIds.dark,
        title: "Add the dark theme",
        provider: "claude-code",
        project: "app",
        branch: "feat/dark-theme",
        status: "working",
        needsYou: false,
        text: "Editing src/theme.ts",
        lastAt: new Date(Date.now() - 3 * 60_000).toISOString(),
      },
      {
        threadId: machineIds.notes,
        title: "Draft the release notes",
        provider: "codex",
        project: "app",
        branch: "main",
        status: "waiting",
        needsYou: true,
        text: "Can I run the build? It writes to dist/.",
        lastAt: new Date(Date.now() - 12 * 60_000).toISOString(),
      },
    ],
  });
}

/** A cloud sandbox the demo desktop is connected to. */
function demoSandbox(): PhoneMachine {
  return PhoneMachine.parse({
    id: "demo-sandbox",
    name: "Load test box",
    kind: "sandbox",
    state: "connected",
    chats: [
      {
        threadId: machineIds.load,
        title: "Load test the sign-in",
        provider: "codex",
        project: "app",
        branch: "main",
        status: "idle",
        needsYou: false,
        text: "500 sign-ins a minute, and none failed.",
        lastAt: new Date(Date.now() - 40 * 60_000).toISOString(),
      },
    ],
  });
}

/** What that sandbox runs: one finished chat. */
function demoSandboxProjection(): RuntimeProjection {
  const laptop = demoMachineProjection();
  return RuntimeProjection.parse({
    ...laptop,
    worktrees: laptop.worktrees.filter((worktree) => worktree.worktreeId === machineIds.main),
    threads: [
      {
        threadId: machineIds.load,
        worktreeId: machineIds.main,
        provider: "codex",
        name: "Load test the sign-in",
        status: "idle",
        capabilities: {},
      },
    ],
    messages: [
      {
        messageId: "ml1",
        threadId: machineIds.load,
        role: "user",
        text: "Send 500 sign-ins a minute for ten minutes.",
      },
      {
        messageId: "ml2",
        threadId: machineIds.load,
        role: "assistant",
        text: "500 sign-ins a minute, and none failed.",
      },
    ],
    requests: [],
    activities: [],
  });
}

/** What that other computer runs, so a chat opened from the list opens on it. */
function demoMachineProjection(): RuntimeProjection {
  const base = sampleProjection();
  return RuntimeProjection.parse({
    ...base,
    projects: [{ projectId: ids.project, path: "/Users/dev/app", name: "app" }],
    worktrees: [
      {
        worktreeId: machineIds.main,
        projectId: ids.project,
        path: "/Users/dev/app",
        branch: "main",
        status: "ready",
        kind: "checkout",
      },
      {
        worktreeId: machineIds.dark,
        projectId: ids.project,
        path: "/Users/dev/app-worktrees/dark-theme",
        branch: "feat/dark-theme",
        status: "ready",
      },
    ],
    threads: [
      {
        threadId: machineIds.dark,
        worktreeId: machineIds.dark,
        provider: "claude-code",
        name: "Add the dark theme",
        status: "working",
        activeTurnId: machineIds.turn,
        capabilities: {},
      },
      {
        threadId: machineIds.notes,
        worktreeId: machineIds.main,
        provider: "codex",
        name: "Draft the release notes",
        status: "idle",
        capabilities: {},
      },
    ],
    providers: DEMO_PROVIDERS,
    messages: [
      {
        messageId: "mm1",
        threadId: machineIds.dark,
        role: "user",
        text: "Add a dark theme and a switch in Settings.",
      },
      {
        messageId: "mm2",
        threadId: machineIds.dark,
        role: "assistant",
        turnId: machineIds.turn,
        text: "The tokens live in src/theme.ts. I'm adding the dark palette and the switch now.",
      },
      {
        messageId: "mm3",
        threadId: machineIds.notes,
        role: "user",
        text: "Draft the release notes for 1.4 and publish them.",
      },
      {
        messageId: "mm4",
        threadId: machineIds.notes,
        role: "assistant",
        text: "The draft is ready. The build has to run before it can be published.",
      },
    ],
    requests: [
      {
        requestId: "mr1",
        threadId: machineIds.notes,
        kind: "approval",
        payload: { toolName: "Bash", input: { command: "npm run build" } },
      },
    ],
    activities: [
      {
        activityId: "ma1",
        threadId: machineIds.dark,
        turnId: machineIds.turn,
        kind: "file-edit",
        title: "Editing src/theme.ts",
        status: "running",
        startedAt: new Date(Date.now() - 60_000).toISOString(),
      },
    ],
    terminals: [],
    browserTabs: [],
    attention: [],
    queuedMessages: [],
  });
}

const DEMO_PR_BODY = `## What changed

The login form had an \`onKeyDown\` handler that called \`submit()\` on Enter, on top of the form's own submit. Pressing Enter sent two requests.

- Removed the key handler; the native submit stays
- Added \`LoginForm.test.tsx\`, which presses Enter once and expects one request

## How to check

1. Open the sign-in page
2. Type a password and press **Enter**
3. The network tab shows one \`POST /session\``;

function demoPullRequestComments() {
  return {
    number: 42,
    url: "https://github.com/example/app/pull/42",
    reviews: [
      {
        id: "PRR_1",
        author: "rex-review",
        state: "CHANGES_REQUESTED",
        body: "Nice catch. One thing before this goes in: the test should also cover **Shift+Enter**, which some password managers send.",
      },
    ],
    threads: [
      {
        id: "PRRT_1",
        path: "src/LoginForm.tsx",
        line: 18,
        outdated: false,
        diffHunk: [
          "@@ -14,9 +14,6 @@",
          "   const onSubmit = useSubmit();",
          "-  const onKeyDown = (event) => {",
          '-    if (event.key === "Enter") onSubmit();',
          "-  };",
        ].join("\n"),
        comments: [
          {
            author: "rex-review",
            body: "Is anything else listening for `onKeyDown` here? The remember-me checkbox used it.",
            createdAt: new Date(Date.now() - 50 * 60_000).toISOString(),
          },
          {
            author: "nova-bot",
            body: "Checked: the checkbox has its own handler, so removing this one does not touch it.",
            createdAt: new Date(Date.now() - 30 * 60_000).toISOString(),
          },
        ],
      },
    ],
  };
}

const DEMO_CHECK_LOG = `  ✓ shows an error for a wrong password (812ms)
  ✗ submits once on Enter (5023ms)

  Error: expect(received).toHaveLength(expected)
  Expected length: 1
  Received length: 2
      at tests/login.spec.ts:41:32

1 failed, 11 passed (14.2s)`;

const PRICING_WORKTREE = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c91";
const PRICING_CHAT = "4d5e6f7a-8b9c-4d4e-9f5a-6b7c8d9e0f90";
/** A chat that may only read and has answered with a plan. */
const PLAN_CHAT = "4d5e6f7a-8b9c-4d4e-9f5a-6b7c8d9e0f92";
const PRICING_TURN = "4d5e6f7a-8b9c-4d4e-9f5a-6b7c8d9e0f91";

function demoPullRequestStatus(worktreeId: string | undefined) {
  if (worktreeId === ids.feature) {
    return {
      branch: "feature/login",
      uncommittedFiles: 0,
      commitsAhead: 2,
      defaults: { title: "Fix the login form", body: "", base: "main" },
      forge: {
        kind: "github",
        label: "GitHub",
        requestNoun: "pull request",
        capabilities: {
          checks: true,
          checkLog: true,
          reviewThreads: true,
          review: true,
          autoMerge: true,
          mergeMethods: ["squash", "merge", "rebase"],
        },
      },
      pullRequest: {
        number: 42,
        title: "Stop the login form from submitting twice",
        body: DEMO_PR_BODY,
        author: { login: "nova-bot" },
        updatedAt: new Date(Date.now() - 25 * 60_000).toISOString(),
        url: "https://github.com/example/app/pull/42",
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefName: "feature/login",
        additions: 26,
        deletions: 9,
        changedFiles: 3,
        reviewDecision: "CHANGES_REQUESTED",
        checks: [
          { name: "unit (node 24)", workflow: "CI", state: "passed" },
          { name: "lint", workflow: "CI", state: "passed" },
          { name: "typecheck", workflow: "CI", state: "passed" },
          {
            name: "e2e (chromium)",
            workflow: "E2E",
            state: "failed",
            url: "https://github.com/example/app/actions/runs/1/job/2",
          },
          { name: "e2e (webkit)", workflow: "E2E", state: "pending" },
        ],
      },
    };
  }
  return {
    branch: "main",
    uncommittedFiles: 0,
    commitsAhead: 0,
    defaults: { title: "main", body: "", base: "main" },
  };
}

function demoLimits() {
  const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
  return {
    readings: [
      {
        provider: "droid",
        accountId: "3f9c1b7e-52d4-4a86-9e0f-7c1d2a6b8e01",
        label: "Work",
        state: "ok",
        plan: "Team",
        windows: [
          { durationMinutes: 300, usedPercent: 28, resetsAt: inHours(3) },
          { durationMinutes: 300, usedPercent: 55, resetsAt: inHours(2), kind: "fallback", scope: "Droid Core" },
          { durationMinutes: 43_200, usedPercent: 21, resetsAt: inHours(320), kind: "fallback", scope: "Droid Core" },
        ],
      },
      {
        provider: "droid",
        accountId: "3f9c1b7e-52d4-4a86-9e0f-7c1d2a6b8e02",
        label: "Personal",
        state: "ok",
        plan: "Pro",
        windows: [{ durationMinutes: 300, usedPercent: 14, resetsAt: inHours(4) }],
      },
      {
        provider: "droid",
        accountId: "3f9c1b7e-52d4-4a86-9e0f-7c1d2a6b8e03",
        label: "Studio",
        state: "ok",
        plan: "Pro",
        windows: [{ durationMinutes: 300, usedPercent: 61, resetsAt: inHours(1.5) }],
      },
      {
        provider: "droid",
        accountId: "3f9c1b7e-52d4-4a86-9e0f-7c1d2a6b8e04",
        label: "Client A",
        state: "ok",
        plan: "Team",
        windows: [{ durationMinutes: 300, usedPercent: 9, resetsAt: inHours(4.5) }],
      },
      {
        provider: "droid",
        accountId: "3f9c1b7e-52d4-4a86-9e0f-7c1d2a6b8e05",
        label: "Client B",
        state: "ok",
        plan: "Pro",
        windows: [{ durationMinutes: 300, usedPercent: 45, resetsAt: inHours(2) }],
      },
      {
        provider: "droid",
        accountId: "3f9c1b7e-52d4-4a86-9e0f-7c1d2a6b8e06",
        label: "Sandbox",
        state: "ok",
        plan: "Free",
        windows: [{ durationMinutes: 300, usedPercent: 5, resetsAt: inHours(5) }],
      },
      {
        provider: "claude-code",
        accountId: "usual",
        label: "Personal",
        state: "ok",
        plan: "Max",
        windows: [
          { durationMinutes: 300, usedPercent: 42, resetsAt: inHours(2.2) },
          { durationMinutes: 10_080, usedPercent: 76, resetsAt: inHours(70) },
        ],
      },
      {
        provider: "claude-code",
        accountId: "3f9c1b7e-52d4-4a86-9e0f-7c1d2a6b8e07",
        label: "Work",
        state: "ok",
        plan: "Pro",
        windows: [
          { durationMinutes: 300, usedPercent: 18, resetsAt: inHours(3.5) },
          { durationMinutes: 10_080, usedPercent: 34, resetsAt: inHours(96) },
        ],
      },
      {
        provider: "codex",
        accountId: "usual",
        state: "ok",
        plan: "Pro",
        windows: [
          { durationMinutes: 300, usedPercent: 12, resetsAt: inHours(4) },
          { durationMinutes: 10_080, usedPercent: 31, resetsAt: inHours(120) },
        ],
      },
    ],
  };
}

function demoUsage(range: string) {
  const length = range === "24h" ? 1 : range === "7d" ? 7 : range === "90d" ? 90 : 30;
  const today = new Date();
  const days = Array.from({ length }, (_, index) => {
    const date = new Date(today.getTime() - (length - 1 - index) * 86_400_000).toISOString().slice(0, 10);
    const wave = (Math.sin(index * 0.9) + 1.3) * (index % 7 === 5 || index % 7 === 6 ? 0.3 : 1);
    const claude = Math.round(wave * 2_400_000);
    const codex = Math.round(wave * 900_000);
    return {
      date,
      tokens: claude + codex,
      costUsd: claude * 0.0000042 + codex * 0.0000031,
      providers: [
        { provider: "claude-code", tokens: claude, costUsd: claude * 0.0000042 },
        { provider: "codex", tokens: codex, costUsd: codex * 0.0000031 },
      ],
    };
  });
  const sum = (pick: (day: (typeof days)[number]) => number) => days.reduce((total, day) => total + pick(day), 0);
  const claudeTokens = sum((day) => day.providers[0]?.tokens ?? 0);
  const codexTokens = sum((day) => day.providers[1]?.tokens ?? 0);
  const spend = (tokens: number, costUsd: number, requests: number) => ({
    tokens: {
      input: Math.round(tokens * 0.2),
      output: Math.round(tokens * 0.05),
      cacheRead: Math.round(tokens * 0.7),
      cacheWrite: Math.round(tokens * 0.05),
      reasoning: 0,
    },
    costUsd,
    unpricedTokens: 0,
    requests,
    premiumUsd: 0,
    cacheSavingsUsd: costUsd * 2.4,
    reportedUsd: 0,
  });
  const claudeCost = claudeTokens * 0.0000042;
  const codexCost = codexTokens * 0.0000031;
  return {
    range,
    timeZone: "UTC",
    resolution: "day",
    from: days[0]?.date,
    historyFrom: days[0]?.date,
    to: days.at(-1)?.date ?? "",
    days,
    providers: [
      { provider: "claude-code", ...spend(claudeTokens, claudeCost, 1_840) },
      { provider: "codex", ...spend(codexTokens, codexCost, 610) },
    ],
    models: [
      {
        provider: "claude-code",
        model: "claude-opus-5-5",
        priced: true,
        customPrice: false,
        mappedFrom: [],
        ...spend(claudeTokens * 0.7, claudeCost * 0.8, 1_100),
      },
      {
        provider: "claude-code",
        model: "claude-sonnet-5-5",
        priced: true,
        customPrice: false,
        mappedFrom: [],
        ...spend(claudeTokens * 0.3, claudeCost * 0.2, 740),
      },
      {
        provider: "codex",
        model: "o4",
        priced: true,
        customPrice: false,
        mappedFrom: [],
        ...spend(codexTokens, codexCost, 610),
      },
    ],
    totals: spend(claudeTokens + codexTokens, claudeCost + codexCost, 2_450),
    files: 212,
    savedFiles: 0,
    sources: [],
    prices: { source: "builtin" },
    generatedAt: new Date().toISOString(),
  };
}

/** Agents with the model lists a real desktop reports, so the demo composer has something to pick. */
const DEMO_PROVIDERS = [
  {
    provider: "codex",
    displayName: "Codex",
    status: "found",
    path: "/usr/local/bin/codex",
    models: [
      {
        id: "gpt-5.5-codex",
        label: "GPT-5.5 Codex",
        isDefault: true,
        reasoningEfforts: ["low", "medium", "high", "xhigh"],
        defaultReasoningEffort: "medium",
      },
      { id: "gpt-5.5", label: "GPT-5.5", reasoningEfforts: ["minimal", "low", "medium", "high"] },
      { id: "gpt-5.5-mini", label: "GPT-5.5 mini", reasoningEfforts: ["low", "medium", "high"] },
    ],
  },
  {
    provider: "claude-code",
    displayName: "Claude Code",
    status: "found",
    path: "/usr/local/bin/claude",
    models: [
      {
        id: "claude-opus-5-5",
        label: "Opus 5.5",
        isDefault: true,
        reasoningEfforts: ["low", "medium", "high", "max"],
        defaultReasoningEffort: "high",
      },
      { id: "claude-sonnet-5-5", label: "Sonnet 5.5", reasoningEfforts: ["low", "medium", "high"] },
      { id: "claude-haiku-5-5", label: "Haiku 5.5", reasoningEfforts: [] },
    ],
  },
  {
    provider: "droid",
    displayName: "Droid",
    status: "found",
    path: "/usr/local/bin/droid",
    models: [
      {
        id: "claude-opus-4-6",
        label: "Claude Opus 4.6",
        isDefault: true,
        reasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "medium",
      },
      { id: "gpt-5.4", label: "GPT-5.4", reasoningEfforts: ["low", "medium", "high"] },
      { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro", reasoningEfforts: ["low", "medium", "high"] },
    ],
  },
  {
    provider: "gemini",
    displayName: "Gemini",
    status: "found",
    path: "/usr/local/bin/gemini",
    models: [
      { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro", isDefault: true, reasoningEfforts: ["low", "medium", "high"] },
      { id: "gemini-3.1-flash", label: "Gemini 3.1 Flash", reasoningEfforts: ["low", "medium"] },
    ],
  },
];

export function demoProjection(): RuntimeProjection {
  const base = sampleProjection();
  const names: Record<string, string> = {
    [ids.working]: "Fix the login form",
    [ids.waiting]: "Clean the build output",
    [ids.stopped]: "Update the README",
  };
  return RuntimeProjection.parse({
    ...base,
    worktrees: [
      ...base.worktrees,
      ...[{ worktreeId: PRICING_WORKTREE, branch: "feat/pricing" }].map((worktree) => ({
        ...worktree,
        projectId: ids.project,
        path: `/home/dev/app-worktrees/${worktree.branch.replace("/", "-")}`,
        status: "ready",
      })),
    ],
    requests: [
      ...(base.requests ?? []).map((request) => ({
        ...request,
        payload: {
          toolName: "Bash",
          input: { command: "rm -rf build && npm run build", description: "Delete the old build, then make a new one" },
        },
      })),
      {
        requestId: "r2",
        threadId: PRICING_CHAT,
        kind: "user-input",
        payload: {
          questions: [
            {
              id: "layout",
              question: "Which layout should the pricing page use?",
              isOther: true,
              options: [
                { label: "Three columns", description: "All plans side by side" },
                { label: "Toggle", description: "One plan at a time, monthly or yearly" },
              ],
            },
          ],
        },
      },
    ],
    threads: [
      ...base.threads.map((thread) => ({
        ...thread,
        chatTitle: names[thread.threadId],
        // The demo agents switch model and permissions mid-chat, so the composer's pickers can be tried.
        capabilities: { ...thread.capabilities, modelSwitch: "in-session", permissionSwitch: "in-session" },
        ...(thread.provider === "codex" ? { model: "gpt-5.5-codex" } : {}),
        ...(thread.threadId === ids.stopped
          ? { suggestion: { id: "demo-readme", text: "Add the uninstall steps too." } }
          : {}),
      })),
      ...demoHelperThreads(),
      {
        threadId: PRICING_CHAT,
        worktreeId: PRICING_WORKTREE,
        provider: "claude-code",
        chatTitle: "Pricing page layout",
        status: "waiting",
        activeTurnId: PRICING_TURN,
        capabilities: { modelSwitch: "in-session", permissionSwitch: "in-session" },
      },
      {
        threadId: PLAN_CHAT,
        worktreeId: ids.main,
        provider: "claude-code",
        chatTitle: "Plan the settings search",
        status: "idle",
        permissionMode: "read-only",
        capabilities: { modelSwitch: "in-session", permissionSwitch: "in-session" },
      },
      {
        threadId: CHANGELOG_CHAT,
        worktreeId: ids.main,
        provider: "droid",
        chatTitle: "Write the changelog",
        status: "idle",
        capabilities: { modelSwitch: "in-session", permissionSwitch: "in-session" },
        suggestion: { id: "demo-notes", text: "Add the beta fixes too, then open a pull request." },
      },
    ],
    usage: [
      { threadId: ids.working, contextTokens: 84_000 },
      { threadId: CHANGELOG_CHAT, contextTokens: 171_000 },
    ].map(({ threadId, contextTokens }, index) => ({
      usageId: `demo-usage-${index}`,
      threadId,
      turnId: `demo-turn-${index}`,
      provider: "claude-code",
      usage: { contextTokens, contextWindow: 200_000 },
    })),
    queuedMessages: [
      {
        queueId: "9d000000-0000-4000-8000-000000000001",
        threadId: ids.working,
        text: "Then open a pull request and ask Rex to review it.",
        queuedAt: new Date(Date.now() - 60_000).toISOString(),
      },
    ],
    providers: DEMO_PROVIDERS,
    reviews: [demoReview()],
    terminals: [
      ...(base.terminals ?? []),
      {
        terminalId: "7a8b9c0d-1e2f-4a7b-8c8d-9e0f1a2b3c4e",
        worktreeId: ids.feature,
        title: "pnpm dev",
        status: "running",
        lastSequence: 8,
        kind: "shell",
      },
    ],
    devServers: [
      {
        worktreeId: ids.feature,
        terminalId: "7a8b9c0d-1e2f-4a7b-8c8d-9e0f1a2b3c4e",
        url: "http://localhost:5173/",
        port: 5173,
        detectedAt: new Date(Date.now() - 3_600_000).toISOString(),
      },
    ],
    activities: [
      ...demoActivities(),
      ...changelogActivities(),
      {
        activityId: "pp1",
        threadId: PRICING_CHAT,
        turnId: PRICING_TURN,
        kind: "tool",
        title: "Updated the plan",
        status: "completed",
        startedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
        todos: [
          { text: "Read the new plans", status: "completed" },
          { text: "Pick a layout for the page", status: "in_progress" },
          { text: "Build the pricing page", status: "pending" },
          { text: "Check it on a small screen", status: "pending" },
        ],
      },
    ],
    buddies: [
      demoBuddy(buddyIds.nova, "Nova", "sky", 0, {
        title: "Lead",
        look: "bot",
        instructions: "Plans goals and hands the parts to Tess and Rex.",
        personality: "calm",
        memory: [
          {
            noteId: "8c000000-0000-4000-8000-000000000001",
            text: "The app uses pnpm, not npm.",
            source: "you",
            at: "2026-11-25T09:00:00.000Z",
          },
          {
            noteId: "8c000000-0000-4000-8000-000000000002",
            text: "Login changes need a test that presses Enter.",
            source: "lesson",
            at: "2026-11-28T09:00:00.000Z",
          },
        ],
        pendingMemory: [
          {
            noteId: "8c000000-0000-4000-8000-000000000003",
            text: "Rex wants screenshots with every UI change.",
            source: "lesson",
            at: "2026-12-01T08:30:00.000Z",
          },
        ],
        playbooks: [
          {
            playbookId: "8d000000-0000-4000-8000-000000000001",
            projectId: ids.project,
            title: "Fix a form bug",
            steps: ["Find the handler", "Write a failing test", "Fix it", "Run pnpm test"],
            at: "2026-11-29T09:00:00.000Z",
          },
        ],
        lastLine: { text: "Split the login fix into two jobs for Tess and Rex.", at: "2026-12-01T08:10:00.000Z" },
      }),
      demoBuddy(buddyIds.tess, "Tess", "jade", 1, {
        title: "Tester",
        look: "sprout",
        lastLine: { text: "Wrote 4 tests for the login form. All pass.", at: "2026-12-01T08:20:00.000Z" },
      }),
      demoBuddy(buddyIds.rex, "Rex", "tangerine", 2, {
        title: "Reviewer",
        look: "critter",
        permissionMode: "read-only",
      }),
    ],
    buddySettings: {
      paused: false,
      quality: "balanced",
      aboutMe: [
        {
          noteId: "8c000000-0000-4000-8000-0000000000b1",
          text: "Prefers small pull requests with a test for each fix.",
          by: buddyIds.nova,
          at: "2026-11-28T09:00:00.000Z",
        },
      ],
    },
    buddyGroups: [
      {
        groupId: "8e000000-0000-4000-8000-000000000001",
        name: "Login squad",
        buddyIds: [buddyIds.nova, buddyIds.tess, buddyIds.rex],
        leadId: buddyIds.nova,
        projectId: ids.project,
        createdAt: "2026-11-30T09:00:00.000Z",
        updatedAt: "2026-11-30T09:00:00.000Z",
      },
    ],
    routines: [
      {
        routineId: "8f000000-0000-4000-8000-000000000001",
        buddyId: buddyIds.nova,
        projectId: ids.project,
        goal: "Look over yesterday's merged pull requests and note anything to follow up",
        trigger: { kind: "schedule", cron: "0 9 * * 1-5" },
        paused: false,
        failuresInRow: 0,
        seen: [],
        createdAt: "2026-11-20T09:00:00.000Z",
      },
    ],
    buddyMessages: [
      {
        messageId: "8b000000-0000-4000-8000-0000000000a1",
        buddyId: buddyIds.nova,
        role: "you",
        text: "Who can take the README typo?",
        at: "2026-12-01T07:40:00.000Z",
        team: "8b000000-0000-4000-8000-0000000000a0",
        group: "8e000000-0000-4000-8000-000000000001",
      },
      {
        messageId: "8b000000-0000-4000-8000-0000000000a2",
        buddyId: buddyIds.nova,
        role: "buddy",
        text: "Rex has it. It's a one-line fix, so it goes in its own pull request.",
        at: "2026-12-01T07:41:00.000Z",
        team: "8b000000-0000-4000-8000-0000000000a0",
      },
      {
        messageId: "8b000000-0000-4000-8000-000000000001",
        buddyId: buddyIds.nova,
        role: "you",
        text: "Can you get the login fix reviewed before lunch?",
        at: "2026-12-01T08:05:00.000Z",
      },
      {
        messageId: "8b000000-0000-4000-8000-000000000002",
        buddyId: buddyIds.nova,
        role: "buddy",
        text: "On it. **Tess** is adding tests and **Rex** reviews the diff once they pass. I'll ping you when the PR is green.",
        at: "2026-12-01T08:06:00.000Z",
      },
      {
        messageId: "8b000000-0000-4000-8000-000000000003",
        buddyId: buddyIds.tess,
        role: "you",
        text: "Does the new test cover Shift+Enter too?",
        at: "2026-12-01T08:25:00.000Z",
      },
      {
        messageId: "8b000000-0000-4000-8000-000000000004",
        buddyId: buddyIds.tess,
        role: "buddy",
        text: "Not yet. Adding it now:\n\n- Enter sends one request\n- Shift+Enter sends one request",
        at: "2026-12-01T08:26:00.000Z",
      },
      {
        messageId: "8b000000-0000-4000-8000-000000000005",
        buddyId: buddyIds.nova,
        role: "buddy",
        text: "- **Update the README** finished.\n- **Clean the build output** waits for your approval.",
        at: "2026-12-01T08:30:00.000Z",
        report: {
          items: [
            {
              itemId: "8b100000-0000-4000-8000-000000000001",
              threadId: ids.stopped,
              title: "Update the README",
              kind: "finished",
              text: "finished. The install steps match the new script.",
            },
            {
              itemId: "8b100000-0000-4000-8000-000000000002",
              threadId: ids.waiting,
              title: "Clean the build output",
              kind: "approval",
              text: "waits for your approval.",
              requestId: "r1",
            },
          ],
        },
      },
    ],
    messages: [
      {
        messageId: "m1",
        threadId: ids.working,
        role: "user",
        text: "The login form submits twice when you press Enter. Fix it and add a test.",
        attachments: [
          { name: "sign-in.png", mimeType: "image/png", path: "/demo/sign-in.png" },
          { name: "console.txt", mimeType: "text/plain", path: "/demo/console.txt" },
        ],
      },
      {
        messageId: "m2",
        threadId: ids.working,
        role: "assistant",
        text: "Found it: the form has both an onSubmit handler and an onKeyDown handler that calls submit. I removed the key handler and kept the native submit. The README typo is in its own PR: https://github.com/example/app/pull/43",
      },
      {
        messageId: "m3",
        threadId: ids.working,
        role: "assistant",
        turnId: ids.turn,
        text: 'Added a test that presses Enter once and checks that one request goes out:\n\n```tsx\nawait user.keyboard("{Enter}");\nexpect(requests).toHaveLength(1);\n```\n\nRunning the tests now with `pnpm test`.',
      },
      {
        messageId: "m3a",
        threadId: ids.working,
        role: "assistant",
        turnId: ids.turn,
        text: "",
        attachments: [{ name: "after.png", mimeType: "image/png", path: "/demo/after.png" }],
        visual: { kind: "image", caption: "The form after the fix", shownAt: new Date().toISOString() },
      },
      {
        messageId: "m3b",
        threadId: ids.working,
        role: "assistant",
        turnId: ids.turn,
        text: "",
        visual: { kind: "html", title: "Requests before and after", html: "-", shownAt: new Date().toISOString() },
      },
      {
        messageId: "m3c",
        threadId: ids.working,
        role: "agent",
        sourceThreadId: demoHelpers.tests,
        text: "The Enter test passes. Shift+Enter is next.",
      },
      {
        messageId: "h1",
        threadId: demoHelpers.tests,
        role: "user",
        text: "Write a test that presses Enter once in the login form and expects one request.",
      },
      {
        messageId: "h2",
        threadId: demoHelpers.review,
        role: "assistant",
        text: "The test covers Enter. Shift+Enter is missing.",
      },
      {
        messageId: "m4",
        threadId: ids.waiting,
        role: "user",
        text: "The build folder has stale files from the old bundler. Clean it up.",
      },
      {
        messageId: "m5",
        threadId: ids.waiting,
        role: "assistant",
        text: "The build folder only holds generated output, so I can delete it and rebuild.",
      },
      { messageId: "p1", threadId: PRICING_CHAT, role: "user", text: "Build the pricing page from the new plans." },
      {
        messageId: "p2",
        threadId: PRICING_CHAT,
        role: "assistant",
        text: "The three plans are in `src/plans.ts`. Two layouts fit them, so I need you to pick one.",
      },
      { messageId: "l1", threadId: PLAN_CHAT, role: "user", text: "Plan a search box for the settings page." },
      {
        messageId: "l2",
        threadId: PLAN_CHAT,
        role: "assistant",
        text: "1. Index every setting by its name and help text in `src/settings/index.ts`.\n2. Add a search box above the list, with results as you type.\n3. Open the setting and mark it when a result is picked.",
      },
      { messageId: "m6", threadId: ids.stopped, role: "user", text: "Update the README install steps." },
      {
        messageId: "n1",
        threadId: CHANGELOG_CHAT,
        role: "user",
        text: "Write the changelog for 1.4 from the merged pull requests.",
      },
      {
        messageId: "n2",
        threadId: CHANGELOG_CHAT,
        role: "assistant",
        turnId: CHANGELOG_TURNS[0],
        text: [
          "Drafted **1.4** from [the merged pull requests](https://github.com/example/app/pull/43). The sections follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the number follows https://semver.org/.",
          "- The sign-in form sends one request, see `src/auth/session.ts`",
          "- Forms use the browser's [submit event](https://developer.mozilla.org/en-US/docs/Web/API/HTMLFormElement/submit_event)",
          "- Background reading on [React](https://react.dev/reference/react-dom/components/form), [GitLab](https://gitlab.com/gitlab-org/gitlab) and the [local preview](http://localhost:5173/)",
          `\`\`\`ts\n${DEMO_CODE}\n\`\`\``,
        ].join("\n\n"),
      },
      {
        messageId: "n3",
        threadId: CHANGELOG_CHAT,
        role: "user",
        text: "Show me the new form, with a recording.",
      },
      {
        messageId: "n4",
        threadId: CHANGELOG_CHAT,
        role: "assistant",
        turnId: CHANGELOG_TURNS[1],
        text: [
          "The light and dark forms, then the recording:",
          "![The light form](docs/sign-in.png)",
          "![The dark form](docs/sign-in-dark.png)",
          '<video src="docs/sign-in.mp4" title="Signing in" controls></video>',
          '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120"><rect width="240" height="120" rx="16" fill="#eef2ff"/><circle cx="60" cy="60" r="28" fill="#2f5fe0"/><path d="M110 45h90M110 75h60" stroke="#161616" stroke-width="8" stroke-linecap="round"/></svg>\n```',
        ].join("\n\n"),
      },
      {
        messageId: "n5",
        threadId: CHANGELOG_CHAT,
        role: "assistant",
        turnId: CHANGELOG_TURNS[1],
        text: "",
        visual: { kind: "html", title: "Requests before and after", html: "-", shownAt: new Date().toISOString() },
      },
      {
        messageId: "n6",
        threadId: CHANGELOG_CHAT,
        role: "assistant",
        turnId: CHANGELOG_TURNS[1],
        text: "Tap the page to compare the two versions.",
      },
      { messageId: "m7", threadId: ids.stopped, role: "assistant", text: "Done. The install section now uses pnpm." },
      {
        messageId: "m8",
        threadId: ids.stopped,
        role: "assistant",
        text: 'Recorded the new flow:\n\n<video src="/demo/install.mp4" controls></video>',
      },
    ],
  });
}

const DEMO_CODE = `import { useState } from "react";

type Session = { user: string; expiresAt: number };

/** Signs in once, however often the form is submitted. */
export function useSignIn(send: (user: string) => Promise<Session>) {
  const [session, setSession] = useState<Session>();
  const [busy, setBusy] = useState(false);

  async function signIn(user: string) {
    if (busy) return;
    setBusy(true);
    try {
      const next = await send(user.trim());
      if (next.expiresAt > Date.now() + 60_000) setSession(next);
    } finally {
      setBusy(false);
    }
  }

  function signOut() {
    setSession(undefined);
  }

  return {
    busy,
    session,
    signIn,
    signOut,
    signedIn: session !== undefined,
  };
}`;

const DEMO_PAGE = `<style>
  .bars { display: grid; gap: 12px; padding: 16px; }
  .bar { height: 28px; border-radius: 8px; background: var(--accent); transition: width 0.3s; }
  button { padding: 10px 16px; border: 0; border-radius: 999px; background: var(--primary); color: var(--primary-foreground); font: inherit; }
</style>
<div class="bars">
  <div>Requests for one press of Enter: <strong id="count">2</strong></div>
  <div class="bar" id="bar" style="width: 100%"></div>
  <div><button id="switch">Show after the fix</button></div>
</div>
<script>
  let fixed = false;
  document.getElementById("switch").onclick = (event) => {
    fixed = !fixed;
    document.getElementById("count").textContent = fixed ? "1" : "2";
    document.getElementById("bar").style.width = fixed ? "50%" : "100%";
    event.target.textContent = fixed ? "Show before the fix" : "Show after the fix";
  };
</script>`;

/** How long a demo agent works before it answers. */
const DEMO_REPLY_MS = 2_500;

type Command = {
  type: string;
  threadId?: string;
  requestId?: string;
  terminalId?: string;
  worktreeId?: string;
  path?: string;
  offset?: number;
  queueId?: string;
  sessionId?: string;
  text?: string;
  permissionMode?: string | undefined;
  steer?: boolean;
  attachments?: { name: string; mimeType: string; dataBase64: string }[];
};

/** Files the demo chats carry, and the ones sent from the phone, by path. */
const demoFiles = new Map<string, { mimeType: string; dataBase64: string }>([
  ["/demo/sign-in.png", { mimeType: "image/png", dataBase64: DEMO_PICTURE }],
  ["/demo/after.png", { mimeType: "image/png", dataBase64: DEMO_PICTURE }],
  ["docs/sign-in-dark.png", { mimeType: "image/png", dataBase64: DEMO_TALL_PICTURE }],
  // "POST /session 200" twice.
  ["/demo/console.txt", { mimeType: "text/plain", dataBase64: "UE9TVCAvc2Vzc2lvbiAyMDAKUE9TVCAvc2Vzc2lvbiAyMDAK" }],
]);

/** Starts a turn with this message. The demo agent answers it a moment later (see answerTurn). */
function startTurn(projection: RuntimeProjection, command: Command): RuntimeProjection {
  const turnId = command.queueId;
  const attachments = (command.attachments ?? []).map((file) => {
    const path = `/demo/${command.queueId}/${file.name}`;
    demoFiles.set(path, file);
    return { name: file.name, mimeType: file.mimeType, path };
  });
  return RuntimeProjection.parse({
    ...projection,
    threads: projection.threads.map((thread) =>
      thread.threadId === command.threadId
        ? {
            ...thread,
            status: "working",
            activeTurnId: turnId,
            ...(command.permissionMode ? { permissionMode: command.permissionMode } : {}),
          }
        : thread,
    ),
    queuedMessages: (projection.queuedMessages ?? []).filter((entry) => entry.queueId !== command.queueId),
    messages: [
      ...(projection.messages ?? []),
      {
        messageId: command.queueId,
        threadId: command.threadId,
        role: "user",
        text: command.text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(command.steer ? { steered: true } : {}),
        createdAt: new Date().toISOString(),
      },
    ],
  });
}

/** Ends the turn startTurn began, with a reply. Nothing happens when it was stopped or steered in the meantime. */
function answerTurn(projection: RuntimeProjection, command: Command): RuntimeProjection | undefined {
  const turnId = command.queueId;
  const thread = projection.threads.find((entry) => entry.threadId === command.threadId);
  if (!thread || thread.activeTurnId !== turnId) return undefined;
  return RuntimeProjection.parse({
    ...projection,
    threads: projection.threads.map((entry) =>
      entry === thread ? { ...entry, status: "idle", activeTurnId: undefined } : entry,
    ),
    messages: [
      ...(projection.messages ?? []),
      {
        messageId: `${command.queueId}-reply`,
        threadId: command.threadId,
        role: "assistant",
        turnId,
        text: thread.forkOf
          ? "The key handler called `submit()` on top of the form's own submit, so one press sent two requests."
          : "Got it. I'll do that next.",
        createdAt: new Date().toISOString(),
      },
    ],
  });
}

/** Git state the projection does not carry: commits made in the demo that are not pushed yet. */
type DemoGit = { ahead: number };

function demoBranches(git: DemoGit): GitBranchesResult {
  return {
    current: "feature/login",
    defaultBranch: "main",
    local: ["main", "feature/login", "fix/navbar-overflow", "docs/install-steps"],
    remote: ["main", "feature/login", "fix/navbar-overflow", "release/1.4"],
    details: { "feature/login": { upstream: { name: "origin/feature/login", ahead: git.ahead, behind: 0 } } },
  };
}

/** Each new review needs a newer time than the last one, since the app waits for exactly that. */
function nextReviews(projection: RuntimeProjection, worktreeId: string | undefined, change: Partial<ReviewProjection>) {
  return (projection.reviews ?? []).map((review) =>
    review.worktreeId === worktreeId
      ? { ...review, ...change, updatedAt: new Date(Date.parse(review.updatedAt) + 1_000).toISOString() }
      : review,
  );
}

/** What a command does to the demo projection, and the result it answers with. */
function apply(
  projection: RuntimeProjection,
  command: Command,
  git: DemoGit,
): {
  next?: RuntimeProjection;
  result?: unknown;
  later?: (projection: RuntimeProjection) => RuntimeProjection | undefined;
} {
  switch (command.type) {
    case "thread.start":
      return {
        next: RuntimeProjection.parse({
          ...projection,
          threads: [
            ...projection.threads,
            {
              ...command,
              status: "idle",
              createdAt: new Date().toISOString(),
              capabilities: { modelSwitch: "in-session", permissionSwitch: "in-session" },
            },
          ],
        }),
      };
    case "thread.queue": {
      const busy = projection.threads.find((thread) => thread.threadId === command.threadId)?.status === "working";
      if (!busy || command.steer) {
        return { next: startTurn(projection, command), later: (latest) => answerTurn(latest, command) };
      }
      const { attachments: _attachments, ...message } = command;
      return {
        next: RuntimeProjection.parse({
          ...projection,
          queuedMessages: [...(projection.queuedMessages ?? []), { ...message, queuedAt: new Date().toISOString() }],
        }),
      };
    }
    case "thread.steer": {
      const queued = projection.queuedMessages?.find((entry) => entry.queueId === command.queueId);
      if (!queued) return {};
      const sent: Command = { type: "thread.queue", ...queued, steer: true, attachments: [] };
      return { next: startTurn(projection, sent), later: (latest) => answerTurn(latest, sent) };
    }
    case "thread.queue.remove":
      return {
        next: {
          ...projection,
          queuedMessages: (projection.queuedMessages ?? []).filter((entry) => entry.queueId !== command.queueId),
        },
      };
    case "thread.interrupt":
      return {
        next: {
          ...projection,
          threads: projection.threads.map((thread) =>
            thread.threadId === command.threadId ? { ...thread, status: "idle", activeTurnId: undefined } : thread,
          ),
        },
      };
    case "session.delete": {
      const gone = new Set(
        projection.threads.filter((thread) => thread.sessionId === command.sessionId).map((thread) => thread.threadId),
      );
      return {
        next: {
          ...projection,
          threads: projection.threads.filter((thread) => !gone.has(thread.threadId)),
          messages: (projection.messages ?? []).filter((message) => !gone.has(message.threadId)),
        },
      };
    }
    case "thread.attachment.read": {
      const file = demoFiles.get(command.path ?? "");
      return {
        result: file && {
          name: command.path?.split("/").at(-1),
          mimeType: file.mimeType,
          size: Math.floor((file.dataBase64.length * 3) / 4),
          dataBase64: file.dataBase64,
        },
      };
    }
    case "thread.visual.read":
      return { result: { html: DEMO_PAGE } };
    case "files.readVideo": {
      const size = Math.floor((DEMO_VIDEO.replace(/=+$/u, "").length * 3) / 4);
      return {
        result: {
          mimeType: "video/mp4",
          size,
          version: "demo",
          offset: command.offset ?? 0,
          dataBase64: (command.offset ?? 0) === 0 ? DEMO_VIDEO : "",
        },
      };
    }
    case "files.readData":
    case "files.readImage": {
      const file = demoFiles.get(command.path ?? "") ?? { mimeType: "image/png", dataBase64: DEMO_PICTURE };
      return {
        result: {
          path: command.path ?? "preview.png",
          version: "demo",
          mimeType: file.mimeType,
          size: Math.floor((file.dataBase64.length * 3) / 4),
          dataBase64: file.dataBase64,
        },
      };
    }
    case "review.refresh":
      return { next: { ...projection, reviews: nextReviews(projection, command.worktreeId, {}) } };
    case "review.git.branches":
      return { result: demoBranches(git) };
    case "review.commit":
      git.ahead += 1;
      return {
        next: { ...projection, reviews: nextReviews(projection, command.worktreeId, { files: [], state: "clean" }) },
      };
    case "limits.read":
      return { result: demoLimits() };
    case "accounts.list":
      return {
        result: {
          accounts: demoLimits()
            .readings.filter((reading) => reading.accountId !== "usual")
            .map((reading) => ({
              id: reading.accountId,
              provider: reading.provider,
              label: reading.label,
              kind: "sign-in",
            })),
        },
      };
    case "usage.read":
      return { result: demoUsage((command as Command & { range?: string }).range ?? "30d") };
    case "review.pr.status":
      return { result: demoPullRequestStatus(command.worktreeId) };
    case "review.pr.comments":
      return { result: demoPullRequestComments() };
    case "review.pr.checkLog":
      return { result: { excerpt: DEMO_CHECK_LOG, truncated: true } };
    case "buddy.chat.send": {
      const sent = command as Command & {
        buddyId: string;
        messageId: string;
        text: string;
        attachments?: { name: string }[];
      };
      const at = new Date().toISOString();
      // The runtime saves the photos and lists their paths after the words; the demo makes up the paths.
      const files = (sent.attachments ?? []).map((file) => `- \`C:/Users/demo/.zli/attachments/${file.name}\``);
      const text = files.length > 0 ? [sent.text, "", "Attached files:", ...files].join("\n") : sent.text;
      return {
        next: {
          ...projection,
          buddyMessages: [
            ...(projection.buddyMessages ?? []),
            { messageId: sent.messageId, buddyId: sent.buddyId, role: "you", text, at },
            {
              messageId: `${sent.messageId.slice(0, -4)}beef`,
              buddyId: sent.buddyId,
              role: "buddy",
              text: "Got it. I'll take a look and get back to you here.",
              at: new Date(Date.parse(at) + 1).toISOString(),
            },
          ],
        },
      };
    }
    case "review.pr.push":
      git.ahead = 0;
      return { result: { branch: "feature/login", remote: "origin" } };
    case "files.diff": {
      const review = projection.reviews?.find((candidate) => candidate.worktreeId === command.worktreeId);
      const listed = review?.files.some((file) => file.path === command.path);
      const patch = listed && command.path ? (DEMO_PATCHES[command.path]?.patch ?? "") : "";
      return { result: { path: command.path, binary: false, patch, truncated: false } };
    }
    case "thread.respond":
    case "thread.user-input":
      return {
        next: {
          ...projection,
          requests: (projection.requests ?? []).filter((request) => request.requestId !== command.requestId),
          threads: projection.threads.map((thread) =>
            thread.threadId === command.threadId && thread.status === "waiting"
              ? { ...thread, status: thread.activeTurnId ? "working" : "idle" }
              : thread,
          ),
        },
      };
    case "thread.stop": {
      const { threadId } = command;
      return {
        next: {
          ...projection,
          threads: projection.threads.map((thread) =>
            thread.threadId === threadId ? { ...thread, status: "stopped", activeTurnId: undefined } : thread,
          ),
          requests: (projection.requests ?? []).filter((request) => request.threadId !== threadId),
        },
      };
    }
    case "secrets.save": {
      const { secrets } = command as Command & { secrets: { name: string }[] };
      return { result: { refs: secrets.map(({ name }) => `${name}:${"demo".repeat(6).slice(0, 22)}`) } };
    }
    case "files.list":
      return { result: DEMO_FILE_LIST };
    case "skills.list":
      return { result: DEMO_SKILLS };
    case "issues.sources":
      return { result: { sources: ["github"] } };
    case "issues.list":
      return { result: DEMO_ISSUES };
    case "issues.get":
      return { result: DEMO_ISSUE };
    case "thread.history":
      return { result: { messages: [], more: false, lost: false } };
    case "terminal.read":
      return { result: { terminalId: command.terminalId, text: TERMINAL_TEXT, truncated: false } };
    default: {
      const next = applyBuddyCommand(projection, command);
      return next ? { next } : {};
    }
  }
}

function demoSettings(projection: RuntimeProjection): NonNullable<RuntimeProjection["buddySettings"]> {
  return projection.buddySettings ?? { paused: false, quality: "balanced" };
}

/** Buddy and group commands, played out on the demo projection the way the runtime records them. */
function applyBuddyCommand(projection: RuntimeProjection, command: Command): RuntimeProjection | undefined {
  const at = new Date().toISOString();
  const raw = command as Record<string, unknown> & Command;
  const buddies = projection.buddies ?? [];
  const mapBuddy = (buddyId: unknown, change: (buddy: BuddyProjection) => BuddyProjection) => ({
    ...projection,
    buddies: buddies.map((buddy) => (buddy.buddyId === buddyId ? change(buddy) : buddy)),
  });
  switch (command.type) {
    case "buddy.create": {
      const buddy = raw.buddy as BuddyProjection;
      return {
        ...projection,
        buddies: [
          ...buddies,
          { ...buddy, order: buddies.length, memory: [], pendingMemory: [], createdAt: at, updatedAt: at },
        ],
      };
    }
    case "buddy.update": {
      const changes = { ...(raw.changes as Record<string, unknown>) };
      // Empty text and a zero budget take the value away, as the runtime does.
      for (const key of ["title", "personality", "sampleReply", "instructions"]) {
        if (changes[key] === "") changes[key] = undefined;
      }
      if (changes.budgetUsd === 0) changes.budgetUsd = undefined;
      return mapBuddy(raw.buddyId, (buddy) => ({ ...buddy, ...changes, updatedAt: at }) as BuddyProjection);
    }
    case "buddy.archive":
      return mapBuddy(raw.buddyId, (buddy) => ({ ...buddy, archived: true }));
    case "buddy.setPrimary":
      return {
        ...projection,
        buddies: buddies.map((buddy) => ({
          ...buddy,
          role: buddy.buddyId === raw.buddyId ? "primary" : "buddy",
        })),
      };
    case "buddy.memory.accept":
      return mapBuddy(raw.buddyId, (buddy) => {
        const note = buddy.pendingMemory.find((entry) => entry.noteId === raw.noteId);
        return note
          ? {
              ...buddy,
              pendingMemory: buddy.pendingMemory.filter((entry) => entry.noteId !== raw.noteId),
              memory: [...buddy.memory, note],
            }
          : buddy;
      });
    case "buddy.memory.remove":
      return mapBuddy(raw.buddyId, (buddy) => ({
        ...buddy,
        pendingMemory: buddy.pendingMemory.filter((entry) => entry.noteId !== raw.noteId),
        memory: buddy.memory.filter((entry) => entry.noteId !== raw.noteId),
      }));
    case "buddy.memory.add":
      return mapBuddy(raw.buddyId, (buddy) => ({
        ...buddy,
        memory: [...buddy.memory, { ...(raw.note as BuddyProjection["memory"][number]), at }],
      }));
    case "buddies.pause":
    case "buddies.resume":
      return {
        ...projection,
        buddySettings: { ...demoSettings(projection), paused: command.type === "buddies.pause" },
      };
    case "buddies.team":
      return {
        ...projection,
        buddySettings: {
          ...demoSettings(projection),
          team: raw.team as NonNullable<NonNullable<RuntimeProjection["buddySettings"]>["team"]>,
        },
      };
    case "buddies.watch.set":
      return {
        ...projection,
        ...applyBuddyEvent(projection, { type: "buddies.watch.changed", on: raw.on === true }, at),
      };
    case "buddies.manage.set": {
      const thread = projection.threads.find((entry) => entry.threadId === raw.threadId);
      if (!thread) return projection;
      const managed = { chat: mutedAs(thread), ...(typeof raw.goal === "string" ? { goal: raw.goal } : {}) };
      return { ...projection, ...applyBuddyEvent(projection, { type: "buddies.manage.added", managed }, at) };
    }
    case "buddies.manage.remove": {
      const thread = projection.threads.find((entry) => entry.threadId === raw.threadId);
      if (!thread) return projection;
      return {
        ...projection,
        ...applyBuddyEvent(projection, { type: "buddies.manage.removed", chat: mutedAs(thread) }, at),
      };
    }
    case "buddies.manage.stop":
      return { ...projection, managed: [] };
    case "buddies.watch.offered":
      return { ...projection, ...applyBuddyEvent(projection, { type: "buddies.watch.offer.made" }, at) };
    case "buddies.quality":
      return {
        ...projection,
        buddySettings: { ...demoSettings(projection), quality: raw.quality as "save" | "balanced" | "best" },
      };
    case "buddies.about.add": {
      const settings = demoSettings(projection);
      const note = raw.note as { noteId: string; text: string };
      return {
        ...projection,
        buddySettings: { ...settings, aboutMe: [...(settings.aboutMe ?? []), { ...note, at }] },
      };
    }
    case "buddies.about.remove": {
      const settings = demoSettings(projection);
      return {
        ...projection,
        buddySettings: { ...settings, aboutMe: (settings.aboutMe ?? []).filter((note) => note.noteId !== raw.noteId) },
      };
    }
    case "buddies.group.create":
      return {
        ...projection,
        buddyGroups: [
          ...(projection.buddyGroups ?? []),
          { ...(raw.group as BuddyGroup), createdAt: at, updatedAt: at },
        ],
      };
    case "buddies.group.update":
      return {
        ...projection,
        buddyGroups: (projection.buddyGroups ?? []).map((group) =>
          group.groupId === raw.groupId
            ? ({ ...group, ...(raw.changes as Partial<BuddyGroup>), updatedAt: at } as BuddyGroup)
            : group,
        ),
      };
    case "buddies.group.remove":
      return {
        ...projection,
        buddyGroups: (projection.buddyGroups ?? []).filter((group) => group.groupId !== raw.groupId),
      };
    case "buddies.team.send": {
      const group = (projection.buddyGroups ?? []).find((entry) => entry.groupId === raw.groupId);
      if (!group) return undefined;
      const files = ((raw.attachments ?? []) as { name: string }[]).map(
        (file) => `- \`C:/Users/demo/.zli/attachments/${file.name}\``,
      );
      const text = files.length > 0 ? [String(raw.text), "", "Attached files:", ...files].join("\n") : String(raw.text);
      // An @Name reaches that buddy; otherwise the lead answers.
      const named = buddies.filter(
        (buddy) =>
          group.buddyIds.includes(buddy.buddyId) && text.toLowerCase().includes(`@${buddy.name.toLowerCase()}`),
      );
      const to = named.length > 0 ? named : buddies.filter((buddy) => buddy.buddyId === group.leadId);
      const team = String(raw.messageId);
      const copies = to.map((buddy, index) => ({
        messageId: `${team.slice(0, -4)}${String(index).padStart(4, "0")}`,
        buddyId: buddy.buddyId,
        role: "you" as const,
        text,
        at,
        team,
        group: group.groupId,
      }));
      const answers = to.map((buddy, index) => ({
        messageId: `${team.slice(0, -4)}${String(index + 10).padStart(4, "a")}`,
        buddyId: buddy.buddyId,
        role: "buddy" as const,
        text: `On it. I'll report back here, ${buddy.name === "Nova" ? "and hand parts to the team if it needs them" : "once it's done"}.`,
        at: new Date(Date.parse(at) + 1 + index).toISOString(),
        team,
      }));
      return { ...projection, buddyMessages: [...(projection.buddyMessages ?? []), ...copies, ...answers] };
    }
    default:
      return undefined;
  }
}

/** What a demo desktop shows: its own chats, its other machines, and what one of those runs. */
export type DemoDesktop = {
  projection: () => RuntimeProjection;
  machines: () => PhoneMachine[];
  machine: (machineId: string) => RuntimeProjection;
};

const sampleDesktop: DemoDesktop = {
  projection: demoProjection,
  machines: () => [demoMachine(), demoSandbox()],
  machine: (machineId) => (machineId === "demo-sandbox" ? demoSandboxProjection() : demoMachineProjection()),
};

export const openDemoSession = (): Promise<RemoteSession> => openDemoDesktop(sampleDesktop);

/**
 * A desktop inside the app, for screenshots and trying the app without one. It answers the runtime
 * handshake with the demo projection, accepts every command, and plays out answers and stops so the
 * live status reacts to its buttons.
 */
export async function openDemoDesktop(desktop: DemoDesktop): Promise<RemoteSession> {
  let projection = desktop.projection();
  const git: DemoGit = { ahead: 0 };
  let closed = false;
  const messageListeners = new Set<(message: unknown) => void>();
  const closeListeners = new Set<(info: RemoteCloseInfo) => void>();
  const emit = (message: unknown) =>
    queueMicrotask(() => {
      if (closed) return;
      for (const listener of messageListeners) listener(message);
    });

  const updateListeners = new Set<(update: ServerUpdate) => void>();
  const update = (message: ServerUpdate) =>
    queueMicrotask(() => {
      if (closed) return;
      for (const listener of updateListeners) listener(message);
    });
  const changes = new Set<() => void>();
  const show = (changed: RuntimeProjection | undefined) => {
    if (!changed) return;
    projection = RuntimeProjection.parse({ ...changed, lastSequence: projection.lastSequence + 1 });
    for (const listener of changes) listener();
    emit({ type: "projection", projection });
  };
  const run = (command: Command): unknown => {
    const { next, result, later } = apply(projection, command, git);
    show(next);
    if (later) setTimeout(() => show(later(projection)), DEMO_REPLY_MS);
    return result;
  };
  const runs = new DemoRuns({
    projection: () => projection,
    show,
    onChange: (groups) => update({ type: "gateway.runs", groups }),
  });
  projection = runs.seed(projection);
  const switches = new ChatSwitches();
  let lastId = 0;
  const stopSwitches = new ChatSwitchRunner(switches, {
    projection: () => projection,
    subscribe: (listener) => {
      changes.add(listener);
      return () => changes.delete(listener);
    },
    newId: () => {
      lastId += 1;
      return `80000000-0000-4000-8000-${String(lastId).padStart(12, "0")}`;
    },
    readFile: async () => undefined,
    context: async () => undefined,
    send: async (command) => {
      run(command as Command);
      return undefined;
    },
  }).start();
  switches.subscribe(() => update({ type: "gateway.switches", switches: switches.summary() }));

  const proposal: MobileProposal = {
    proposalId: "7a0c1c52-6d0e-4c43-9f0f-2f6f0c7b1a01",
    worktreeId: ids.feature,
    source: "agent",
    sourceLabel: "Proposed by the agent in feature/login",
    title: "Install expo-secure-store",
    reason: "The login form keeps its session token in the phone's secure storage.",
    action: { kind: "command", program: "npx", args: ["expo", "install", "expo-secure-store"], cwd: "." },
    state: "pending",
    createdAt: "2026-10-28T09:30:00.000Z",
  };
  const deviceId = "android-avd:Demo";
  let control: ((event: ServerControl) => void) | undefined;
  let held = false;
  let running = true;
  const transport: RemoteTransport = {
    onControl(listener) {
      control = listener;
      return () => {
        control = undefined;
      };
    },
    send(input) {
      const deviceMessage = input as ClientControl;
      if (deviceMessage.type === "gateway.machines.follow") {
        update({ type: "gateway.machines", machines: desktop.machines() });
        return;
      }
      if (deviceMessage.type === "gateway.machine.open") {
        // The environment stays the same, so the runtime handshake still answers; only the chats change.
        projection = desktop.machine(deviceMessage.machineId);
        return;
      }
      if (deviceMessage.type === "gateway.switches.follow") {
        update({ type: "gateway.switches", switches: switches.summary() });
        return;
      }
      if (deviceMessage.type === "gateway.switch") {
        const { requestId, request } = deviceMessage;
        update({
          type: "gateway.switch.answer",
          requestId,
          answer:
            request.action === "context"
              ? {}
              : request.action === "prompts"
                ? { prompts: DEMO_PROMPTS }
                : switches.act(request),
        });
        return;
      }
      if (deviceMessage.type === "gateway.runs.follow") {
        update({ type: "gateway.runs", groups: runs.groups() });
        return;
      }
      if (deviceMessage.type === "gateway.runs.start" || deviceMessage.type === "gateway.runs.keep") {
        const { requestId, type, ...asked } = deviceMessage;
        const action = PhoneRunAction.safeParse({ action: type === "gateway.runs.start" ? "start" : "keep", ...asked });
        const answer = action.success ? runs.act(action.data) : { error: action.error.issues[0]?.message };
        update({ type: "gateway.runs.answer", requestId, answer });
        return;
      }
      if (deviceMessage.type === "gateway.scratch.ensure") {
        const answer = runs.scratch();
        update({ type: "gateway.scratch", requestId: deviceMessage.requestId, answer });
        return;
      }
      if (deviceMessage.type === "gateway.proposals.follow") {
        update({ type: "gateway.proposals", proposals: [proposal] });
        return;
      }
      if (deviceMessage.type === "gateway.proposal.answer") {
        const answered =
          deviceMessage.answer === "run"
            ? { ...proposal, state: "started" as const, terminalId: ids.shell }
            : { ...proposal, state: "dismissed" as const };
        update({ type: "gateway.proposals", proposals: [] });
        update({
          type: "gateway.proposal.answered",
          requestId: deviceMessage.requestId,
          answer: { proposal: answered },
        });
        return;
      }
      if (deviceMessage.type === "gateway.file.save") {
        const { requestId, name } = deviceMessage;
        update({ type: "gateway.file.saved", requestId, answer: { path: `/demo/files/${name}` } });
        return;
      }
      if (deviceMessage.type === "gateway.devices") {
        const { op } = deviceMessage.request;
        if (op === "take") held = true;
        if (op === "release" || op === "stop" || op === "shutdown") held = false;
        if (op === "shutdown" || op === "boot") running = op === "boot";
        if (op === "watch")
          control?.({
            type: "gateway.devices",
            event: { kind: "still", deviceId, width: 640, height: 400, data: DEMO_PICTURE },
          });
        control?.({
          type: "gateway.devices",
          event: {
            kind: "list",
            devices: [
              {
                deviceId,
                name: "Demo emulator",
                kind: "emulator",
                platform: "android",
                state: running ? "online" : "shutdown",
                lease: held
                  ? { ownerId: "self", ownerLabel: "Phone", kind: "person", acquiredAt: new Date().toISOString() }
                  : null,
              },
            ],
          },
        });
        return;
      }
      const message = input as { type: string; request?: { commandId: string; command: Command } };
      switch (message.type) {
        case "hello":
          emit({ type: "hello", protocolVersion: 1, environment: projection.environment });
          return;
        case "subscribe":
        case "projection.get":
          emit({ type: "projection", projection });
          return;
        case "terminal.attach":
          emit({
            type: "terminal.snapshot",
            snapshot: { terminalId: ids.shell, chunks: [], nextSequence: 4, truncated: false },
          });
          return;
        case "command": {
          if (!message.request) return;
          const result = run(message.request.command);
          emit({ type: "response", response: { commandId: message.request.commandId, accepted: true, result } });
          return;
        }
      }
    },
    close() {
      if (closed) return;
      closed = true;
      stopSwitches();
      runs.stop();
      for (const listener of closeListeners) listener({ failure: "network", code: 1000 });
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    },
    onUpdate(listener) {
      updateListeners.add(listener);
      return () => updateListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
  };

  return {
    transport,
    ready: {
      type: "gateway.ready",
      desktopName: demoPairing.desktopName,
      devices: true,
      environmentId: projection.environment.environmentId,
      hosts: demoPairing.hosts,
      port: demoPairing.port,
      switches: true,
      runs: true,
      scratch: true,
      files: true,
      proposals: true,
      prompts: true,
      machines: true,
    },
  };
}
