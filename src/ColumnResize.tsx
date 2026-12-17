import { useLayoutEffect, useRef, useState } from "react";

type TableName = "profiles" | "connections" | "journal";
const minimums = {
  profiles: [98, 102, 58, 86, 50, 56, 66, 84],
  connections: [82, 105, 46, 110, 146],
  journal: [56, 132, 108, 116, 108],
};
const total = (a: number[]) => a.reduce((x, y) => x + y, 0);
const maxTime = 108;
const columnKey = (name: TableName, count: number) => "sbp.columns.v1." + name + "." + count;

// Keep the viewport width fixed. A wider column borrows space from its
// neighbour first, then from the next one if the neighbour is at its limit.
export function moveDivider(widths: number[], limits: number[], index: number, delta: number) {
  const result = widths.slice();
  const dir = Math.sign(delta);
  let remaining = Math.abs(delta);
  const receiver = delta > 0 ? index : index + 1;
  for (let i = receiver + dir; remaining > 0 && i >= 0 && i < widths.length; i += dir) {
    const give = Math.min(remaining, Math.max(0, widths[i] - limits[i]));
    result[i] -= give;
    result[receiver] += give;
    remaining -= give;
  }
  return result;
}

// Persist proportions of the flexible space above the minimum widths.
// The actions column always keeps its CSS width.
export function restoreWidths(saved: number[], minimum: number[], available: number) {
  const free = available - total(minimum);
  if (free < 0 || !Array.isArray(saved) || saved.length !== minimum.length ||
    !saved.every(n => Number.isFinite(n) && n >= 0) || Math.abs(total(saved) - 1) > 0.001) return null;
  return saved.map((part, i) => minimum[i] + part * free);
}

// A timestamp has a fixed format. On a larger monitor give excess room to
// the address and event column, including when restoring an older layout.
export function fitTimestamp(widths: number[]) {
  const [time, event, ...rest] = widths;
  return time > maxTime ? [maxTime, event + (time - maxTime), ...rest] : widths;
}

export function useColumnResize(name: TableName) {
  const [header, setHeader] = useState<HTMLElement | null>(null);
  const refresh = useRef<() => void>(() => {});
  // Cache only the proportions. Visible cells and CSS minimums can change
  // independently when the window crosses a breakpoint.
  const proportions = useRef(new Map<string, number[]>());
  useLayoutEffect(() => {
    const cache = proportions.current;
    cache.clear();
    for (let count = 2; count <= minimums[name].length; count++) {
      const key = columnKey(name, count);
      try {
        const value = localStorage.getItem(key);
        if (value) {
          const saved = JSON.parse(value);
          if (Array.isArray(saved) && saved.length === count) cache.set(key, saved);
        }
      } catch { /* Missing or invalid settings leave the table sized by CSS. */ }
    }
  }, [name]);
  const drag = useRef<{
    start: number; pointer: number; grip: HTMLElement; initial: ReturnType<typeof layout>;
  } | null>(null);

  function measure(element: HTMLElement) {
    const cells: HTMLElement[] = [];
    const widths: number[] = [];
    for (const cell of Array.from(element.children as HTMLCollectionOf<HTMLElement>)) {
      const width = cell.getBoundingClientRect().width;
      if (width <= 0) continue;
      cells.push(cell);
      widths.push(width);
    }
    if (name !== "journal") {
      cells.pop();
      widths.pop();
    }
    const key = columnKey(name, cells.length);
    return { cells, widths, key };
  }
  function minimumWidths(cells: HTMLElement[]) {
    // At narrow widths the stylesheet already uses tighter typography and
    // padding. Never inflate an untouched neighbour on the first drag.
    return cells.map((cell, i) =>
      parseFloat(getComputedStyle(cell).getPropertyValue("--resize-min")) || minimums[name][i]);
  }
  function layout(element: HTMLElement) {
    const measured = measure(element);
    return { ...measured, limits: minimumWidths(measured.cells) };
  }
  function paint(element: HTMLElement, cells: HTMLElement[], widths: number[] | null) {
    if (name === "journal") {
      const style = element.parentElement!.style;
      if (widths) style.setProperty("--journal-tracks", widths.map(n => n + "px").join(" "));
      else style.removeProperty("--journal-tracks");
    } else {
      cells.forEach((c, i) => { c.style.width = widths ? widths[i] + "px" : ""; });
    }
  }
  function finishDrag() {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    delete current.grip.dataset.drag;
    if (current.grip.hasPointerCapture(current.pointer)) current.grip.releasePointerCapture(current.pointer);
  }
  useLayoutEffect(() => {
    if (!header) return;
    const viewport = header.closest(".table-wrap, .connections-scroll, .journal-rows")!;
    const update = () => {
      if (!header.offsetWidth || drag.current) return;
      paint(header, Array.from(header.children) as HTMLElement[], null);
      if (!proportions.current.size) return;
      const { cells, widths, key } = measure(header);
      if (cells.length < 2) return;
      const saved = proportions.current.get(key);
      if (!saved) return;
      const next = restoreWidths(saved, minimumWidths(cells), total(widths));
      if (next) paint(header, cells, name === "journal" ? fitTimestamp(next) : next);
    };
    refresh.current = update;
    if (proportions.current.size) update();
    const cancel = () => {
      if (!drag.current) return;
      finishDrag();
      update();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !drag.current) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    let last = viewport.getBoundingClientRect().width;
    const observer = new ResizeObserver(([entry]) => {
      if (last === entry.contentRect.width) return;
      last = entry.contentRect.width;
      // Default tracks follow CSS without forcing a layout during a resize.
      if (!drag.current && !proportions.current.size) return;
      // The visible set of columns may have changed mid-gesture.
      finishDrag();
      update();
    });
    observer.observe(viewport);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
      finishDrag();
      observer.disconnect();
    };
  }, [header, name]);

  function handle(index: number, label: string) {
    const change = (delta: number, commit: boolean) => {
      if (!header) return;
      // Pointer coordinates are relative to the original boundary. Reading
      // the whole table again on every move forces a synchronous reflow.
      const { cells, widths: start, limits, key } = drag.current?.initial ?? layout(header);
      if (index + 1 >= cells.length) return;
      const space = total(start) - total(limits);
      if (space <= 0) return;
      const shift = name === "journal" && index === 0 ? Math.min(delta, maxTime - start[0]) : delta;
      const next = moveDivider(start, limits, index, shift);
      paint(header, cells, next);
      if (commit) {
        const ratios = next.map((n, i) => Math.max(0, n - limits[i]));
        const sum = total(ratios);
        const saved = ratios.map(n => n / sum);
        proportions.current.set(key, saved);
        try { localStorage.setItem(key, JSON.stringify(saved)); } catch { /* session only */ }
      }
    };
    const reset = () => {
      if (!header) return;
      const { key } = measure(header);
      proportions.current.delete(key);
      try { localStorage.removeItem(key); } catch { /* session only */ }
      refresh.current();
    };
    return <span className="column-grip" role="separator" aria-orientation="vertical"
      tabIndex={0} aria-label={"Ширина столбца «" + label + "»"}
      aria-description="Перетащите границу или используйте стрелки. Двойной щелчок или Home сбросит ширины таблицы."
      onClick={e => e.stopPropagation()}
      onDoubleClick={e => { e.stopPropagation(); reset(); }}
      onKeyDown={e => {
        if (e.key === "Home") reset();
        else if (e.key === "ArrowLeft" || e.key === "ArrowRight")
          change((e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 1 : 8), true);
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
      onPointerDown={e => {
        if (!header || !e.isPrimary || e.button !== 0 || drag.current) return;
        e.stopPropagation();
        e.preventDefault();
        drag.current = { start: e.clientX, pointer: e.pointerId, grip: e.currentTarget, initial: layout(header) };
        e.currentTarget.setPointerCapture(e.pointerId);
        e.currentTarget.dataset.drag = "true";
      }}
      onPointerMove={e => {
        const current = drag.current;
        if (current?.pointer === e.pointerId) change(e.clientX - current.start, false);
      }}
      onPointerUp={e => {
        const current = drag.current;
        if (current?.pointer !== e.pointerId) return;
        const delta = e.clientX - current.start;
        if (delta) change(delta, true);
        finishDrag();
        if (!delta) refresh.current();
      }}
      onLostPointerCapture={e => {
        if (drag.current?.pointer !== e.pointerId) return;
        finishDrag();
        refresh.current();
      }}
    />;
  }
  return { ref: setHeader, handle };
}
