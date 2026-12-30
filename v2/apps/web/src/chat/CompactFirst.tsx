import { Icon } from "../ui/Icon.js";
import { formatTokens } from "../usage/usage.js";

/**
 * Sits beside Send when the next message compacts the chat first, because its prompt cache has expired. Pressing
 * it keeps the full history for this message instead.
 */
export function CompactFirst({ tokens, keep, onToggle }: { tokens: number; keep: boolean; onToggle(): void }) {
  const size = formatTokens(tokens);
  return (
    <button
      type="button"
      className="composer-compact"
      aria-pressed={!keep}
      aria-label={`Compact ${size} tokens before sending`}
      data-tooltip={
        keep
          ? `Sending rereads all ${size} tokens. Click to compact them first.`
          : `Sending compacts ${size} tokens first. Click to keep the full history.`
      }
      onClick={onToggle}
    >
      <Icon name="shrink" size={12} aria-hidden="true" />
      <span className="composer-compact-word">{keep ? "Keep" : "Compact"}</span>
      <span>{size}</span>
    </button>
  );
}
