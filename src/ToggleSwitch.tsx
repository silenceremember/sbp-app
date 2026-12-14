import type { InputHTMLAttributes } from "react";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "role">;

/** A native checkbox keeps labels and keyboard behavior while presenting on/off. */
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
