import { useLayoutEffect, useRef, useState } from "react";

type TableName = "profiles" | "connections" | "journal";
const minimums = {
  profiles: [98, 102, 44, 73, 42, 44, 58, 78],
  connections: [78, 105, 46, 100, 146],
  journal: [56, 114, 100, 110, 108],
};
const total = (a: number[]) => a.reduce((x, y) => x + y, 0);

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

export function useColumnResize(name: TableName) {
  const [header, setHeader] = useState<HTMLElement | null>(null);
  const refresh = useRef<() => void>(() => {});
  const drag = useRef<{ start: number; pointer: number; widths: number[]; key: string } | null>(null);

  function layout(element: HTMLElement) {
    const cells = Array.from(element.children as HTMLCollectionOf<HTMLElement>)
      .filter(c => c.getBoundingClientRect().width > 0);
    if (name !== "journal") cells.pop();
    const widths = cells.map(c => c.getBoundingClientRect().width);
    const limits = minimums[name].slice(0, widths.length);
    const key = "sbp.columns.v1." + name + "." + cells.length;
    return { cells, widths, limits, key };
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
  useLayoutEffect(() => {
    if (!header) return;
    const viewport = header.closest(".table-wrap, .connections-scroll, .journal-rows")!;
    const update = () => {
      if (!header.offsetWidth || drag.current) return;
      paint(header, Array.from(header.children) as HTMLElement[], null);
      const { cells, widths, limits, key } = layout(header);
      if (cells.length < 2) return;
      try {
        const saved = JSON.parse(localStorage.getItem(key) || "null");
        const next = restoreWidths(saved, limits, total(widths));
        if (next) paint(header, cells, next);
      } catch { /* Storage is optional. */ }
    };
    refresh.current = update;
    update();
    let last = -1;
    const observer = new ResizeObserver(([entry]) => {
      if (last === entry.contentRect.width) return;
      last = entry.contentRect.width;
      update();
    });
    observer.observe(viewport);
    return () => {
      drag.current = null;
      observer.disconnect();
    };
  }, [header, name]);

  function handle(index: number, label: string) {
    const change = (delta: number, commit: boolean) => {
      if (!header) return;
      const { cells, widths, limits, key } = layout(header);
      const start = drag.current?.widths ?? widths;
      if (index + 1 >= cells.length || (drag.current && drag.current.key !== key)) return;
      const space = total(start) - total(limits);
      if (space <= 0) return;
      const next = moveDivider(start, limits, index, delta);
      paint(header, cells, next);
      if (commit) {
        const ratios = next.map((n, i) => Math.max(0, n - limits[i]));
        const sum = total(ratios);
        try { localStorage.setItem(key, JSON.stringify(ratios.map(n => n / sum))); } catch { /* session only */ }
      }
    };
    const reset = () => {
      if (!header) return;
      try { localStorage.removeItem(layout(header).key); } catch { /* session only */ }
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
        if (!header || e.button !== 0 || drag.current) return;
        e.stopPropagation();
        e.preventDefault();
        const { widths, key } = layout(header);
        drag.current = { start: e.clientX, pointer: e.pointerId, widths, key };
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
        if (e.clientX !== current.start) change(e.clientX - current.start, true);
        drag.current = null;
        delete e.currentTarget.dataset.drag;
      }}
      onLostPointerCapture={e => {
        if (drag.current?.pointer !== e.pointerId) return;
        drag.current = null;
        delete e.currentTarget.dataset.drag;
        refresh.current();
      }}
    />;
  }
  return { ref: setHeader, handle };
}
