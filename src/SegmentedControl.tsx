import { useId, type CSSProperties } from "react";

type Option = { value: string; label: string; description?: string };

/** Native radios keep arrow-key navigation and a single value for the group. */
export function SegmentedControl({
  label,
  value,
  options,
  onChange,
  disabled = false,
  className = "",
}: {
  label: string;
  value: string;
  options: readonly Option[];
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const name = useId();
  const selectedIndex = options.findIndex(option => option.value === value);
  return (
    <div
      className={`ui-segmented ${className}`}
      role="radiogroup"
      aria-label={label}
      aria-orientation="vertical"
      aria-disabled={disabled || undefined}
      style={{ "--segment-index": Math.max(0, selectedIndex) } as CSSProperties}
    >
      <span
        className="ui-segmented-indicator"
        aria-hidden="true"
        style={{ opacity: selectedIndex >= 0 ? 1 : 0 }}
      />
      {options.map(option => (
        <label key={option.value} className="ui-segmented-option">
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            disabled={disabled}
            aria-description={option.description}
            onChange={event => {
              if (event.target.checked && option.value !== value) onChange(option.value);
            }}
          />
          <span>{option.label}</span>
        </label>
      ))}
    </div>
  );
}
