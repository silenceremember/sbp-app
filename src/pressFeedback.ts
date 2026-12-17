// One delegated listener covers React and the native-backed popup controls.
// A separate, clipped layer keeps the real hit target and the table layout intact.
const controls = [
  "button", "summary", "[role=button]", "[role=option]", "[role=menuitem]",
  ".ui-segmented-option", ".ui-switch", ".server-entry",
].join(",");

const wave = {
  startRadius: 4,
  minMs: 340,
  maxMs: 560,
  msPerPixel: 0.3,
  reducedMs: 115,
  opacity: 0.28,
};

export function installPressFeedback() {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const live = new Map<HTMLElement, () => void>();
  const events = new AbortController();
  const options = { capture: true, signal: events.signal };

  function show(target: EventTarget | null, point?: PointerEvent) {
    if (!(target instanceof Element)) return;
    const control = target.closest<HTMLElement>(controls);
    if (!control || control.closest(':disabled, [aria-disabled="true"], [inert], [data-drag-handle]') ||
        control.matches(".ui-segmented-option:has(input:disabled)") ||
        (control.matches(".server-entry") && (target.closest(".actions-cell") ||
          (point && (point.shiftKey || point.ctrlKey || point.metaKey))))) return;
    const box = control.getBoundingClientRect();
    const row = control.matches(".server-entry");
    if (row) {
      const actions = control.querySelector(".actions-cell")?.getBoundingClientRect();
      if (actions?.width) box.width = actions.left - box.left;
      const view = control.closest(".table-wrap");
      if (view) {
        const top = view.querySelector("thead")?.getBoundingClientRect().bottom ?? view.getBoundingClientRect().top;
        const bottom = Math.min(view.getBoundingClientRect().bottom, box.bottom);
        box.y = Math.max(box.top, top);
        box.height = Math.max(0, bottom - box.top);
      }
    }
    if (!box.width || !box.height) return;
    const x = point ? point.clientX - box.left : box.width / 2;
    const y = point ? point.clientY - box.top : box.height / 2;
    const radius = Math.hypot(Math.max(x, box.width - x), Math.max(y, box.height - y));
    const surface = document.createElement("span");
    surface.className = "press-feedback";
    surface.setAttribute("aria-hidden", "true");
    const style = getComputedStyle(control);
    Object.assign(surface.style, {
      left: box.left + "px", top: box.top + "px", width: box.width + "px", height: box.height + "px",
      borderRadius: style.borderRadius, color: style.color,
    });
    const ink = document.createElement("span");
    surface.append(ink);
    Object.assign(ink.style, {
      width: radius * 2 + "px", height: radius * 2 + "px",
      top: y - radius + "px", left: x - radius + "px",
    });
    live.get(control)?.();
    // Let dismissible menus and dialogs take their feedback with them when closing.
    const host = control.closest("dialog[open], [popover], [role=dialog], [role=menu], .configuration-options, #settings-results") ?? document.body;
    host.append(surface);
    const duration = reduced.matches ? wave.reducedMs : Math.min(wave.maxMs, wave.minMs + radius * wave.msPerPixel);
    const grow = reduced.matches ? null : ink.animate(
      [{ transform: "scale(" + Math.min(1, wave.startRadius / radius) + ")" }, { transform: "scale(1)" }],
      { duration, easing: "cubic-bezier(.32,.23,.3,1)" },
    );
    const opacity = row ? wave.opacity * 0.48 : wave.opacity;
    const fade = ink.animate(
      [{ opacity }, { opacity, offset: 0.4 }, { opacity: 0 }],
      { duration, fill: "forwards" },
    );
    function dispose() {
      live.delete(control!);
      surface.remove();
      grow?.cancel();
      fade.onfinish = null;
      fade.cancel();
    }
    live.set(control, dispose);
    fade.onfinish = dispose;
  }

  function clear() { live.forEach(dispose => dispose()); }
  document.addEventListener("pointerdown", e => {
    if (e.button === 0 && e.isPrimary) show(e.target, e);
  }, options);
  document.addEventListener("keydown", e => {
    if (!e.repeat && (e.key === "Enter" || e.key === " ") &&
        e.target instanceof Element && !e.target.matches("input:not([type=checkbox],[type=radio]), textarea, [contenteditable]")) show(e.target);
  }, options);
  document.addEventListener("pointercancel", clear, options);
  document.addEventListener("pointermove", e => {
    if (!(e.buttons & 1) || !live.size) return;
    for (const [control, remove] of live) {
      if (control.matches(".server-entry") && control.closest(".table-wrap")?.querySelector(".selection-marquee")) remove();
    }
  }, options);
  document.addEventListener("scroll", e => {
    if (e.target instanceof Element)
      for (const [target, remove] of live) if (e.target.contains(target)) remove();
  }, options);
  // Capture would also catch the previous control losing focus on pointerdown.
  window.addEventListener("blur", clear, { signal: events.signal });
  return () => { events.abort(); clear(); };
}
