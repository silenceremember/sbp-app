import { useLayoutEffect, useRef, useState, type SelectHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { OverlayScrollbar } from "./OverlayScrollbar";
import { setupSelects } from "./vendor/sbp/select.js";

/** React owns the native select; SBP owns its popup and keyboard interaction. */
export function ServerSelect(props: SelectHTMLAttributes<HTMLSelectElement>) {
  const host = useRef<HTMLSpanElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const options = useRef<HTMLElement>(null);
  const [openPopup, setOpenPopup] = useState<{ popup: HTMLElement; id: string } | null>(null);
  useLayoutEffect(() => {
    const dispose = setupSelects(host.current!);
    const search =
      host.current!.querySelector<HTMLInputElement>(".ui-select-search");
    if (search) {
      search.placeholder = "Поиск";
      search.setAttribute("aria-label", "Поиск вариантов");
    }
    const popup = host.current!.querySelector<HTMLElement>(".ui-select-popup")!;
    const list = popup.querySelector<HTMLElement>(".ui-select-options")!;
    options.current = list;
    const empty = document.createElement("div");
    empty.className = "ui-select-empty";
    empty.setAttribute("role", "status");
    empty.textContent = "Ничего не найдено";
    empty.hidden = true;
    popup.append(empty);
    const sync = () => {
      const query = search?.value.trim().toLowerCase() || "";
      empty.hidden =
        !query ||
        Array.from(list.querySelectorAll<HTMLElement>('[role="option"]')).some(
          (option) => option.textContent?.toLowerCase().includes(query),
        );
    };
    // Update the empty state before SBP measures and repositions the popup.
    search?.addEventListener("input", sync, true);
    const trigger = host.current!.querySelector(".ui-select-trigger")!;
    const resetEmpty = () => {
      empty.hidden = true;
    };
    trigger.addEventListener("click", resetEmpty, true);
    const onToggle = () => {
      sync();
      setOpenPopup(popup.matches(":popover-open") ? { popup, id: list.id } : null);
    };
    popup.addEventListener("toggle", onToggle);
    const observer = new MutationObserver(sync);
    observer.observe(host.current!, { childList: true, subtree: true });
    sync();
    return () => {
      observer.disconnect();
      search?.removeEventListener("input", sync, true);
      trigger.removeEventListener("click", resetEmpty, true);
      popup.removeEventListener("toggle", onToggle);
      empty.remove();
      dispose();
    };
  }, []);
  useLayoutEffect(() => {
    // React changes the value property. Mirror selection to the attributes
    // observed by SBP, without dispatching a second form change.
    for (const option of select.current!.options)
      option.toggleAttribute("selected", option.selected);
  });
  return (
    <span className="server-select" ref={host}>
      <select {...props} ref={select} />
      {openPopup && createPortal(
        <OverlayScrollbar viewport={options} controls={openPopup.id} label="Прокрутка вариантов" focusable={false} />,
        openPopup.popup,
      )}
    </span>
  );
}
