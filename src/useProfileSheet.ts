import { useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";

type HandleEvent = PointerEvent<HTMLButtonElement>;
type Drag = {
  id: number;
  x: number;
  y: number;
  start: number;
  top: number;
  travel: number;
  turn: number;
  turnTime: number;
  lastTime: number;
  axis?: "x" | "y";
};

// The handle and the list share one transform. Only a moving sheet needs
// both views mounted. A settled open sheet must not rebase fixed menus.
export function useProfileSheet(enabled: boolean, open: boolean, blocked: boolean, toggle: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef<boolean | null>(null);
  const animation = useRef<Animation | null>(null);
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const [moving, setMoving] = useState(false);

  function stop() {
    animation.current?.cancel();
    animation.current = null;
    ref.current?.style.removeProperty("transform");
  }

  function offset(sheet: HTMLElement) {
    return sheet.getBoundingClientRect().top - sheet.parentElement!.getBoundingClientRect().top;
  }

  function settle() {
    const sheet = ref.current;
    if (!sheet) return;
    const travel = sheet.clientHeight - sheet.firstElementChild!.getBoundingClientRect().height;
    const from = sheet.style.transform || animation.current ? offset(sheet) : open ? travel : 0;
    const to = open ? 0 : travel;
    stop();
    const distance = Math.abs(to - from);
    if (travel <= 0 || distance < 1 || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setMoving(false);
      return;
    }
    setMoving(true);
    const slide = sheet.animate(
      [{ transform: `translateY(${from}px)` }, { transform: `translateY(${to}px)` }],
      { duration: 100 + 155 * Math.sqrt(distance / travel), easing: "cubic-bezier(.2,.76,.22,1)" },
    );
    animation.current = slide;
    slide.onfinish = () => {
      if (animation.current !== slide) return;
      animation.current = null;
      setMoving(false);
    };
  }

  function reset() {
    if (drag.current) suppressClick.current = true;
    drag.current = null;
    stop();
    setMoving(false);
  }

  useLayoutEffect(() => {
    if (!enabled || blocked) reset();
    else if (previous.current !== null && previous.current !== open) {
      if (drag.current) suppressClick.current = true;
      drag.current = null;
      settle();
    }
    previous.current = enabled ? open : null;
  }, [enabled, open, blocked]);

  useLayoutEffect(() => {
    if (!enabled) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || !drag.current) return;
      event.preventDefault();
      cancel();
    }
    function cancel() {
      const current = drag.current;
      if (!current) return;
      drag.current = null;
      suppressClick.current = true;
      if (ref.current?.style.transform) settle();
    }
    let height = window.innerHeight;
    function resize() {
      // Horizontal resizing does not change the vertical travel of the sheet.
      if (height === window.innerHeight) return;
      height = window.innerHeight;
      if (drag.current || animation.current) reset();
    }
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("resize", resize);
    };
  }, [enabled, open]);

  function down(e: HandleEvent) {
    const sheet = ref.current;
    if (!sheet || blocked || drag.current || !e.isPrimary || e.button !== 0) return;
    suppressClick.current = false;
    // Re-grabbing during a slide must stop it here, before the drag threshold.
    // Otherwise the sheet travels past the finger and jumps back on first move.
    const top = offset(sheet);
    if (animation.current) {
      stop();
      sheet.style.transform = `translateY(${top}px)`;
    }
    drag.current = {
      id: e.pointerId, x: e.clientX, y: e.clientY,
      travel: sheet.clientHeight - e.currentTarget.getBoundingClientRect().height,
      start: top, top, turn: top, turnTime: e.timeStamp, lastTime: e.timeStamp,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function move(e: HandleEvent) {
    const d = drag.current;
    const sheet = ref.current;
    if (!d || d.id !== e.pointerId || !sheet) return;
    const dx = Math.abs(e.clientX - d.x);
    const dy = e.clientY - d.y;
    if (!d.axis) {
      if (Math.max(dx, Math.abs(dy)) < 6) return;
      suppressClick.current = true;
      d.axis = dx >= Math.abs(dy) ? "x" : "y";
      if (d.axis === "y") setMoving(true);
    }
    if (d.axis === "y") {
      // Discard overshoot at either end so reversing immediately moves the sheet.
      const top = Math.min(d.travel, Math.max(0, d.top + dy));
      if ((top - d.top) * (d.top - d.turn) < 0 || e.timeStamp - d.lastTime > 120) {
        d.turn = d.top;
        d.turnTime = e.timeStamp;
      }
      d.y = e.clientY;
      d.top = top;
      d.lastTime = e.timeStamp;
      sheet.style.transform = `translateY(${top}px)`;
    }
  }

  function end(e: HandleEvent) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (e.type !== "pointerup") suppressClick.current = true;
    drag.current = null;
    if (e.type === "pointerup" && d.axis === "y") {
      // A deliberate final stroke takes precedence over the total displacement.
      const threshold = Math.min(72, d.travel * .2);
      const last = d.top - d.turn;
      const flick = Math.abs(last) >= 24 && e.timeStamp - d.turnTime < 180;
      const intent = flick || Math.abs(last) >= threshold ? last : d.top - d.start;
      if ((intent > 0) === open && (flick || Math.abs(intent) >= threshold)) {
        toggle();
        return;
      }
    }
    if (ref.current?.style.transform) settle();
  }

  const handle = {
    onPointerDown: down, onPointerMove: move, onPointerUp: end,
    onPointerCancel: end, onLostPointerCapture: end,
    onClick(e: MouseEvent<HTMLButtonElement>) {
      // Some platforms emit a click after a captured drag. Keyboard clicks
      // have no pointer sequence and should always toggle the sheet.
      if (!blocked && (!suppressClick.current || !e.detail)) toggle();
    },
  };
  return { ref, moving: enabled && moving, handle };
}
