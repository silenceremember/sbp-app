import { useLayoutEffect, useRef } from "react";

let lastTrigger: HTMLElement | null = null;
const rememberTrigger = (event: Event) => {
  if (event.target instanceof HTMLElement)
    lastTrigger = event.target.closest<HTMLElement>(
      "button,summary,input,textarea,[tabindex]",
    );
};
document.addEventListener("pointerdown", rememberTrigger, true);
document.addEventListener("keydown", rememberTrigger, true);
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    document.removeEventListener("pointerdown", rememberTrigger, true);
    document.removeEventListener("keydown", rememberTrigger, true);
  });

/** Keyboard focus belongs to the topmost dialog, including its select popovers. */
export function useDialogFocus(open: boolean, close: () => void) {
  const ref = useRef<HTMLElement>(null);
  const onClose = useRef(close);
  const wasOpen = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  if (open && !wasOpen.current)
    opener.current =
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
        ? document.activeElement
        : lastTrigger;
  wasOpen.current = open;
  onClose.current = close;
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    const previous = opener.current;
    const fallback = previous?.closest("details")?.querySelector("summary");
    const visible = (el: HTMLElement) =>
      el.checkVisibility({ checkVisibilityCSS: true }) &&
      !!el.getClientRects().length &&
      getComputedStyle(el).visibility !== "hidden" &&
      !el.matches(":disabled");
    const controls = () =>
      Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button,input,textarea,select,summary,a[href],[tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.tabIndex >= 0 && visible(el));
    dialog.tabIndex = -1;
    const frame = requestAnimationFrame(() => {
      if (!dialog.contains(document.activeElement))
        (
          dialog.querySelector<HTMLElement>("[autofocus]") ||
          controls().find((el) =>
            el.matches('input:not([type="checkbox"],[type="radio"]),textarea'),
          ) ||
          controls()[0] ||
          dialog
        ).focus({ preventScroll: true });
    });
    const key = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        [...document.querySelectorAll('.modal[role="dialog"]')].pop() !==
          dialog
      )
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose.current();
      } else if (event.key === "Tab") {
        const all = controls(),
          current = document.activeElement;
        if (!all.length) {
          event.preventDefault();
          dialog.focus();
        } else if (
          !dialog.contains(current) ||
          (event.shiftKey ? current === all[0] : current === all[all.length - 1])
        ) {
          event.preventDefault();
          (event.shiftKey ? all[all.length - 1] : all[0]).focus({
            preventScroll: true,
          });
        }
      }
    };
    window.addEventListener("keydown", key);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", key);
      requestAnimationFrame(() => {
        if (document.querySelector('.modal[role="dialog"]')) return;
        const target =
          previous?.isConnected && visible(previous) ? previous : fallback;
        if (target?.isConnected) target.focus({ preventScroll: true });
        else
          document
            .querySelector<HTMLElement>(
              ".profiles-page .configuration-menu > summary",
            )
            ?.focus({ preventScroll: true });
      });
    };
  }, [open]);
  return ref;
}
