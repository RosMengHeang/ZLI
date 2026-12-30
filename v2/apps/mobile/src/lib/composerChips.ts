import {
  type ChatQuote,
  type ContextChoice,
  fileName,
  type MessageChip,
  quoteBlock,
  quoteKey,
  quoteLabel,
  withAttachedFiles,
  withChips,
} from "@zli-v2/client-runtime";

import type { PhotoDraft } from "./attachments.js";

/** Someone other than the chat's own agent who gets the message. */
export type Recipient =
  | { kind: "peer"; threadId: string; name: string; detail: string; provider: string }
  | { kind: "buddy"; buddyId: string; name: string; detail: string };

/** Something picked from the "@", "#" or "$" list, or a quote, waiting with the unsent words. */
export type DraftChip =
  | { kind: "file"; path: string }
  | { kind: "skill"; name: string }
  | { kind: "context"; choice: ContextChoice }
  | { kind: "quote"; quote: ChatQuote }
  | { kind: "person"; to: Recipient };

export function chipKey(chip: DraftChip): string {
  switch (chip.kind) {
    case "file":
      return `file:${chip.path}`;
    case "skill":
      return `skill:${chip.name}`;
    case "context":
      return `context:${chip.choice.key}`;
    case "quote":
      return quoteKey(chip.quote.messageId, chip.quote.text);
    case "person":
      return chip.to.kind === "peer" ? `peer:${chip.to.threadId}` : `buddy:${chip.to.buddyId}`;
  }
}

export function chipLabel(chip: DraftChip): string {
  switch (chip.kind) {
    case "file":
      return fileName(chip.path);
    case "skill":
      return `$${chip.name}`;
    case "context":
      return chip.choice.label;
    case "quote":
      return quoteLabel(chip.quote.text);
    case "person":
      return `@${chip.to.name}`;
  }
}

export function addChip(chips: readonly DraftChip[], chip: DraftChip): DraftChip[] {
  const key = chipKey(chip);
  return [...chips.filter((entry) => chipKey(entry) !== key), chip];
}

export const PHOTOS_ONLY = "Look at these photos.";
export const FILES_ONLY = "Look at these files.";

/** What the person typed, or what a message with nothing but photos or files says. */
export function saidText(draft: string, photos: readonly PhotoDraft[]): string {
  const typed = draft.trim();
  if (typed || photos.length === 0) return typed;
  return photos.every((photo) => photo.path) ? FILES_ONLY : PHOTOS_ONLY;
}

/** Whether there is anything to send. */
export function hasMessage(draft: string, photos: readonly PhotoDraft[], chips: readonly DraftChip[]): boolean {
  return draft.trim().length > 0 || photos.length > 0 || chips.some((chip) => chip.kind !== "person");
}

/**
 * The message as it goes out: the words, then what the chips stand for, then the paths of the documents. What a "#"
 * chip attaches is read now, so it is as it is at this moment. One that cannot be read fails with its name.
 */
export async function composeMessage(input: {
  text: string;
  chips: readonly DraftChip[];
  photos: readonly PhotoDraft[];
  provider: string | undefined;
  knownSkills: ReadonlySet<string>;
}): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const { text, chips, photos, provider, knownSkills } = input;
  try {
    const blocks = await Promise.all(
      chips.flatMap((chip): Promise<string>[] => {
        if (chip.kind === "quote") return [Promise.resolve(quoteBlock(chip.quote))];
        if (chip.kind !== "context") return [];
        return [
          chip.choice.load().catch((cause: unknown) => {
            const reason = cause instanceof Error && cause.message ? ` ${cause.message}` : "";
            throw new Error(`${chip.choice.label} could not be read.${reason}`);
          }),
        ];
      }),
    );
    const message = withChips(text, chips.map(messageChip), { knownSkills, provider, blocks });
    const paths = photos.flatMap((photo) => (photo.path ? [photo.path] : []));
    return { ok: true, text: withAttachedFiles(paths, message) };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : "What you attached could not be read." };
  }
}

function messageChip(chip: DraftChip): MessageChip {
  if (chip.kind === "file" || chip.kind === "skill") return chip;
  return { kind: chip.kind };
}
