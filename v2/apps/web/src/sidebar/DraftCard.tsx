import { useDraftText } from "../chat/drafts.js";
import { MenuButton } from "../ui/Menu.js";

/** The draft's first line, spaces folded, so a pasted block still reads as one line. */
export function draftPreview(text: string): string {
  return (
    text
      .split("\n")
      .find((line) => line.trim())
      ?.trim()
      .replace(/\s+/g, " ") ?? ""
  );
}

/**
 * A new chat that was never sent but holds typed text. It is listed so switching away does not lose it: a click
 * opens the chat with the text still in its message box.
 */
export function DraftCard({
  draftKey,
  agent,
  place,
  active,
  onOpen,
  onDiscard,
}: {
  draftKey: string;
  /** The agent the chat will start, as the person reads it. */
  agent: string;
  /** Where it will run, when the list mixes projects. */
  place?: string | undefined;
  active: boolean;
  onOpen(): void;
  onDiscard(): void;
}) {
  const preview = draftPreview(useDraftText(draftKey));
  if (!preview) return null;
  return (
    <li className="session-entry draft-entry">
      <button
        type="button"
        className={`session-row draft-card${active ? " is-active" : ""}`}
        aria-label={`Unsent draft to ${agent}${place ? ` in ${place}` : ""}: ${preview}`}
        aria-current={active ? "true" : undefined}
        title={preview}
        onClick={onOpen}
      >
        <span className="draft-card-copy">
          <span className="draft-card-line">
            <span className="draft-card-label">Draft</span>
            <span className="draft-card-meta">{place ? `${agent} · ${place}` : agent}</span>
          </span>
          <span className="draft-card-text">{preview}</span>
        </span>
      </button>
      <span className="row-more">
        <MenuButton
          label="Draft actions"
          tooltip="More"
          size="xs"
          items={() => [{ label: "Discard draft", icon: "trash", tone: "danger", run: onDiscard }]}
        />
      </span>
    </li>
  );
}
