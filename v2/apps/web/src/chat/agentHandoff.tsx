import type { RuntimeProjection, ThreadMessageProjection } from "@zli-v2/contracts";
import { type ComponentProps, useState } from "react";

import { providerDisplayName } from "../agent/providers.js";
import { Button } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { Markdown } from "./Markdown.js";

export type AgentHandoffRelation = "sub-agent" | "parent" | "peer" | "cross-project";

export type AgentHandoff = {
  senderName: string;
  senderId?: string | undefined;
  provider?: string | undefined;
  relation: AgentHandoffRelation;
  branch?: string | undefined;
  body: string;
  preview: string;
};

/**
 * Matches the heading `AgentControlActions.messageHeading` prepends when an agent calls
 * `message_agent`. Checking the first line lets us render both live and previously-saved
 * agent-to-agent messages as compact handoff rows instead of user chat bubbles.
 */
const HANDOFF_HEADING =
  /^Message (?:to .+? )?from (.+?), (working (?:on branch|in) .+?)(?: \((?:reply to (.+?)|agent id ([^)]+))\))?:$/u;

const ROLE_SUFFIXES: readonly { suffix: string; relation: AgentHandoffRelation }[] = [
  { suffix: "your sub-agent", relation: "sub-agent" },
  { suffix: "the agent that started you", relation: "parent" },
  { suffix: "another agent in ZLI", relation: "peer" },
];

function parseWho(raw: string): { name?: string | undefined; relation: AgentHandoffRelation } | undefined {
  for (const { suffix, relation } of ROLE_SUFFIXES) {
    if (raw === suffix) return { relation };
    if (raw.endsWith(`, ${suffix}`)) {
      return { name: raw.slice(0, raw.length - suffix.length - 2).trim(), relation };
    }
  }
  const cross = /^(?:(.+?), )?an agent in the ZLI project .+$/u.exec(raw);
  if (cross) return { name: cross[1]?.trim() || undefined, relation: "cross-project" };
  return undefined;
}

function parseBranch(where: string): string | undefined {
  return where.startsWith("working on branch ")
    ? where.slice("working on branch ".length).trim() || undefined
    : undefined;
}

function firstPreviewLine(body: string): string {
  const line = body
    .split(/\r?\n/u)
    .map((part) => part.trim())
    .find(Boolean);
  if (!line) return "";
  return line.replace(/^#{1,6}\s+/u, "").replace(/^[-*]\s+/u, "");
}

function findSender(
  projection: RuntimeProjection | undefined,
  options: { id?: string | undefined; name?: string | undefined; branch?: string | undefined },
): { id: string; name?: string | undefined; provider?: string | undefined; branch?: string | undefined } | undefined {
  if (!projection) return undefined;
  const branchOf = (worktreeId: string) =>
    projection.worktrees.find((worktree) => worktree.worktreeId === worktreeId)?.branch;

  if (options.id) {
    const thread = projection.threads.find((candidate) => candidate.threadId === options.id);
    if (thread) {
      return {
        id: thread.threadId,
        name: thread.name,
        provider: thread.provider,
        branch: branchOf(thread.worktreeId),
      };
    }
    const terminal = projection.terminals.find((candidate) => candidate.terminalId === options.id);
    if (terminal) {
      return {
        id: terminal.terminalId,
        name: terminal.name,
        provider: terminal.agent?.provider,
        branch: branchOf(terminal.worktreeId),
      };
    }
  }

  if (options.name) {
    const key = options.name.toLowerCase();
    const thread = projection.threads.find((candidate) => candidate.name?.toLowerCase() === key);
    if (thread) {
      return {
        id: thread.threadId,
        name: thread.name,
        provider: thread.provider,
        branch: branchOf(thread.worktreeId),
      };
    }
    const terminal = projection.terminals.find((candidate) => candidate.name?.toLowerCase() === key);
    if (terminal) {
      return {
        id: terminal.terminalId,
        name: terminal.name,
        provider: terminal.agent?.provider,
        branch: branchOf(terminal.worktreeId),
      };
    }
  }

  if (options.branch) {
    const worktreeIds = new Set(
      projection.worktrees
        .filter((worktree) => worktree.branch === options.branch)
        .map((worktree) => worktree.worktreeId),
    );
    const thread = projection.threads.find((candidate) => worktreeIds.has(candidate.worktreeId));
    if (thread) {
      return {
        id: thread.threadId,
        name: thread.name,
        provider: thread.provider,
        branch: options.branch,
      };
    }
  }

  return undefined;
}

/** True when a message came from another agent (including queued `message_agent` deliveries). */
export function isAgentHandoffMessage(message: ThreadMessageProjection): boolean {
  if (message.role === "agent") return true;
  if (message.role !== "user") return false;
  const newline = message.text.indexOf("\n");
  const firstLine = (newline === -1 ? message.text : message.text.slice(0, newline)).trim();
  const match = HANDOFF_HEADING.exec(firstLine);
  if (!match?.[1]) return false;
  return parseWho(match[1]) !== undefined;
}

/** Parses an agent-to-agent message into structured metadata for compact handoff rendering. */
export function parseAgentHandoff(
  message: ThreadMessageProjection,
  projection?: RuntimeProjection,
): AgentHandoff | undefined {
  if (message.role === "agent") {
    const newline = message.text.indexOf("\n");
    const firstLine = (newline === -1 ? message.text : message.text.slice(0, newline)).trim();
    const headingMatch = HANDOFF_HEADING.exec(firstLine);
    const parsedWho = headingMatch?.[1] ? parseWho(headingMatch[1]) : undefined;
    const parsedBranch = headingMatch?.[2] ? parseBranch(headingMatch[2]) : undefined;
    const sender = findSender(projection, {
      id: message.sourceThreadId ?? headingMatch?.[4]?.trim(),
      name: parsedWho?.name,
      branch: parsedBranch,
    });
    const senderName =
      parsedWho?.name ??
      sender?.name ??
      (sender?.provider ? providerDisplayName(sender.provider, projection?.providers) : undefined) ??
      "Agent";
    const taskPrefix = /^Task from .*:\r?\n\r?\n/u.exec(message.text);
    const body = parsedWho
      ? (newline === -1 ? "" : message.text.slice(newline + 1)).trim()
      : taskPrefix
        ? message.text.slice(taskPrefix[0].length).trim()
        : message.text.trim();
    return {
      senderName,
      senderId: sender?.id ?? message.sourceThreadId,
      provider: sender?.provider,
      relation: parsedWho?.relation ?? (taskPrefix ? "parent" : "peer"),
      branch: parsedBranch ?? sender?.branch,
      body,
      preview: firstPreviewLine(body),
    };
  }

  if (message.role !== "user") return undefined;
  const newline = message.text.indexOf("\n");
  const firstLine = (newline === -1 ? message.text : message.text.slice(0, newline)).trim();
  const match = HANDOFF_HEADING.exec(firstLine);
  if (!match?.[1] || !match[2]) return undefined;
  const who = parseWho(match[1]);
  if (!who) return undefined;

  const branch = parseBranch(match[2]);
  const agentId = match[4]?.trim();
  const sender = findSender(projection, { id: agentId, name: who.name, branch });
  const fallbackName =
    who.relation === "sub-agent" ? "Sub-agent" : who.relation === "parent" ? "Parent agent" : "Agent";
  const senderName =
    who.name ??
    sender?.name ??
    (sender?.provider ? providerDisplayName(sender.provider, projection?.providers) : undefined) ??
    fallbackName;
  const body = (newline === -1 ? "" : message.text.slice(newline + 1)).trim();

  return {
    senderName,
    senderId: sender?.id ?? agentId,
    provider: sender?.provider,
    relation: who.relation,
    branch: branch ?? sender?.branch,
    body,
    preview: firstPreviewLine(body),
  };
}

const RELATION_LABEL: Record<AgentHandoffRelation, string> = {
  "sub-agent": "Sub-agent",
  parent: "Parent",
  peer: "Agent",
  "cross-project": "Other project",
};

/**
 * Compact, collapsible, left-aligned handoff row for messages sent by sub-agents or other agents.
 * Never renders as a right-aligned user bubble and never uses buddy avatars.
 */
export function AgentHandoffRow({
  handoff,
  links,
  onOpen,
}: {
  handoff: AgentHandoff;
  links?: ComponentProps<typeof Markdown>["links"];
  onOpen?: ((id: string) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const roleLabel = RELATION_LABEL[handoff.relation];
  const showRole = handoff.senderName.toLowerCase() !== roleLabel.toLowerCase();

  return (
    <article className={`agent-handoff${open ? " is-open" : ""}`} data-trust="untrusted">
      <div className="agent-handoff-head">
        <button
          type="button"
          className="agent-handoff-toggle"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          {handoff.provider ? (
            <ProviderMark provider={handoff.provider} size={13} className="agent-handoff-logo" />
          ) : (
            <Icon name="message" size={12} className="agent-handoff-icon" />
          )}
          <span className="agent-handoff-sender">{handoff.senderName}</span>
          {showRole ? <span className="agent-handoff-role">{roleLabel}</span> : null}
          {handoff.branch ? <code className="agent-handoff-branch">{handoff.branch}</code> : null}
          {!open && handoff.preview ? <span className="agent-handoff-preview">{handoff.preview}</span> : null}
          <span className="agent-handoff-spacer" />
          <Icon name="chevronDown" size={12} className="agent-handoff-chevron" />
        </button>
        {onOpen && handoff.senderId ? (
          <Button
            variant="ghost"
            size="xs"
            className="agent-handoff-open"
            onClick={() => {
              if (handoff.senderId) onOpen(handoff.senderId);
            }}
          >
            Open
          </Button>
        ) : null}
      </div>
      {open && handoff.body ? (
        <div className="agent-handoff-body">
          <Markdown text={handoff.body} links={links} />
        </div>
      ) : null}
    </article>
  );
}
