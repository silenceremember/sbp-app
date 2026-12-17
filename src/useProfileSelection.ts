import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";

type Box = { left: number; top: number; width: number; height: number };
type Drag = {
  pointer: number;
  x: number;
  y: number;
  clientX: number;
  clientY: number;
  initialX: number;
  initialY: number;
  active: boolean;
  base: Set<string>;
  original: Set<string>;
};

const rowSelector = ".server-entry[data-profile-id]";
const rowControls = "button,input,select,summary,a,[role=separator],.actions-cell,.protocol-chooser";
const dragThreshold = 5;
const edgeSize = 24;
const scrollStep = 12;

function rows(el: HTMLElement) {
  return Array.from(el.querySelectorAll<HTMLElement>(rowSelector));
}

// The sticky header and the editor buttons are controls, not row data.
function selectionArea(el: HTMLElement) {
  const view = el.getBoundingClientRect();
  const head = el.querySelector("thead")?.getBoundingClientRect();
  const actions = el.querySelector("th.actions-cell")?.getBoundingClientRect();
  const left = view.left + el.clientLeft;
  const originY = view.top + el.clientTop;
  const right = left + el.clientWidth;
  return {
    left, originY,
    top: Math.max(originY, head?.bottom ?? originY),
    right: actions?.width ? Math.min(right, actions.left) : right,
    bottom: originY + el.clientHeight,
  };
}

export function useProfileSelection(
  checked: Set<string>,
  setChecked: (ids: Set<string>) => void,
  highlight: (id: string | null) => void,
) {
  const container = useRef<HTMLDivElement>(null);
  const anchor = useRef<string | null>(null);
  const suppressClick = useRef(false);
  const pressedControl = useRef<Element | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  const latest = useRef({ checked, setChecked, highlight });
  latest.current = { checked, setChecked, highlight };
  const drag = useRef<Drag | null>(null);

  const clear = useCallback(() => {
    anchor.current = null;
    // Escape would otherwise leave the focused row painted like a hover.
    container.current?.querySelector<HTMLElement>(".server-entry:focus")?.blur();
    if (drag.current) {
      drag.current = null;
      setBox(null);
      suppressClick.current = true;
    }
    latest.current.setChecked(new Set());
    latest.current.highlight(null);
  }, []);

  function range(id: string, additive: boolean, list: HTMLElement[], fallback = id) {
    // Clearing a filter can change a server's default protocol. Extend the
    // range from the actual selection without swapping it for that default.
    const ids = list.map((row) => row.dataset.selectionId ?? row.dataset.profileId!);
    const start = anchor.current && checked.has(anchor.current) && ids.includes(anchor.current)
      ? anchor.current : ids.find((key) => checked.has(key)) ?? fallback;
    anchor.current = start;
    const from = ids.indexOf(start), to = list.findIndex((row) => row.dataset.profileId === id);
    if (from < 0 || to < 0) return;
    const next = new Set(additive ? checked : []);
    for (const key of ids.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(key);
    setChecked(next);
    highlight(ids[to]);
  }

  function pick(
    id: string,
    e: Pick<MouseEvent, "shiftKey" | "ctrlKey" | "metaKey">,
    protocols: readonly { id: string }[],
  ) {
    const additive = e.ctrlKey || e.metaKey;
    if (e.shiftKey && container.current) {
      range(id, additive, rows(container.current));
      return;
    }
    const selectedCount = protocols.filter((p) => checked.has(p.id)).length;
    if (additive) {
      const next = new Set(checked);
      // A server can contain additional protocols selected by Ctrl+A.
      if (selectedCount) protocols.forEach((profile) => next.delete(profile.id));
      else next.add(id);
      anchor.current = selectedCount ? [...next].at(-1) ?? null : id;
      highlight(anchor.current);
      setChecked(next);
    } else if (selectedCount && selectedCount === checked.size) {
      anchor.current = null;
      setChecked(new Set());
      highlight(null);
    } else {
      selectOne(id);
    }
  }

  function navigate(e: KeyboardEvent<HTMLTableRowElement>) {
    const el = container.current;
    if (!el || e.altKey || !["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
    const list = rows(el);
    const index = list.indexOf(e.currentTarget);
    const target = e.key === "Home" ? list[0] : e.key === "End" ? list.at(-1)
      : list[index + (e.key === "ArrowUp" ? -1 : 1)];
    e.preventDefault();
    if (!target) return;
    const id = target.dataset.profileId!;
    const modifier = e.ctrlKey || e.metaKey;
    if (e.shiftKey) range(id, modifier, list, e.currentTarget.dataset.profileId);
    else if (!modifier) selectOne(id);
    target.focus({ preventScroll: true });
    const area = selectionArea(el), row = target.getBoundingClientRect();
    if (row.top < area.top) el.scrollTop -= area.top - row.top;
    else if (row.bottom > area.bottom) el.scrollTop += row.bottom - area.bottom;
  }

  function begin(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || !e.isPrimary || drag.current) return;
    suppressClick.current = false;
    const target = e.target as HTMLElement;
    const el = e.currentTarget;
    pressedControl.current = target.closest(rowSelector) ? target.closest(rowControls) : null;
    if (e.pointerType === "touch" || pressedControl.current ||
        !target.closest(`${rowSelector},.table-blank`)) return;
    const area = selectionArea(el);
    if (e.clientX < area.left || e.clientX >= area.right ||
        e.clientY < area.top || e.clientY >= area.bottom) return;
    drag.current = {
      pointer: e.pointerId,
      x: e.clientX - area.left + el.scrollLeft,
      y: e.clientY - area.originY + el.scrollTop,
      clientX: e.clientX,
      clientY: e.clientY,
      initialX: e.clientX,
      initialY: e.clientY,
      active: false,
      original: checked,
      base: e.ctrlKey || e.metaKey || e.shiftKey ? checked : new Set(),
    };
  }

  useEffect(() => {
    let frame = 0;
    function schedule() {
      if (!frame && drag.current?.active) frame = requestAnimationFrame(() => update());
    }
    function update(final = false) {
      frame = 0;
      const g = drag.current, el = container.current;
      if (!g?.active || !el) return;
      const area = selectionArea(el);
      if (area.top >= area.bottom || area.left >= area.right) return;
      const edge = Math.min(edgeSize, (area.bottom - area.top) / 3);
      const velocity = g.clientY < area.top + edge ? -scrollStep
        : g.clientY > area.bottom - edge ? scrollStep : 0;
      if (!final && velocity) el.scrollTop += velocity;
      const x = Math.max(area.left, Math.min(g.clientX, area.right));
      const y = Math.max(area.top, Math.min(g.clientY, area.bottom));
      const startX = area.left + g.x - el.scrollLeft;
      const startY = area.originY + g.y - el.scrollTop;
      const left = Math.max(area.left, Math.min(startX, x));
      const right = Math.min(area.right, Math.max(startX, x));
      // Clip only the painted box. Rows already selected above or below the
      // viewport must stay selected when the list scrolls during a drag.
      const first = Math.min(startY, y), last = Math.max(startY, y);
      const top = Math.max(area.top, first), bottom = Math.min(area.bottom, last);
      if (!final) setBox({ left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) });
      const next = new Set(g.base);
      for (const row of rows(el)) {
        const b = row.getBoundingClientRect();
        if (b.bottom > first && b.top < last && b.right > left && b.left < right)
          next.add(row.dataset.profileId!);
      }
      const previous = latest.current.checked;
      if (next.size !== previous.size || [...next].some((id) => !previous.has(id)))
        latest.current.setChecked(next);
    }
    function move(e: globalThis.PointerEvent) {
      const g = drag.current;
      if (!g || g.pointer !== e.pointerId) return;
      g.clientX = e.clientX;
      g.clientY = e.clientY;
      if (!g.active) {
        if (Math.hypot(e.clientX - g.initialX, e.clientY - g.initialY) < dragThreshold) return;
        g.active = true;
        suppressClick.current = true;
        container.current?.setPointerCapture(e.pointerId);
        latest.current.highlight(null);
      }
      e.preventDefault();
      schedule();
    }
    function end(event: Event) {
      const g = drag.current;
      if (!g || (event instanceof globalThis.PointerEvent && event.pointerId !== g.pointer)) return;
      cancelAnimationFrame(frame);
      frame = 0;
      if (g.active) {
        if (event.type === "pointerup") {
          update(true);
          anchor.current = null;
        } else {
          latest.current.setChecked(g.original);
        }
        setBox(null);
      }
      drag.current = null;
    }
    function scroll(e: Event) {
      if (e.target === container.current) schedule();
    }
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("blur", end);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", end);
    };
  }, []);

  function clickCapture(e: MouseEvent) {
    const control = pressedControl.current;
    pressedControl.current = null;
    // Releasing a protocol or edit button outside its bounds sends a click
    // to the nearest common ancestor. It must not select the whole row.
    if (e.detail && (suppressClick.current || (control && !control.contains(e.target as Node)))) {
      e.preventDefault();
      e.stopPropagation();
      suppressClick.current = false;
    }
  }
  function selectOne(id: string) {
    anchor.current = id;
    setChecked(new Set([id]));
    highlight(id);
  }
  function selectMany(ids: Set<string>) {
    anchor.current = ids.values().next().value ?? null;
    setChecked(ids);
    highlight(anchor.current);
  }
  return { container, box, pick, navigate, selectOne, selectMany, clear, begin, clickCapture };
}
