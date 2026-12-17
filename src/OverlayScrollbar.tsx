import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";

type Geometry = {
  top: number;
  right: number;
  height: number;
  maximum: number;
  position: number;
  thumbHeight: number;
  thumbTop: number;
};

/** The positioned parent keeps the overlay outside the scrolling content. */
export function ScrollPane({ label, className, children, inert, menu = false }: {
  label: string;
  className: string;
  children: ReactNode;
  inert?: boolean;
  menu?: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const id = useId();
  return <>
    <div ref={viewport} id={id} className={className} inert={inert} tabIndex={menu ? -1 : undefined}>
      {children}
    </div>
    <OverlayScrollbar viewport={viewport} controls={id} label={label} focusable={!menu && !inert} />
  </>;
}

/** Only the scrollbar is overlaid; the viewport retains native scrolling. */
export function OverlayScrollbar({
  viewport,
  label,
  controls,
  focusable = true,
}: {
  viewport: RefObject<HTMLElement | null>;
  label: string;
  controls: string;
  focusable?: boolean;
}) {
  const track = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState<Geometry | null>(null);
  const measured = useRef<Geometry | null>(null);
  const requestMeasure = useRef<() => void>(() => {});
  const drag = useRef<{
    pointer: number;
    y: number;
    scroll: number;
  } | null>(null);
  const [dragging, setDragging] = useState(false);

  useLayoutEffect(() => {
    const element = viewport.current;
    const parent = element?.parentElement;
    if (!element || !parent) return;
    let frame = 0;
    let header: Element | null = null;
    const measure = () => {
      // Sticky labels stay put. Only the rows below them are scrollable.
      const fixed = header?.getBoundingClientRect().height ?? 0;
      const height = element.clientHeight - fixed;
      const maximum = Math.max(0, element.scrollHeight - element.clientHeight);
      let next: Geometry | null = null;
      if (height > 0 && maximum > 1) {
        const bounds = element.getBoundingClientRect();
        const outer = parent.getBoundingClientRect();
        const thumbHeight = Math.min(Math.max(height - 4, height / 2),
          Math.max(24, height * height / (height + maximum)));
        const position = Math.max(0, Math.min(element.scrollTop, maximum));
        next = {
          top: bounds.top + element.clientTop - outer.top - parent.clientTop + parent.scrollTop + fixed,
          right: parent.clientWidth - (bounds.left + element.clientLeft + element.clientWidth - outer.left - parent.clientLeft) - parent.scrollLeft,
          height,
          maximum,
          position,
          thumbHeight,
          thumbTop: (height - thumbHeight) * position / maximum,
        };
      }
      measured.current = next;
      setGeometry(previous => {
        if (!previous || !next) return previous === next ? previous : next;
        return (Object.keys(next) as (keyof Geometry)[]).every(key => previous[key] === next![key])
          ? previous : next;
      });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    requestMeasure.current = schedule;
    const resize = new ResizeObserver(schedule);
    resize.observe(element);
    resize.observe(parent);
    const observed = new Set<Element>();
    const observeContent = () => {
      const current = element.querySelector(":scope > table > thead, :scope > .journal-rows > header");
      if (current !== header) {
        if (header) resize.unobserve(header);
        header = current;
        if (header) resize.observe(header);
      }
      for (const child of observed) {
        if (child.parentElement !== element) {
          resize.unobserve(child);
          observed.delete(child);
        }
      }
      for (const child of element.children) {
        if (!observed.has(child)) {
          observed.add(child);
          resize.observe(child);
        }
      }
      schedule();
    };
    const mutations = new MutationObserver(observeContent);
    // Row and log updates are covered by ResizeObserver. Watch the list of
    // children, and the hidden state of filtered options in open popovers.
    mutations.observe(element, element.closest("[popover]")
      ? { childList: true, attributeFilter: ["hidden"], subtree: true }
      : { childList: true });
    // Importing the first server adds the sticky header to an existing table.
    const table = element.querySelector(":scope > table");
    if (table) mutations.observe(table, { childList: true });
    observeContent();
    element.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    measure();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutations.disconnect();
      element.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      requestMeasure.current = () => {};
      drag.current = null;
    };
  }, [viewport]);

  // The track is a sibling of the viewport, so wheel events over it need to be
  // forwarded explicitly rather than scrolling a parent page.
  const visible = geometry !== null;
  useLayoutEffect(() => {
    const element = track.current;
    if (!element) {
      drag.current = null;
      setDragging(false);
      return;
    }
    const wheel = (event: WheelEvent) => {
      const box = viewport.current;
      if (!box || !event.deltaY) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? measured.current?.height ?? box.clientHeight : 1;
      event.preventDefault();
      event.stopPropagation();
      box.scrollTop += event.deltaY * unit;
      requestMeasure.current();
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [viewport, visible]);

  function begin(event: PointerEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.button !== 0) return;
    event.preventDefault();
    const box = viewport.current;
    const current = measured.current;
    if (!box || !current) return;
    if (focusable) event.currentTarget.focus({ preventScroll: true });
    const thumb = event.currentTarget.querySelector(".overlay-scrollbar-thumb")!;
    if (thumb.contains(event.target as Node)) {
      drag.current = { pointer: event.pointerId, y: event.clientY, scroll: box.scrollTop };
      setDragging(true);
      event.currentTarget.setPointerCapture(event.pointerId);
    } else {
      const direction = event.clientY < thumb.getBoundingClientRect().top ? -1 : 1;
      box.scrollTop += direction * current.height * 0.9;
      requestMeasure.current();
    }
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    event.stopPropagation();
    const gesture = drag.current;
    const current = measured.current;
    const box = viewport.current;
    if (!gesture || gesture.pointer !== event.pointerId || !current || !box) return;
    event.preventDefault();
    const travel = current.height - current.thumbHeight;
    if (travel > 0) {
      box.scrollTop = Math.max(0, Math.min(current.maximum,
        gesture.scroll + (event.clientY - gesture.y) * current.maximum / travel));
      requestMeasure.current();
    }
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    const box = viewport.current;
    if (!box) return;
    const targets: Record<string, number> = {
      ArrowUp: box.scrollTop - 40,
      ArrowDown: box.scrollTop + 40,
      PageUp: box.scrollTop - (measured.current?.height ?? box.clientHeight) * 0.9,
      PageDown: box.scrollTop + (measured.current?.height ?? box.clientHeight) * 0.9,
      Home: 0,
      End: box.scrollHeight - box.clientHeight,
    };
    if (!(event.key in targets)) return;
    event.preventDefault();
    event.stopPropagation();
    box.scrollTop = targets[event.key];
    requestMeasure.current();
  }

  if (!geometry) return null;
  return (
    <div
      ref={track}
      className="overlay-scrollbar"
      role="scrollbar"
      tabIndex={focusable ? 0 : -1}
      aria-label={label}
      aria-controls={controls}
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={geometry.maximum}
      aria-valuenow={Math.round(geometry.position)}
      data-dragging={dragging || undefined}
      style={{ top: geometry.top, height: geometry.height, right: geometry.right }}
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onKeyDown={keyboard}
      onClick={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}
      onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
    >
      <div
        className="overlay-scrollbar-thumb"
        aria-hidden="true"
        style={{ height: geometry.thumbHeight, transform: `translateY(${geometry.thumbTop}px)` }}
      />
    </div>
  );
}
