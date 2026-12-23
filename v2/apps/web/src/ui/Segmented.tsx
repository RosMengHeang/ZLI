import { Icon, type IconName } from "./Icon.js";

export type SegmentedOption<T extends string> = {
  value: T;
  label: string;
  icon?: IconName;
  /** Accessible name when the visible label can be hidden at narrow widths. */
  ariaLabel?: string;
  tooltip?: string;
  /** Shown so the person sees it exists, but cannot be picked. The tooltip says why. */
  disabled?: boolean;
};

/** A small set of mutually exclusive choices, shown as a group of pressed buttons. */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  className,
}: {
  label: string;
  /** Undefined leaves every option unpressed, for a setting whose current value is not known. */
  value: T | undefined;
  options: readonly SegmentedOption<T>[];
  onChange(value: T): void;
  className?: string;
}) {
  return (
    <fieldset className={`segmented${className ? ` ${className}` : ""}`} aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          className="segmented-item"
          type="button"
          aria-pressed={option.value === value}
          aria-label={option.ariaLabel}
          aria-disabled={option.disabled || undefined}
          data-tooltip={option.tooltip}
          onClick={() => {
            if (!option.disabled) onChange(option.value);
          }}
        >
          {option.icon ? <Icon name={option.icon} size={12} /> : null}
          <span className="segmented-label">{option.label}</span>
        </button>
      ))}
    </fieldset>
  );
}
