import { Icon } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import type { SwitchSide, SwitchSides } from "./switchNotice.js";

/** The rule across the log where a chat moved on: the two agents as marks with their models, or plain text. */
export function SwitchDivider({ text, sides }: { text: string; sides: SwitchSides | undefined }) {
  return (
    <div className="chat-switch" role="note">
      <span className="chat-switch-line" aria-hidden="true" />
      {sides ? (
        <>
          <span className="sr-only">{text}</span>
          <span className="chat-switch-text chat-switch-pair" aria-hidden="true">
            <End side={sides.from} />
            <Icon name="arrowRight" size={12} className="chat-switch-arrow" />
            <End side={sides.to} />
          </span>
        </>
      ) : (
        <span className="chat-switch-text">{text}</span>
      )}
      <span className="chat-switch-line" aria-hidden="true" />
    </div>
  );
}

function End({ side }: { side: SwitchSide }) {
  return (
    <span className="chat-switch-end" data-provider={side.provider}>
      <ProviderMark provider={side.provider} size={13} />
      <span className="chat-switch-label">{side.account ? `${side.label} · ${side.account}` : side.label}</span>
    </span>
  );
}
