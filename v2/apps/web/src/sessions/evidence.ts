import {
  type CheckRun,
  checkRuns,
  isCheckCommand,
  lastLine,
  oneLine,
  type ThreadActivityProjection,
  type ThreadActivityTodo,
  type ThreadMessageProjection,
} from "@zli-v2/contracts";

import { splitAttachedContext } from "../chat/attachedContext.js";
import { splitAttachedFiles } from "../chat/attachedFiles.js";

/**
 * What ZLI itself recorded about earlier work: the tool steps it saw run and how they ended. An agent's
 * reply can say anything; these are what happened. The agent's own plan is kept apart, as its claim.
 * Check runs are read the same way for handoffs, Best of N, and team tasks, so they live in the contracts.
 */
export { type CheckRun, checkRuns, isCheckCommand, lastLine, oneLine };

/** One check as a Markdown list item. */
export function checkLine(run: CheckRun): string {
  return run.passed
    ? `- \`${run.command}\` passed`
    : `- \`${run.command}\` failed${run.detail ? `: ${run.detail}` : ""}`;
}

/** Files changed by recorded edits that finished, newest first. */
export function recordedFiles(activities: readonly ThreadActivityProjection[]): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const step = activities[index];
    if (step?.kind !== "file-edit" || step.status !== "completed") continue;
    for (const file of step.files ?? []) {
      if (seen.has(file)) continue;
      seen.add(file);
      files.push(file);
    }
  }
  return files;
}

/** The agent's plan as it last wrote it. It is the agent's own account of what is done. */
export function latestPlan(activities: readonly ThreadActivityProjection[]): readonly ThreadActivityTodo[] | undefined {
  return activities.findLast((step) => step.todos && step.todos.length > 0)?.todos;
}

/** What the person typed in a message, without the sections the message box added after it. */
export function typedText(message: ThreadMessageProjection): string {
  return splitAttachedContext(splitAttachedFiles(message.text).text).body.trim();
}

const URL_TOKEN = /\bhttps?:\/\/[^\s<>()`"']+/gu;
const FILE_MENTION = /@"([^"\n]+)"|@([\w./\\-]+\.[\w]+)/gu;
const CODE_PATH = /`([\w@.-]+(?:[/\\][\w@.-]+)+(?::\d+)?)`/gu;

/** Files and links the person pointed at, from their messages and what they attached. */
export function referencesIn(messages: readonly ThreadMessageProjection[], limit = 30): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | undefined) => {
    const ref = value?.trim().replace(/[.,;:]+$/u, "");
    if (!ref || seen.has(ref) || found.length >= limit) return;
    seen.add(ref);
    found.push(ref);
  };
  for (let index = messages.length - 1; index >= 0 && found.length < limit; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    for (const file of message.attachments ?? []) add(file.path ?? file.name);
    const split = splitAttachedContext(splitAttachedFiles(message.text).text);
    for (const path of splitAttachedFiles(message.text).paths) add(path);
    for (const path of split.files) add(path);
    for (const match of split.body.matchAll(URL_TOKEN)) add(match[0]);
    for (const match of split.body.matchAll(FILE_MENTION)) add(match[1] ?? match[2]);
    for (const match of split.body.matchAll(CODE_PATH)) add(match[1]);
  }
  return found;
}

/** A long text cut to its start and end, saying how much was cut. */
export function clipMiddle(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  const half = Math.floor(limit / 2);
  const cut = trimmed.length - half * 2;
  return `${trimmed.slice(0, half)}\n\n[${cut.toLocaleString("en-US")} characters left out]\n\n${trimmed.slice(-half)}`;
}
