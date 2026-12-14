import type { ReactNode } from "react";
import { disclosureArrow } from "./vendor/sbp/components.js";

// Trusted markup from the shared SBP component, not user-supplied HTML.
const markup = { __html: disclosureArrow() };
export function ServerChevron({ open = true }: { open?: boolean }) {
  return (
    <span
      className={`server-chevron${open ? " open" : ""}`}
      aria-hidden="true"
      dangerouslySetInnerHTML={markup}
    />
  );
}

export function ServerDisclosure({ children }: { children: ReactNode }) {
  return (
    <summary className="server-disclosure">
      <ServerChevron open={false} />
      <span>{children}</span>
    </summary>
  );
}
