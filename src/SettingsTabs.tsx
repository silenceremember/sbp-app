import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ServerChevron } from "./ServerChevron";

// Keep native scrolling and keyboard navigation. At either edge show only
// complete tab captions, and page from the first caption outside that range.
function visibleTabs(box: HTMLElement, list: HTMLElement) {
  const {left, right} = box.getBoundingClientRect();
  const bounds = Array.from(list.children, tab => tab.getBoundingClientRect());
  const first = bounds.find(tab => tab.left >= left - 1);
  const last = bounds.reverse().find(tab => tab.right <= right + 1);
  if (!first || !last || first.left >= last.right) return null;
  return {
    before: Math.max(0, first.left - left),
    after: Math.max(0, right - last.right),
  };
}

export function SettingsTabs({
  items,
  active,
  onChange,
  finder,
  reset,
  grid = false,
  label = "Разделы настроек",
}: {
  items: string[][];
  active: string;
  onChange: (id: string) => void;
  label?: string;
  finder?: ReactNode;
  reset?: ReactNode;
  grid?: boolean;
}) {
  const nav = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({
    overflow: false,
    start: true,
    end: true,
  });
  const measure = () => {
    if (!nav.current || !viewport.current || !list.current) return;
    const box = viewport.current;
    const style = getComputedStyle(nav.current);
    const extra = nav.current.querySelector<HTMLElement>(":scope > .settings-tab-actions");
    const available =
      nav.current.clientWidth -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight) -
      (extra ? extra.offsetWidth + parseFloat(style.columnGap) : 0);
    const next = {
      overflow: !grid && list.current.scrollWidth > available + 1,
      start: box.scrollLeft <= 1,
      end: box.scrollLeft + box.clientWidth >= box.scrollWidth - 1,
    };
    const range = next.overflow && visibleTabs(box, list.current);
    box.style.clipPath = range ? `inset(0 ${range.after}px 0 ${range.before}px)` : "";
    setEdges((old) =>
      old.overflow === next.overflow &&
      old.start === next.start &&
      old.end === next.end
        ? old
        : next,
    );
  };
  const revealActive = () => {
    const box = viewport.current;
    const selected = list.current?.querySelector<HTMLElement>(
      '[aria-current="page"]',
    );
    if (!box || !selected) return;
    const outer = box.getBoundingClientRect(),
      inner = selected.getBoundingClientRect();
    if (inner.left < outer.left) box.scrollLeft += inner.left - outer.left;
    else if (inner.right > outer.right)
      box.scrollLeft += inner.right - outer.right;
    measure();
  };
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      measure();
      revealActive();
    });
    for (const el of [nav.current, viewport.current, list.current])
      if (el) observer.observe(el);
    measure();
    revealActive();
    return () => observer.disconnect();
  }, [active, grid]);
  useLayoutEffect(revealActive, [active, edges.overflow]);
  const scroll = (direction: number) => {
    const box = viewport.current;
    if (!box || !list.current) return;
    const range = visibleTabs(box, list.current);
    const spare = range ? direction > 0 ? range.after : range.before : 0;
    box.scrollLeft += direction * (box.clientWidth - spare);
    // Update the arrow before another click, even when scroll events coalesce.
    measure();
  };
  return (
    <nav ref={nav} className="settings-tabs" aria-label={label}>
      {edges.overflow && (
        <button
          type="button"
          className="settings-tab-arrow previous"
          aria-label="Предыдущие разделы настроек"
          disabled={edges.start}
          onClick={() => scroll(-1)}
        >
          <ServerChevron open={false} />
        </button>
      )}
      <div ref={viewport} className="settings-tabs-viewport" onScroll={measure}>
        <div ref={list} className="settings-tabs-list">
          {items.map(([id, label]) => (
            <button
              type="button"
              key={id}
              className={active === id ? "settings-tab active" : "settings-tab"}
              aria-current={active === id ? "page" : undefined}
              onClick={() => onChange(id)}
              onKeyDown={(event) => {
                if (event.altKey || event.metaKey || event.ctrlKey) return;
                const current = items.findIndex(([key]) => key === id);
                const next = event.key === "Home" ? 0
                  : event.key === "End" ? items.length - 1
                  : event.key === "ArrowRight" ? (current + 1) % items.length
                  : event.key === "ArrowLeft" ? (current + items.length - 1) % items.length
                  : -1;
                if (next < 0) return;
                event.preventDefault();
                list.current?.querySelectorAll<HTMLButtonElement>(".settings-tab")[next]?.focus({ preventScroll: true });
                onChange(items[next][0]);
              }}
            >
              {label}
            </button>
          ))}
          {grid && finder}
        </div>
      </div>
      {edges.overflow && (
        <button
          type="button"
          className="settings-tab-arrow next"
          aria-label="Следующие разделы настроек"
          disabled={edges.end}
          onClick={() => scroll(1)}
        >
          <ServerChevron open={false} />
        </button>
      )}
      {!grid && <div className="settings-tab-actions">{reset}{finder}</div>}
    </nav>
  );
}
