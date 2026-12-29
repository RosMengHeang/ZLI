import { conversationThreads, type MessageMatch, newestMatches } from "@zli-v2/client-runtime";
import type { PhoneRunGroup, RuntimeProjection, ThreadProjection } from "@zli-v2/contracts";
import type { PhoneMachine } from "@zli-v2/remote-protocol";

import { chatName } from "./chatName.js";
import { wasTakenOver } from "./listIndex.js";
import { activityGroups, type ChatLine, chatLine, lastMessageAt } from "./views.js";

export type ChatHit = {
  thread: ThreadProjection;
  name: string;
  branch: string | undefined;
  project: string | undefined;
  at: string | undefined;
  /** What the chat is doing or said last, for one found by its name or place. */
  line: ChatLine;
  /** The newest message with the words in it, for one found by what was said. */
  match?: MessageMatch | undefined;
};

export type SearchResults = {
  /** Chats whose name, branch or project has the words. */
  chats: ChatHit[];
  /** Chats where only a message has them. */
  messages: ChatHit[];
};

/** The shortest search that looks through messages. */
export const MIN_SEARCH = 2;
const MAX_HITS = 60;
const RECENT_SHOWN = 8;

const time = ({ at }: { at?: string | undefined }) => (at ? Date.parse(at) : 0);
const newestFirst = (left: { at?: string | undefined }, right: { at?: string | undefined }) => time(right) - time(left);

/** Best-of runs are compared under the chat they came from, so they are not found as chats of their own. */
const runThreads = (runs: readonly PhoneRunGroup[]): ReadonlySet<string | undefined> =>
  new Set(runs.flatMap((group) => group.runs.map((run) => run.threadId)));

export function searchChats(
  projection: RuntimeProjection,
  query: string,
  runs: readonly PhoneRunGroup[] = [],
): SearchResults {
  const needle = query.trim().toLowerCase();
  if (needle.length < MIN_SEARCH) return { chats: [], messages: [] };
  const isRun = runThreads(runs);
  const matches = newestMatches(projection.messages, needle);
  const worktrees = new Map(projection.worktrees.map((worktree) => [worktree.worktreeId as string, worktree]));
  const projects = new Map(projection.projects.map((project) => [project.projectId as string, project.name]));
  const chats: ChatHit[] = [];
  const messages: ChatHit[] = [];
  for (const thread of projection.threads) {
    if (thread.forkOf || isRun.has(thread.threadId) || wasTakenOver(projection.threads, thread.threadId)) continue;
    const name = chatName(projection, thread);
    const worktree = worktrees.get(thread.worktreeId);
    const project = worktree && projects.get(worktree.projectId);
    const listed = [name, worktree?.branch, project].some((text) => text?.toLowerCase().includes(needle));
    const match = listed
      ? undefined
      : conversationThreads(thread, projection.threads)
          .map((entry) => matches.get(entry.threadId))
          .findLast((entry) => entry !== undefined);
    if (!listed && !match) continue;
    (listed ? chats : messages).push({
      thread,
      name,
      branch: worktree?.branch,
      project,
      at: lastMessageAt(projection, thread),
      line: chatLine(projection, thread),
      ...(match ? { match: withoutMarks(match) } : {}),
    });
  }
  const named = (hit: ChatHit) => Number(hit.name.toLowerCase().includes(needle));
  return {
    chats: chats.sort((left, right) => named(right) - named(left) || newestFirst(left, right)).slice(0, MAX_HITS),
    messages: messages.sort(newestFirst).slice(0, MAX_HITS),
  };
}

/** The chats to offer before anything is typed. */
export function recentChats(projection: RuntimeProjection, runs: readonly PhoneRunGroup[] = []): ChatHit[] {
  const isRun = runThreads(runs);
  return activityGroups(projection)
    .flatMap((group) => group.items)
    .filter(({ agent }) => !isRun.has(agent.thread.threadId))
    .map(({ agent, worktree, project, line, lastAt }) => ({
      thread: agent.thread,
      name: agent.name,
      branch: worktree.branch,
      project: project.name,
      at: lastAt,
      line,
    }))
    .sort(newestFirst)
    .slice(0, RECENT_SHOWN);
}

/** The other machines with only the chats that have the words. The phone holds just what their rows show. */
export function searchMachines(machines: readonly PhoneMachine[] | undefined, query: string): PhoneMachine[] {
  const needle = query.trim().toLowerCase();
  if (needle.length < MIN_SEARCH) return [];
  return (machines ?? []).flatMap((machine) => {
    const chats = machine.chats.filter((chat) =>
      [chat.title, chat.branch, chat.project, chat.text].some((text) => text?.toLowerCase().includes(needle)),
    );
    return chats.length > 0 ? [{ ...machine, chats }] : [];
  });
}

/** A tag left open at the end of some text, which may itself start partway through the tag. */
const TAG_START = /<[a-z][^>]*$|[a-z-]+="[^">]*$/iu;

/** Replies are Markdown, and its marks, link addresses and tags only get in the way of a line of text. */
function withoutMarks({ messageId, snippet, start, length }: MessageMatch): MessageMatch {
  const plain = (text: string) =>
    text
      .replace(/!?\[([^\]]*)\]\([^)]*\)?/gu, "$1")
      .replace(/<\/?[a-z][^>]*>?/giu, "")
      .replace(/`+|\*\*/gu, "");
  // Words found inside a link or a tag leave half of it on each side.
  let lead = snippet.slice(0, start);
  let rest = snippet.slice(start + length);
  if (/\]\([^)]*$/u.test(lead)) {
    lead = lead.replace(/(?:!?\[)?([^[\]]*)\]\(([^)]*)$/u, "$1 $2");
    rest = rest.replace(/^([^)]*)\)/u, "$1");
  } else if (TAG_START.test(lead)) {
    lead = lead.replace(TAG_START, "");
    rest = rest.replace(/^([^\s">]*)[^>]*>?/u, "$1");
  } else if (/^[^[\]]*\]\(/u.test(rest)) {
    lead = lead.replace(/!?\[([^[\]]*)$/u, "$1");
    rest = rest.replace(/\]\([^)]*\)?/u, "");
  }
  const before = plain(lead);
  const found = plain(snippet.slice(start, start + length));
  return {
    messageId,
    snippet: `${before}${found}${plain(rest)}`,
    start: before.length,
    length: found.length,
  };
}
