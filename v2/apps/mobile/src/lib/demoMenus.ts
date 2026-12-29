/** What the demo desktop answers when a message box asks for files, skills, issues and prompts. */
export const DEMO_FILE_LIST = {
  files: [
    { path: "README.md" },
    { path: "docs/api.md" },
    { path: "docs/release notes.md" },
    { path: "package.json" },
    { path: "src/api/client.ts" },
    { path: "src/auth/LoginForm.test.tsx", status: "untracked" },
    { path: "src/auth/LoginForm.tsx", status: "modified" },
    { path: "src/auth/session.ts", status: "modified" },
    { path: "src/main.tsx" },
    { path: "src/theme.ts" },
  ],
  truncated: false,
};

const agents = ["claude-code", "codex"];

export const DEMO_SKILLS = {
  skills: [],
  found: [
    {
      name: "release-notes",
      description: "Writes release notes from the merged pull requests",
      scope: "project",
      path: "/demo/skills/release-notes",
      dir: ".claude/skills",
      agents,
    },
    {
      name: "review",
      description: "Reads the changes and lists what could break",
      scope: "user",
      path: "/demo/skills/review",
      dir: ".claude/skills",
      agents,
    },
  ],
  libraryPath: "/demo/skills",
  sync: { enabled: true, outcomes: [] },
};

const issue = {
  source: "github",
  key: "57",
  reference: "#57",
  title: "Sign-in fails when the password has a space",
  state: "open",
  url: "https://github.com/example/app/issues/57",
  labels: [],
  assignees: [],
};

export const DEMO_ISSUES = { issues: [issue] };
export const DEMO_ISSUE = {
  issue: { ...issue, body: "Type a password with a space in it and press Enter.", comments: [] },
};

export const DEMO_PROMPTS = [
  {
    key: "shared:0",
    name: "Check before merge",
    prompt: "Read the changes on this branch. List what could break and what has no test.",
    source: "shared" as const,
  },
  {
    key: "personal:1",
    name: "Explain simply",
    prompt: "Explain what you just did in plain words, in three sentences.",
    source: "personal" as const,
  },
];
