import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from "react";

type Box = { left: number; top: number; width: number; height: number };
export function useProfileSelection(
  checked: Set<string>,
  setChecked: (ids: Set<string>) => void,
  highlight: (id: string | null) => void,
) {
  const container = useRef<HTMLDivElement>(null);
  const anchor = useRef<string | null>(null);
  const suppressClick = useRef(false);
  const [box, setBox] = useState<Box | null>(null);
  const latest = useRef({ checked, setChecked, highlight });
  latest.current = { checked, setChecked, highlight };
  const drag = useRef<{
    x: number;
    y: number;
    clientX: number;
    clientY: number;
    initialX: number;
    initialY: number;
    active: boolean;
    base: Set<string>;
  } | null>(null);
  const rows = () =>
    Array.from(
      container.current?.querySelectorAll<HTMLElement>("[data-profile-id]") ||
        [],
    );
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
  function pick(
    id: string,
    e: Pick<MouseEvent, "shiftKey" | "ctrlKey" | "metaKey">,
    protocols: readonly { id: string }[],
  ) {
    const { checked, setChecked, highlight } = latest.current;
    const additive = e.ctrlKey || e.metaKey;
    const ids = rows().map((row) => row.dataset.profileId!);
    const from = ids.indexOf(anchor.current && ids.includes(anchor.current)
      ? anchor.current : ids.find((key) => checked.has(key)) ?? id),
      to = ids.indexOf(id);
    if (e.shiftKey && from >= 0 && to >= 0) {
      setChecked(
        new Set([
          ...(additive ? checked : []),
          ...ids.slice(Math.min(from, to), Math.max(from, to) + 1),
        ]),
      );
    } else if (additive) {
      const next = new Set(checked);
      const removing = next.has(id);
      // Selecting a group or the entire list includes every protocol. Removing
      // its row must also deselect the chips hidden by the overflow menu.
      if (removing) protocols.forEach((profile) => next.delete(profile.id));
      else next.add(id);
      setChecked(next);
      anchor.current = removing ? ids.reverse().find((key) => next.has(key)) ?? null : id;
      highlight(anchor.current);
      return;
    } else {
      const deselect = checked.size === 1 && checked.has(id);
      setChecked(deselect ? new Set() : new Set([id]));
      anchor.current = deselect ? null : id;
      highlight(deselect ? null : id);
      return;
    }
    highlight(id);
  }
  function begin(e: PointerEvent<HTMLDivElement>) {
    if (
      e.button !== 0 ||
      e.pointerType === "touch" ||
      (e.target as HTMLElement).closest(
        "button,input,select,summary,thead,[role=separator],.column-grip,.subscription-row,.subscription-settings-row",
      )
    )
      return;
    const el = container.current!;
    // Leave native scrollbars usable.
    const r = el.getBoundingClientRect();
    if (e.clientX >= r.left + el.clientWidth) return;
    drag.current = {
      x: e.clientX - r.left + el.scrollLeft,
      y: e.clientY - r.top + el.scrollTop,
      clientX: e.clientX,
      clientY: e.clientY,
      initialX: e.clientX,
      initialY: e.clientY,
      active: false,
      base:
        e.ctrlKey || e.metaKey || e.shiftKey
          ? new Set(latest.current.checked)
          : new Set(),
    };
  }
  useEffect(() => {
    let frame = 0;
    function update() {
      const g = drag.current,
        el = container.current;
      if (!g?.active || !el) return;
      const r = el.getBoundingClientRect();
      const velocity =
        g.clientY < r.top + 24 ? -12 : g.clientY > r.bottom - 24 ? 12 : 0;
      if (velocity) el.scrollTop += velocity;
      const x = Math.max(r.left, Math.min(g.clientX, r.right));
      const y = Math.max(r.top, Math.min(g.clientY, r.bottom));
      const startX = r.left + g.x - el.scrollLeft,
        startY = r.top + g.y - el.scrollTop;
      const left = Math.max(r.left, Math.min(startX, x)),
        top = Math.max(r.top, Math.min(startY, y));
      const right = Math.min(r.right, Math.max(startX, x)),
        bottom = Math.min(r.bottom, Math.max(startY, y));
      setBox({
        left,
        top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
      });
      const next = new Set(g.base);
      for (const row of rows()) {
        const b = row.getBoundingClientRect();
        if (
          b.bottom > top &&
          b.top < bottom &&
          b.right > left &&
          b.left < right
        )
          next.add(row.dataset.profileId!);
      }
      const previous = latest.current.checked;
      if (
        next.size !== previous.size ||
        [...next].some((id) => !previous.has(id))
      )
        latest.current.setChecked(next);
      frame = requestAnimationFrame(update);
    }
    function move(e: globalThis.PointerEvent) {
      const g = drag.current;
      if (!g) return;
      g.clientX = e.clientX;
      g.clientY = e.clientY;
      if (
        !g.active &&
        Math.hypot(e.clientX - g.initialX, e.clientY - g.initialY) >= 5
      ) {
        g.active = true;
        suppressClick.current = true;
        latest.current.highlight(null);
        frame = requestAnimationFrame(update);
      }
      if (g.active) e.preventDefault();
    }
    function end() {
      if (drag.current?.active) update();
      cancelAnimationFrame(frame);
      drag.current = null;
      setBox(null);
      // Click follows pointerup in the same task. It must not clear the marquee selection.
      setTimeout(() => {
        suppressClick.current = false;
      }, 0);
    }
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("blur", end);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", end);
    };
  }, []);
  function clickCapture(e: MouseEvent) {
    if (suppressClick.current) {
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
  return { container, box, pick, selectOne, selectMany, clear, begin, clickCapture };
}
