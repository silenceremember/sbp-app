import type { MouseEvent } from "react";

// Keep the input focused when pressing the leading icon or the field's padding.
export function focusSearchField(event: MouseEvent<HTMLDivElement>) {
  if (event.button !== 0 || (event.target as Element).closest("input, button")) return;
  event.preventDefault();
  event.currentTarget.querySelector("input")?.focus();
}
