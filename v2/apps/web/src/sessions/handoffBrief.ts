import {
  type ProjectBranchResult,
  redactSecrets,
  type ThreadActivityProjection,
  type ThreadMessageProjection,
} from "@zli-v2/contracts";

import { isCompactionRequest } from "../chat/compaction.js";
import { checkLine, checkRuns, clipMiddle, latestPlan, typedText } from "./evidence.js";

const REQUEST_CHARS = 2_000;
const DECISION_CHARS = 500;
const DECISIONS = 6;
const LAST_REPLY_CHARS = 1_500;
const PLAN_ITEMS = 20;

// The person's messages that settle something: a choice, a rule, or a correction the next agent must keep.
const DECIDES =
  /\b(?:let'?s (?:go with|use|keep)|go with|we(?:'ll| will) use|decided|instead of|stick with|always|never|don'?t|do not|must|only use|keep using)\b/iu;

/**
 * What the next agent needs to pick the work up, split by how sure ZLI is of it. Git and ZLI's record of tool
 * steps are verified; the person's words are quoted; the earlier agent's plan and last reply are its own claim.
 * Undefined when the conversation has nothing to hand on.
 */
export function handoffBrief(input: {
  messages: readonly ThreadMessageProjection[];
  activities?: readonly ThreadActivityProjection[] | undefined;
  /** What git said about the folder, or undefined when it could not be read. */
  git?: ProjectBranchResult | undefined;
  /** The branch ZLI has on record, for when git could not be read. */
  branch: string;
}): string | undefined {
  const asks = input.messages
    .filter((message) => message.role === "user" && !isCompactionRequest(message))
    .map(typedText)
    .filter(Boolean);
  const activities = input.activities ?? [];
  if (asks.length === 0 && activities.length === 0) return undefined;

  const verified: string[] = [gitLine(input.git, input.branch)];
  const checks = checkRuns(activities);
  verified.push(
    checks.length > 0
      ? `Checks, latest run of each:\n${checks.map(checkLine).join("\n")}`
      : "No test, type-check, lint or build command was recorded in this chat.",
  );

  const person: string[] = [];
  const [original] = asks;
  if (original) person.push(`Original request:\n${quote(clipMiddle(original, REQUEST_CHARS))}`);
  const decisions = asks
    .slice(1)
    .filter((text) => DECIDES.test(text))
    .slice(-DECISIONS)
    .map((text) => quote(clipMiddle(text, DECISION_CHARS)));
  if (decisions.length > 0) person.push(`Decisions and instructions since:\n${decisions.join("\n\n")}`);

  const claimed: string[] = [];
  const plan = latestPlan(activities);
  const done = plan?.filter((item) => item.status === "completed") ?? [];
  const open = plan?.filter((item) => item.status !== "completed") ?? [];
  if (done.length > 0) claimed.push(`Marked done in its plan:\n${list(done.map((item) => item.text))}`);
  const lastReply = input.messages.findLast((message) => message.role === "assistant" && message.text.trim());
  if (lastReply) claimed.push(`Its last reply:\n${quote(clipMiddle(lastReply.text, LAST_REPLY_CHARS))}`);

  const outstanding = [
    ...checks.filter((run) => !run.passed).map((run) => `\`${run.command}\` failed on its latest run`),
    ...open.map((item) => `${item.text} (open in the earlier agent's plan)`),
  ];

  const brief = [
    "## Handoff brief",
    `### Verified by ZLI\n\nFrom git and ZLI's record of the tool steps that ran.\n\n${verified.join("\n\n")}`,
    ...(person.length > 0 ? [`### In the person's words\n\n${person.join("\n\n")}`] : []),
    ...(claimed.length > 0
      ? [
          `### Claimed by the earlier agent\n\nNot checked by ZLI. Confirm before relying on it.\n\n${claimed.join("\n\n")}`,
        ]
      : []),
    `### Outstanding\n\n${outstanding.length > 0 ? list(outstanding) : "Nothing recorded as failing or open. Check the person's latest request for what is left."}`,
  ].join("\n\n");
  // Quoted to another agent, so anything that looks like a credential stays out.
  return redactSecrets(brief).text;
}

function gitLine(git: ProjectBranchResult | undefined, branch: string): string {
  if (!git) return `Branch: ${branch}, as ZLI has it on record. Git could not be read, so the commit is unknown.`;
  if (!git.git) return "This folder is not a Git repository, so there is no branch or commit.";
  const commit = git.commit ? `, commit ${git.commit}` : ", no commits yet";
  if (git.branch) return `Branch: ${git.branch}${commit}.`;
  return git.detachedAt ? `Detached HEAD at ${git.detachedAt}.` : `Branch: ${branch}${commit}.`;
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function list(items: readonly string[]): string {
  const shown = items.slice(0, PLAN_ITEMS).map((item) => `- ${item.replace(/\s+/gu, " ").trim()}`);
  const more = items.length - shown.length;
  return [...shown, ...(more > 0 ? [`- and ${more} more`] : [])].join("\n");
}
