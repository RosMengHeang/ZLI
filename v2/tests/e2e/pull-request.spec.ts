import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

import { expect, test } from "@playwright/test";

import {
  closeDesktop,
  createGitFixture,
  type DesktopFixture,
  git,
  launchDesktop,
  openCreateWorktree,
  openNewAgentOptions,
  togglePanel,
  waitForWorktreeReady,
  worktreeFolderOf,
} from "./desktop-fixtures.js";

const execFileAsync = promisify(execFile);
const PR_URL = "https://github.com/zli/fixture/pull/7";

// Stands in for the GitHub CLI: signed in, no pull request until `gh pr create` runs, and every call logged.
// Reviews and auto-merge rewrite pr.json the way GitHub would report them on the next `gh pr view`.
// It is a Node script so it runs on every OS; installFakeGh puts a gh launcher for it on PATH.
const FAKE_GH = `
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const state = process.env.ZLI_FAKE_GH_STATE;
const args = process.argv.slice(2);
const line = args.join(" ");
appendFileSync(join(state, "calls.log"), line + "\\n");
const prFile = join(state, "pr.json");
const editPr = (pattern, replacement) =>
  writeFileSync(prFile, readFileSync(prFile, "utf8").replace(pattern, replacement));
const done = (output = "") => {
  process.stdout.write(output);
  process.exit(0);
};
if (args[0] === "--version") done("gh version 2.0.0 (fake)\\n");
if (args[0] === "auth") done();
// The fixture's remote is a local folder, so this is what ties the repository to github.com.
if (args[0] === "repo") done('{"url":"https://github.com/zli/fixture","parent":null}');
if (args[0] === "pr") {
  if (args[1] === "list") {
    const listFile = join(state, "list.json");
    done(existsSync(listFile) ? readFileSync(listFile, "utf8") : "[]");
  }
  if (args[1] === "view") {
    if (existsSync(prFile)) done(readFileSync(prFile, "utf8"));
    process.stderr.write('no pull requests found for branch "' + args[2] + '"\\n');
    process.exit(1);
  }
  if (args[1] === "create") {
    const draft = args.includes("--draft");
    writeFileSync(prFile, JSON.stringify({ url: "${PR_URL}", state: "OPEN", isDraft: draft, number: 7 }));
    done("${PR_URL}\\n");
  }
  if (args[1] === "review") {
    if (args[3] === "--approve") editPr(/"reviewDecision":"[A-Z_]*"/, '"reviewDecision":"APPROVED"');
    done();
  }
  if (args[1] === "comment") done();
  if (args[1] === "merge" && line.includes("--disable-auto")) {
    editPr(/"autoMergeRequest":\\{[^}]*\\}/, '"autoMergeRequest":null');
    done();
  }
  if (args[1] === "merge" && line.includes("--auto")) {
    editPr(/"autoMergeRequest":null/, '"autoMergeRequest":{"mergeMethod":"SQUASH"}');
    done();
  }
}
if (args[0] === "api") {
  if (line.includes("addPullRequestReviewThreadReply")) {
    done('{"data":{"addPullRequestReviewThreadReply":{"comment":{"id":"C9","author":{"login":"me"},"body":"Thanks, fixed."}}}}');
  }
  if (line.includes("unresolveReviewThread")) {
    done('{"data":{"unresolveReviewThread":{"thread":{"id":"T1","isResolved":false}}}}');
  }
  if (line.includes("resolveReviewThread")) {
    done('{"data":{"resolveReviewThread":{"thread":{"id":"T1","isResolved":true}}}}');
  }
  done(readFileSync(join(state, "comments.json"), "utf8"));
}
if (args[0] === "run") {
  done(
    [
      "test\\tUNKNOWN STEP\\t2026-01-01T00:00:00.0000000Z ##[group]Run pnpm test",
      "test\\tUNKNOWN STEP\\t2026-01-01T00:00:01.0000000Z boom: expected true to be false",
      "test\\tUNKNOWN STEP\\t2026-01-01T00:00:02.0000000Z ##[error]Process completed with exit code 1.",
    ].join("\\n") + "\\n",
  );
}
process.stderr.write("unexpected gh " + line + "\\n");
process.exit(2);
`;

// The Windows launcher for the stand-in gh. A .cmd shim would not do: cmd.exe cuts each argument at its first
// line break, and `gh api graphql` sends multi-line queries. This passes its command line to Node unchanged.
const WINDOWS_LAUNCHER = (node: string, script: string) => `
using System;
using System.Diagnostics;
static class FakeGh {
  static int Main() {
    string line = Environment.CommandLine;
    int end = line.StartsWith("\\"") ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
    string rest = end <= 0 || end >= line.Length ? "" : line.Substring(end);
    var start = new ProcessStartInfo(@"${node}", "\\"" + @"${script}" + "\\"" + rest);
    start.UseShellExecute = false;
    using (var child = Process.Start(start)) {
      child.WaitForExit();
      return child.ExitCode;
    }
  }
}
`;

/** Puts the stand-in gh on PATH: a small gh.exe on Windows, a shell launcher elsewhere, both running it with this Node. */
async function installFakeGh(root: string): Promise<{ ghState: string; env: Record<string, string> }> {
  const binDir = join(root, "bin");
  const ghState = join(root, "gh-state");
  await mkdir(binDir, { recursive: true });
  await mkdir(ghState, { recursive: true });
  const script = join(binDir, "fake-gh.cjs");
  await writeFile(script, FAKE_GH, "utf8");
  if (process.platform === "win32") {
    const source = join(root, "fake-gh.cs");
    await writeFile(source, WINDOWS_LAUNCHER(process.execPath, script), "utf8");
    const windir = process.env.WINDIR ?? "C:\\Windows";
    const csc = join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    await execFileAsync(csc, ["/nologo", `/out:${join(binDir, "gh.exe")}`, source]);
  } else {
    await writeFile(join(binDir, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
    await chmod(join(binDir, "gh"), 0o755);
  }
  // Windows spells the key Path, and a child given both Path and PATH sees only one, so reuse the existing key.
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  return {
    ghState,
    env: { [pathKey]: `${binDir}${delimiter}${process.env[pathKey] ?? ""}`, ZLI_FAKE_GH_STATE: ghState },
  };
}

test("creates a draft pull request from the Changes panel and opens it", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  const origin = join(root, "origin.git");
  await git(root, ["init", "--bare", origin]);
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);
  const { ghState, env: ghEnv } = await installFakeGh(root);

  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root, {
      env: ghEnv,
    });
    const page = fixture.page;
    await openCreateWorktree(page);
    const createWorktree = page.getByRole("dialog", { name: "Create worktree" });
    await createWorktree.getByLabel("Branch").fill("feature");
    await createWorktree.getByRole("button", { name: "Create worktree" }).click();
    await waitForWorktreeReady(page, "feature");
    const worktreePath = await worktreeFolderOf(page, "feature");
    await writeFile(join(worktreePath, "greeting.txt"), "hello from the feature branch\n", "utf8");

    await togglePanel(page, "Changes");
    await page.getByRole("button", { name: "Refresh changes" }).click();
    const section = page.getByRole("group", { name: "Pull request" });
    await page.getByRole("tab", { name: /^Pull request/u }).click();
    await expect(section).toContainText("No pull request");

    await section.getByRole("button", { name: "Create PR" }).click();
    const dialog = page.getByRole("dialog", { name: "Create pull request" });
    await expect(dialog.getByRole("alert")).toContainText("1 file has uncommitted changes");
    await expect(dialog.getByRole("button", { name: "Create PR" })).toBeDisabled();
    await dialog.getByRole("button", { name: "Commit first" }).click();
    await expect(dialog).toHaveCount(0);
    const commitMessage = page.getByLabel("Commit message");
    await expect(commitMessage).toBeFocused();
    await commitMessage.fill("Add a greeting");
    await page.getByRole("button", { name: "Commit 1 file" }).click();
    await expect.poll(() => git(worktreePath, ["log", "-1", "--format=%s"])).toBe("Add a greeting");

    // The step moved on by itself; the pull request can still be opened without pushing first.
    await expect(page.getByRole("tab", { name: /^Push/u })).toHaveAttribute("aria-selected", "true");
    await page.getByRole("tab", { name: /^Pull request/u }).click();
    await section.getByRole("button", { name: "Create PR" }).click();
    await expect(dialog.getByLabel("Title")).toHaveValue("Add a greeting");
    await expect(dialog.getByLabel("Description")).toHaveValue("- Add a greeting");
    await expect(dialog.getByRole("button", { name: "Base branch: main" })).toBeVisible();
    await expect(dialog.getByRole("checkbox", { name: /Create as draft/u })).toBeChecked();
    await dialog.getByRole("button", { name: "Create PR" }).click();
    await expect(dialog).toContainText("Opened as a draft", { timeout: 30_000 });
    await expect(dialog).toContainText(PR_URL);

    expect(await git(origin, ["rev-parse", "refs/heads/feature"])).toBe(await git(worktreePath, ["rev-parse", "HEAD"]));
    expect(await git(worktreePath, ["rev-parse", "--abbrev-ref", "feature@{upstream}"])).toBe("origin/feature");
    const calls = await readFile(join(ghState, "calls.log"), "utf8");
    expect(calls).toContain(
      "pr create --head feature --base main --title Add a greeting --body - Add a greeting --draft",
    );

    await dialog.getByRole("button", { name: "Open in browser" }).click();
    await expect.poll(() => page.evaluate(() => window.zli?.test?.takeExternalUrl?.())).toBe(PR_URL);
    await dialog.locator(".dialog-footer").getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);

    await expect(section).toContainText("#7");
    await expect(section).toContainText("Draft");
    await expect(section.getByRole("button", { name: "Create PR" })).toHaveCount(0);
    await section.getByRole("button", { name: "Open PR" }).click();
    await expect.poll(() => page.evaluate(() => window.zli?.test?.takeExternalUrl?.())).toBe(PR_URL);
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});

test("lists the repository's pull requests and checks one from a fork out in a new worktree", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  const origin = join(root, "origin.git");
  await git(root, ["init", "--bare", origin]);
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);
  // A fork's pull request: origin has its head only at refs/pull/21/head, and no branch of that name.
  await git(repo, ["switch", "-c", "vat"]);
  await writeFile(join(repo, "vat.txt"), "round each line\n", "utf8");
  await git(repo, ["add", "vat.txt"]);
  await git(repo, ["commit", "-m", "Round VAT per line"]);
  const head = await git(repo, ["rev-parse", "HEAD"]);
  await git(repo, ["push", "origin", "vat:refs/pull/21/head"]);
  await git(repo, ["switch", "main"]);
  await git(repo, ["branch", "-D", "vat"]);
  const { ghState, env: ghEnv } = await installFakeGh(root);
  await writeFile(
    join(ghState, "list.json"),
    JSON.stringify([
      {
        number: 21,
        url: "https://github.com/zli/fixture/pull/21",
        state: "OPEN",
        isDraft: false,
        title: "Fix rounding on VAT totals",
        body: "Rounds each line before summing.",
        author: { login: "sokha" },
        headRefName: "vat",
        baseRefName: "main",
        isCrossRepository: true,
        updatedAt: "2026-11-19T08:00:00Z",
      },
    ]),
    "utf8",
  );

  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root, { env: ghEnv });
    const page = fixture.page;
    await page.getByRole("button", { name: /^Pull requests/u }).click();
    const list = page.getByRole("navigation", { name: "Pull request list" });
    await expect(list.getByRole("button", { name: /Fix rounding on VAT totals/u })).toBeVisible({ timeout: 30_000 });
    await list.getByRole("button", { name: /Fix rounding on VAT totals/u }).click();
    await expect(page.locator(".pr-pane-description")).toContainText("Rounds each line before summing.");
    await expect(page.locator(".pr-pane-fork")).toHaveText("From a fork");

    await page.getByRole("button", { name: "Work on it" }).click();
    await waitForWorktreeReady(page, "pr-21");
    expect(await git(repo, ["rev-parse", "pr-21"])).toBe(head);
    // The page steps aside for the new worktree.
    await expect(page.locator(".pr-page")).toHaveCount(0);
    const calls = await readFile(join(ghState, "calls.log"), "utf8");
    expect(calls).toContain("pr list --state open --limit 50 --json");
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});

test("shows a pull request's checks and sends a failed check's log to an agent", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  const origin = join(root, "origin.git");
  await git(root, ["init", "--bare", origin]);
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);
  const { ghState, env: ghEnv } = await installFakeGh(root);
  await writeFile(
    join(ghState, "pr.json"),
    JSON.stringify({
      url: PR_URL,
      state: "OPEN",
      isDraft: false,
      number: 7,
      reviewDecision: "CHANGES_REQUESTED",
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "test",
          workflowName: "CI",
          status: "COMPLETED",
          conclusion: "FAILURE",
          detailsUrl: "https://github.com/zli/fixture/actions/runs/5/job/9",
        },
        {
          __typename: "CheckRun",
          name: "build",
          workflowName: "CI",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          detailsUrl: "https://github.com/zli/fixture/actions/runs/5/job/8",
        },
      ],
    }),
    "utf8",
  );

  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root, {
      env: ghEnv,
    });
    const page = fixture.page;
    await openCreateWorktree(page);
    const createWorktree = page.getByRole("dialog", { name: "Create worktree" });
    await createWorktree.getByLabel("Branch").fill("checks");
    await createWorktree.getByRole("button", { name: "Create worktree" }).click();
    await waitForWorktreeReady(page, "checks");

    await openNewAgentOptions(page);
    const newAgent = page.getByRole("dialog", { name: "New agent" });
    await newAgent.getByText("Codex", { exact: true }).click();
    await newAgent.getByText("Chat", { exact: true }).click();
    await newAgent.getByRole("button", { name: "Start agent" }).click();
    await expect(page.getByRole("textbox", { name: "Message Codex" })).toBeEnabled({ timeout: 20_000 });

    await togglePanel(page, "Changes");
    await page.getByRole("button", { name: "Refresh changes" }).click();
    const section = page.getByRole("group", { name: "Pull request" });
    await expect(section).toContainText("#7", { timeout: 30_000 });
    await expect(section).toContainText("Changes requested");
    await expect(section).toContainText("1 check failed");
    await expect(section.getByRole("list", { name: "Checks" })).toContainText("build");

    await section.getByRole("button", { name: "Send to agent" }).click();
    const send = page.getByRole("dialog", { name: "Send failed check" });
    await expect(send.getByLabel("Message preview")).toContainText("boom: expected true to be false", {
      timeout: 30_000,
    });
    await expect(send.getByLabel("Message preview")).toContainText("pull request #7");
    await send.getByRole("button", { name: "Send", exact: true }).click();
    await expect(send).toHaveCount(0);
    await expect(page.getByText(/Mock response: The CI check/u)).toBeVisible({ timeout: 20_000 });

    // The chat's footer shows the same pull request, with its failed check.
    await expect(page.locator(".pr-chip.is-failed .pr-chip-number")).toHaveText("#7", { timeout: 30_000 });
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});

test("reads a pull request's review comments and sends the picked ones to an agent", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  const origin = join(root, "origin.git");
  await git(root, ["init", "--bare", origin]);
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);
  const { ghState, env: ghEnv } = await installFakeGh(root);
  await writeFile(
    join(ghState, "pr.json"),
    JSON.stringify({ url: PR_URL, state: "OPEN", isDraft: false, number: 7, reviewDecision: "CHANGES_REQUESTED" }),
    "utf8",
  );
  await writeFile(
    join(ghState, "comments.json"),
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: "T1",
                  isResolved: false,
                  isOutdated: false,
                  path: "README.md",
                  line: 1,
                  comments: {
                    nodes: [
                      {
                        author: { login: "reviewer" },
                        body: "Make the title shorter.",
                        url: `${PR_URL}#discussion_r1`,
                        diffHunk: "@@ -0,0 +1 @@\n+# ZLI integration fixture",
                      },
                      { author: { login: "author" }, body: "Will do." },
                    ],
                  },
                },
                {
                  id: "T2",
                  isResolved: true,
                  path: "README.md",
                  line: 2,
                  comments: { nodes: [{ author: { login: "reviewer" }, body: "Already handled." }] },
                },
              ],
            },
            reviews: {
              nodes: [
                { id: "R1", author: { login: "reviewer" }, state: "CHANGES_REQUESTED", body: "Close, a few nits." },
              ],
            },
          },
        },
      },
    }),
    "utf8",
  );

  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root, {
      env: ghEnv,
    });
    const page = fixture.page;
    await openCreateWorktree(page);
    const createWorktree = page.getByRole("dialog", { name: "Create worktree" });
    await createWorktree.getByLabel("Branch").fill("reviewed");
    await createWorktree.getByRole("button", { name: "Create worktree" }).click();
    await waitForWorktreeReady(page, "reviewed");

    await openNewAgentOptions(page);
    const newAgent = page.getByRole("dialog", { name: "New agent" });
    await newAgent.getByText("Codex", { exact: true }).click();
    await newAgent.getByText("Chat", { exact: true }).click();
    await newAgent.getByRole("button", { name: "Start agent" }).click();
    await expect(page.getByRole("textbox", { name: "Message Codex" })).toBeEnabled({ timeout: 20_000 });

    await togglePanel(page, "Changes");
    await page.getByRole("button", { name: "Refresh changes" }).click();
    const section = page.getByRole("group", { name: "Pull request" });
    await expect(section).toContainText("#7", { timeout: 30_000 });
    await section.getByRole("button", { name: "Review comments", exact: true }).click();
    const comments = section.getByRole("region", { name: "Pull request comments" });
    await expect(comments).toContainText("2 open review comments", { timeout: 30_000 });
    await expect(comments).toContainText("README.md:1");
    await expect(comments).toContainText("Make the title shorter.");
    await expect(comments).toContainText("1 more reply");
    await expect(comments).not.toContainText("Already handled.");
    const calls = await readFile(join(ghState, "calls.log"), "utf8");
    expect(calls).toMatch(/^api graphql --hostname github.com -f query=.*-f owner=zli -f name=fixture -F number=7$/msu);

    await comments.getByRole("checkbox", { name: "Include Review by reviewer" }).uncheck();
    await comments.getByRole("button", { name: "Send 1 to agent" }).click();
    const send = page.getByRole("dialog", { name: "Send review comments" });
    const preview = send.getByLabel("Message preview");
    await expect(preview).toContainText("pull request #7");
    await expect(preview).toContainText("+# ZLI integration fixture");
    await expect(preview).toContainText("author: Will do.");
    await expect(preview).not.toContainText("Close, a few nits.");
    await send.getByRole("button", { name: "Send", exact: true }).click();
    await expect(send).toHaveCount(0);
    await expect(page.getByText(/Mock response: Please address this review comment from pull request #7/u)).toBeVisible(
      {
        timeout: 20_000,
      },
    );
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});

test("replies to and resolves a review thread, approves, and turns auto-merge on and off", async () => {
  test.skip(process.env.ZLI_RUN_E2E !== "1", "Electron integration tests run explicitly in CI.");
  const { root, repo } = await createGitFixture();
  const origin = join(root, "origin.git");
  await git(root, ["init", "--bare", origin]);
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);
  const { ghState, env: ghEnv } = await installFakeGh(root);
  await writeFile(
    join(ghState, "pr.json"),
    JSON.stringify({
      url: PR_URL,
      state: "OPEN",
      isDraft: false,
      number: 7,
      reviewDecision: "REVIEW_REQUIRED",
      autoMergeRequest: null,
      statusCheckRollup: [{ __typename: "CheckRun", name: "test", workflowName: "CI", status: "IN_PROGRESS" }],
    }),
    "utf8",
  );
  await writeFile(
    join(ghState, "comments.json"),
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: "T1",
                  isResolved: false,
                  isOutdated: false,
                  path: "README.md",
                  line: 1,
                  viewerCanReply: true,
                  viewerCanResolve: true,
                  viewerCanUnresolve: true,
                  comments: { nodes: [{ id: "C1", author: { login: "reviewer" }, body: "Make the title shorter." }] },
                },
              ],
            },
            reviews: { nodes: [] },
          },
        },
      },
    }),
    "utf8",
  );

  let fixture: DesktopFixture | undefined;
  try {
    fixture = await launchDesktop(repo, root, {
      env: ghEnv,
    });
    const page = fixture.page;
    await openCreateWorktree(page);
    const createWorktree = page.getByRole("dialog", { name: "Create worktree" });
    await createWorktree.getByLabel("Branch").fill("reviewing");
    await createWorktree.getByRole("button", { name: "Create worktree" }).click();
    await waitForWorktreeReady(page, "reviewing");

    await togglePanel(page, "Changes");
    await page.getByRole("button", { name: "Refresh changes" }).click();
    const section = page.getByRole("group", { name: "Pull request" });
    await expect(section).toContainText("#7", { timeout: 30_000 });
    const calls = () => readFile(join(ghState, "calls.log"), "utf8");

    await section.getByRole("button", { name: "Review comments" }).click();
    const comments = section.getByRole("region", { name: "Pull request comments" });
    await expect(comments).toContainText("1 open review comment", { timeout: 30_000 });
    await comments.getByRole("button", { name: "Reply on README.md:1" }).click();
    const reply = comments.getByRole("textbox", { name: "Reply on README.md:1" });
    await expect(reply).toBeFocused();
    await reply.fill("Thanks, fixed.");
    await reply.press("Control+Enter");
    await expect(comments).toContainText("1 more reply", { timeout: 30_000 });
    await expect(reply).toHaveCount(0);
    expect(await calls()).toContain("-f threadId=T1 -f body=Thanks, fixed.");

    await comments.getByRole("button", { name: "Resolve thread on README.md:1" }).click();
    await expect(comments).toContainText("Resolved", { timeout: 30_000 });
    await expect(comments).toContainText("No open review comments");
    await expect(comments.getByRole("button", { name: "Unresolve thread on README.md:1" })).toBeVisible();
    expect(await calls()).toMatch(/mutation\(\$threadId: ID!\) \{\s+resolveReviewThread/u);

    await section.getByRole("button", { name: "Review", exact: true }).click();
    const review = page.getByRole("dialog", { name: "Review pull request" });
    await review.getByRole("button", { name: "Approve" }).click();
    await review.getByRole("button", { name: "Submit review" }).click();
    await expect(review).toHaveCount(0, { timeout: 30_000 });
    await expect(section).toContainText("Approved", { timeout: 30_000 });
    expect(await calls()).toContain("pr review 7 --approve");

    await section.getByRole("button", { name: "Merge PR" }).click();
    const merge = page.getByRole("dialog", { name: "Merge pull request" });
    await merge.getByRole("button", { name: "Merge when ready" }).click();
    await expect(merge).toHaveCount(0, { timeout: 30_000 });
    await expect(section).toContainText("Auto-merge is on", { timeout: 30_000 });
    expect(await calls()).toContain("pr merge 7 --auto --squash");

    await section.getByRole("button", { name: "Turn off auto-merge" }).click();
    await expect(section).not.toContainText("Auto-merge is on", { timeout: 30_000 });
    expect(await calls()).toContain("pr merge 7 --disable-auto");
  } finally {
    if (fixture) await closeDesktop(fixture);
  }
});
