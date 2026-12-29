export {
  type ComposerCommand,
  type ComposerTrigger,
  detectTrigger,
  fileMention,
  type MessageChip,
  matchCommands,
  matchFiles,
  matchSkills,
  mentionedSkills,
  replaceTrigger,
  type SkillChoice,
  skillChoices,
  withChips,
  withSkillRequests,
} from "@zli-v2/client-runtime";

import { agentNameKey } from "@zli-v2/contracts";

import type { Buddy } from "../teammates/buddies.js";
import { type ChatQuote, quoteKey, quoteLabel } from "./citations.js";
import type { ContextChoice } from "./contextSources.js";

/**
 * Someone the person can call with @Name: a member of the chat, an agent in another chat of the project, or a
 * buddy who gets the message as a job. The "@" list in the message box (ComposerMenu) shows them above the
 * worktree's files.
 */
export type MentionOption = {
  name: string;
  buddy: Buddy;
  provider: string;
  /** Says who it is and whether it is in the chat yet, such as "Codex · in this chat". */
  detail: string;
  /** A member of the chat, an agent in another chat, or a buddy who gets the message as a job. Members when left out. */
  kind?: "member" | "peer" | "buddy";
};

/** Something picked from the menu or cited from a message, shown as a chip above the text until sent. */
export type ComposerChip =
  | { kind: "person"; key: string; label: string; option: MentionOption }
  | { kind: "file"; key: string; label: string; path: string }
  | { kind: "skill"; key: string; label: string; name: string }
  | { kind: "context"; key: string; label: string; choice: ContextChoice }
  | { kind: "quote"; key: string; label: string; quote: ChatQuote };

/** The chip for someone called with @Name. */
export function personChip(option: MentionOption): ComposerChip {
  return { kind: "person", key: `person:${agentNameKey(option.name)}`, label: option.name, option };
}

/** The chip for text cited from a message. */
export function quoteChip(quote: ChatQuote): ComposerChip {
  const key = quote.id || quoteKey(quote.messageId, quote.text);
  return { kind: "quote", key, label: quoteLabel(quote.text), quote: { ...quote, id: key } };
}

/** Adds a chip unless the same one is already there. */
export function addChip(chips: readonly ComposerChip[], chip: ComposerChip): ComposerChip[] {
  return chips.some((existing) => existing.key === chip.key) ? [...chips] : [...chips, chip];
}

/**
 * `@Name` for each person chip, at the very start, where the chat looks for who a message is for: a member
 * of the chat, or a buddy who gets it as a job.
 */
export function withPersonChips(chips: readonly ComposerChip[], message: string): string {
  const names = chips.flatMap((chip) => (chip.kind === "person" ? [`@${chip.option.name}`] : []));
  if (names.length === 0) return message;
  return message ? `${names.join(" ")} ${message}` : names.join(" ");
}
