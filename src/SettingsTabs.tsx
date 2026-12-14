import { useLayoutEffect, useRef, useState } from "react";
import { ServerChevron } from "./ServerChevron";

export function SettingsTabs({
  items,
  active,
  onChange,
}: {
  items: string[][];
  active: string;
  onChange: (id: string) => void;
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
    const available =
      nav.current.clientWidth -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight);
    const next = {
      overflow: list.current.scrollWidth > available + 1,
      start: box.scrollLeft <= 1,
      end: box.scrollLeft + box.clientWidth >= box.scrollWidth - 1,
    };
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
  }, [active]);
  useLayoutEffect(revealActive, [active, edges.overflow]);
  const scroll = (direction: number) => {
    const box = viewport.current;
    if (box)
      box.scrollBy({
        left: direction * Math.max(100, box.clientWidth * 0.7),
        behavior: "auto",
      });
  };
  return (
    <nav ref={nav} className="settings-tabs" aria-label="Разделы настроек">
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
            >
              {label}
            </button>
          ))}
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
    </nav>
  );
}
