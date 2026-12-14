import { useLayoutEffect, useRef, type SelectHTMLAttributes } from "react";
import { setupSelects } from "./vendor/sbp/select.js";

/** React owns the native select; SBP owns its popup and keyboard interaction. */
export function ServerSelect(props: SelectHTMLAttributes<HTMLSelectElement>) {
  const host = useRef<HTMLSpanElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  useLayoutEffect(() => {
    const dispose = setupSelects(host.current!);
    const search =
      host.current!.querySelector<HTMLInputElement>(".ui-select-search");
    if (search) {
      search.placeholder = "Поиск…";
      search.setAttribute("aria-label", "Поиск вариантов");
    }
    const popup = host.current!.querySelector<HTMLElement>(".ui-select-popup")!;
    const list = popup.querySelector<HTMLElement>(".ui-select-options")!;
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
      for (const label of host.current!.querySelectorAll<HTMLElement>(
        ".ui-select-label, .ui-select-option",
      )) {
        const name = label.querySelector(".ui-select-value")?.textContent || "";
        const detail = label.querySelector(".ui-select-detail")?.textContent;
        const title = detail ? `${name}\n${detail}` : name;
        label.title = title;
        if (label.classList.contains("ui-select-label"))
          label.parentElement!.title = title;
      }
    };
    // Update the empty state before SBP measures and repositions the popup.
    search?.addEventListener("input", sync, true);
    const trigger = host.current!.querySelector(".ui-select-trigger")!;
    const resetEmpty = () => {
      empty.hidden = true;
    };
    trigger.addEventListener("click", resetEmpty, true);
    popup.addEventListener("toggle", sync);
    const observer = new MutationObserver(sync);
    observer.observe(host.current!, { childList: true, subtree: true });
    sync();
    return () => {
      observer.disconnect();
      search?.removeEventListener("input", sync, true);
      trigger.removeEventListener("click", resetEmpty, true);
      popup.removeEventListener("toggle", sync);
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
    </span>
  );
}
