import type { FileListEntry, GitBranchesResult, PullRequestInfo, ThreadMessageProjection } from "@zli-v2/contracts";

import { attachedSection, splitAttachedContext } from "./attachedContext.js";
import { fuzzyMatch } from "./fuzzy.js";

const MAX_BODY_CHARS = 4_000;
const MAX_DIFF_FILES = 30;
/** What "#" can attach: things ZLI knows about that the agent cannot see on its own. */
export type ContextKind = "diff" | "chat" | "pullRequest" | "issue" | "branch" | "terminal" | "browser";

export type ContextChoice = {
  key: string;
  kind: ContextKind;
  label: string;
  detail?: string | undefined;
  /** The block that goes out with the message, read when it is sent. */
  load(): Promise<string>;
};

export const CONTEXT_GROUPS: Record<ContextKind, string> = {
  diff: "Changes",
  chat: "Chats",
  pullRequest: "Pull requests",
  issue: "Issues",
  branch: "Branches",
  terminal: "Terminals",
  browser: "Browser",
};

/** Words that find a whole group, so "#pr" lists pull requests and "#term" lists terminals. */
const GROUP_WORDS: Record<ContextKind, string> = {
  diff: "diff changes uncommitted",
  chat: "chat session",
  pullRequest: "pr pull request",
  issue: "issue",
  branch: "branch",
  terminal: "terminal output",
  browser: "browser page",
};

const ORDER: readonly ContextKind[] = ["diff", "chat", "pullRequest", "issue", "branch", "terminal", "browser"];
const PER_GROUP = 8;

export const MAX_DIFF_CHARS = 24_000;
export const TERMINAL_LINES = 80;
const MAX_TRANSCRIPT_MESSAGES = 8;
const MAX_TRANSCRIPT_CHARS = 6_000;

/** Fuzzy on the label, detail, and group words. Groups keep their order; the best match leads each one. */
export function matchContext(query: string, choices: readonly ContextChoice[]): ContextChoice[] {
  const needle = query.trim();
  const scored = choices.flatMap((choice) => {
    if (!needle) return [{ choice, score: 0 }];
    // Read as a path whose file name is the label, so word starts and the label count most.
    const text = [GROUP_WORDS[choice.kind], choice.detail ?? "", choice.label]
      .map((part) => part.replaceAll("/", "-").replace(/\s+/gu, "-"))
      .join("/");
    const match = fuzzyMatch(needle, text);
    // Letters scattered across unrelated words are not a match.
    return match && match.score >= needle.length * 3 ? [{ choice, score: match.score }] : [];
  });
  return ORDER.flatMap((kind) =>
    scored
      .filter((entry) => entry.choice.kind === kind)
      .sort((left, right) => right.score - left.score)
      .slice(0, PER_GROUP)
      .map((entry) => entry.choice),
  );
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n(cut at ${max.toLocaleString("en-US")} characters)` : text;
}

function fenced(body: string, language = ""): string {
  const longest = Math.max(0, ...(body.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${body}\n${fence}`;
}

/**
 * One attached block: a heading the agent can tell apart from what the person typed, then the body, in a
 * marked section the chat shows as a tag named `label`.
 */
export function contextBlock(kind: ContextKind, label: string, heading: string, body: string): string {
  return attachedSection(kind, label, `### Context: ${heading}\n\n${body.trim()}`);
}

/** A quoted message: its words, with what it had attached named instead of repeated. */
function quoted(text: string): string {
  const { body, attachments } = splitAttachedContext(text.trim());
  if (attachments.length === 0) return body;
  const names = `(Attached: ${attachments.map((attachment) => attachment.label || attachment.kind).join(", ")}.)`;
  return body ? `${body}\n${names}` : names;
}

/** Appends the picked "#" blocks after the message, the way skill requests go after it. */
export function withContextBlocks(text: string, blocks: readonly string[]): string {
  const present = blocks.filter((block) => block.trim());
  if (present.length === 0) return text;
  const joined = present.join("\n\n");
  return text ? `${text}\n\n${joined}` : joined;
}

/** The chat's latest few messages, for another chat to read. */
export function recentTranscript(title: string, messages: readonly ThreadMessageProjection[]): string {
  const said = messages.filter(
    (message) => (message.role === "user" || message.role === "assistant") && message.text.trim(),
  );
  const recent = said.slice(-MAX_TRANSCRIPT_MESSAGES);
  let body = recent
    .map((message) => `${message.role === "user" ? "User" : "Agent"}: ${quoted(message.text)}`)
    .join("\n\n");
  if (body.length > MAX_TRANSCRIPT_CHARS) body = `…${body.slice(-MAX_TRANSCRIPT_CHARS)}`;
  const earlier = said.length > recent.length ? `(${said.length - recent.length} earlier messages left out.)\n\n` : "";
  return contextBlock(
    "chat",
    `Chat · ${title}`,
    `the chat "${title}"`,
    body ? `${earlier}${body}` : "Nothing has been said in it yet.",
  );
}

/** The last `lines` lines of a terminal. */
export function terminalTail(text: string, lines = TERMINAL_LINES): string {
  const all = text.replace(/\s+$/u, "").split(/\r?\n/u);
  return all.slice(-lines).join("\n");
}

export function pullRequestBlock(pullRequest: PullRequestInfo): string {
  const state = pullRequest.isDraft ? "draft" : pullRequest.state.toLowerCase();
  const lines = [`${pullRequest.url}`, `State: ${state}`];
  if (pullRequest.headRefName && pullRequest.baseRefName)
    lines.push(`Branch: ${pullRequest.headRefName} into ${pullRequest.baseRefName}`);
  if (pullRequest.changedFiles !== undefined)
    lines.push(
      `Changes: ${pullRequest.changedFiles} files, +${pullRequest.additions ?? 0} -${pullRequest.deletions ?? 0}`,
    );
  const body = pullRequest.body?.trim();
  if (body) lines.push("", clip(body, MAX_BODY_CHARS));
  const name = `#${pullRequest.number}${pullRequest.title ? ` ${pullRequest.title}` : ""}`;
  return contextBlock("pullRequest", `PR ${name}`, `pull request ${name}`, lines.join("\n"));
}

export function branchBlock(name: string, branches: GitBranchesResult): string {
  const upstream = branches.details?.[name]?.upstream;
  const track = upstream
    ? [upstream.ahead > 0 ? `↑${upstream.ahead}` : "", upstream.behind > 0 ? `↓${upstream.behind}` : ""]
        .filter(Boolean)
        .join(" ")
    : "";
  const lines = [
    name === branches.current ? "Checked out in this worktree." : "Not checked out here.",
    upstream ? `Tracks ${upstream.name}${track ? ` (${track})` : ""}.` : "",
    branches.defaultBranch ? `The default branch is ${branches.defaultBranch}.` : "",
  ].filter(Boolean);
  return contextBlock("branch", `Branch ${name}`, `branch ${name}`, lines.join("\n"));
}

/** Uncommitted changes as one diff, cut to a size the agent can read in one go. */
export async function changesBlock(
  files: readonly Pick<FileListEntry, "path" | "status">[],
  readDiff: (path: string) => Promise<{ binary?: boolean | undefined; patch: string }>,
): Promise<string> {
  const changed = files.filter((file) => file.status);
  if (changed.length === 0)
    return contextBlock("diff", "Uncommitted changes", "uncommitted changes", "There are no uncommitted changes.");
  const patches: string[] = [];
  let size = 0;
  let left = 0;
  for (const file of changed.slice(0, MAX_DIFF_FILES)) {
    if (size >= MAX_DIFF_CHARS) {
      left += 1;
      continue;
    }
    const diff = await readDiff(file.path);
    const patch = diff.binary ? `Binary file ${file.path} changed.` : diff.patch.trim();
    if (!patch) continue;
    const room = MAX_DIFF_CHARS - size;
    patches.push(patch.length > room ? `${patch.slice(0, room)}\n(cut)` : patch);
    size += Math.min(patch.length, room);
  }
  left += Math.max(0, changed.length - MAX_DIFF_FILES);
  const note = left > 0 ? `\n\n(${left} more changed files left out.)` : "";
  const count = changed.length === 1 ? "1 file" : `${changed.length} files`;
  return contextBlock(
    "diff",
    `Uncommitted changes · ${count}`,
    `uncommitted changes, ${count}`,
    `${fenced(patches.join("\n"), "diff")}${note}`,
  );
}

/** The end of a terminal's output, as the agent reads it. */
export function terminalBlock(title: string, text: string): string {
  const tail = terminalTail(text);
  return contextBlock(
    "terminal",
    `${title} · last ${TERMINAL_LINES} lines`,
    `terminal "${title}", last ${TERMINAL_LINES} lines`,
    tail ? fenced(tail) : "The terminal has no output yet.",
  );
}

export function issueBlock(issue: { reference: string; title: string; url: string; body: string }): string {
  const body = issue.body.trim() ? clip(issue.body.trim(), MAX_BODY_CHARS) : "The issue has no description.";
  const name = `${issue.reference} ${issue.title}`;
  return contextBlock("issue", `Issue ${name}`, `issue ${name}`, `${issue.url}\n\n${body}`);
}

export function pageBlock(tab: { title: string; url: string }): string {
  const title = tab.title.trim() || tab.url;
  return contextBlock(
    "browser",
    `Page · ${title}`,
    "the page open in ZLI's browser",
    `Title: ${tab.title.trim() || "none"}\nURL: ${tab.url}`,
  );
}
