import type { InputHTMLAttributes } from "react";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "role">;

/** Keep captions outside native labels so only the switch itself toggles.
 * Name it via aria-label or aria-labelledby, preserving keyboard activation. */
export function ToggleSwitch({ className, ...props }: Props) {
  return (
    <input
      {...props}
      type="checkbox"
      role="switch"
      className={["ui-switch", className].filter(Boolean).join(" ")}
    />
  );
}
