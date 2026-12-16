import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Activity, ArrowDown, ArrowLeftRight, ArrowUp, ListPlus, Power, Server } from "lucide-react";
import type { TrafficPoint } from "./TrafficBackdrop";
import { formatBytes } from "./trafficSize";

import { createRingMotion, type Phase } from "./ringMotion";
type SpectrumProps = { phase: Phase; points: TrafficPoint[]; large: boolean };

function Spectrum({ phase, points, large }: SpectrumProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const point = points.at(-1);
  const latest = useRef({ phase, point });
  const redraw = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    latest.current = { phase, point };
    redraw.current();
  }, [phase, point]);

  // The renderer stays mounted across transitions. Only a layout change changes the geometry.
  useLayoutEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const motion = createRingMotion(large);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let size = 0, frame = 0, last = 0, smooth = false;
    let palette: string[] = [];
    const cancel = () => { cancelAnimationFrame(frame); frame = 0; };
    const draw = (now: number) => {
      frame = 0;
      if (!size || document.hidden) return;
      if (!smooth && now - last < 31 && !reduced.matches) {
        frame = requestAnimationFrame(draw);
        return;
      }
      last = now;
      const { phase, point } = latest.current;
      const state = motion.step(now, phase, point, reduced.matches);
      smooth = state.smooth;
      const radius = size / 2;
      const inner = radius * (large ? .63 : .79);
      const base = radius * (large ? .052 : .067);
      const room = radius - inner - base - (large ? 2 : 1);
      ctx.clearRect(0, 0, size, size);
      ctx.lineWidth = large ? Math.max(1.5, radius * .018) : 1.45;
      ctx.lineCap = "round";
      for (const { x, y, gain, tint, alpha } of motion.bars) {
        const outer = inner + base + room * gain;
        ctx.strokeStyle = palette[Math.round(tint * 100)];
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.moveTo(radius + x * inner, radius + y * inner);
        ctx.lineTo(radius + x * outer, radius + y * outer);
        ctx.stroke();
      }
      if (state.animate) frame = requestAnimationFrame(draw);
    };
    const refresh = () => {
      cancel();
      smooth = true;
      draw(performance.now());
    };
    const recolor = () => {
      const style = getComputedStyle(canvas);
      const quiet = style.getPropertyValue("--dim").trim();
      const accent = style.getPropertyValue("--accent-ink").trim();
      // Resolve only on theme changes so a frame never has to parse color-mix per tick.
      palette = Array.from({ length: 101 }, (_, i) => {
        ctx.strokeStyle = `color-mix(in srgb, ${quiet}, ${accent} ${i}%)`;
        return ctx.strokeStyle as string;
      });
      refresh();
    };
    redraw.current = refresh;
    recolor();
    const observer = new ResizeObserver(([entry]) => {
      size = Math.min(entry.contentRect.width, entry.contentRect.height);
      const pixels = Math.round(size * 2);
      if (size && pixels !== canvas.width) {
        canvas.width = canvas.height = pixels;
        ctx.setTransform(pixels / size, 0, 0, pixels / size, 0, 0);
      }
      refresh();
    });
    observer.observe(canvas);
    document.addEventListener("visibilitychange", refresh);
    reduced.addEventListener("change", refresh);
    const theme = new MutationObserver(recolor);
    theme.observe(document.documentElement, { attributes:true, attributeFilter:["data-theme"] });
    const themeMode = matchMedia("(prefers-color-scheme: light)");
    themeMode.addEventListener("change", recolor);
    return () => {
      cancel();
      redraw.current = () => {};
      observer.disconnect();
      theme.disconnect();
      themeMode.removeEventListener("change", recolor);
      document.removeEventListener("visibilitychange", refresh);
      reduced.removeEventListener("change", refresh);
    };
  }, [large]);
  return <canvas className="traffic-spectrum" ref={ref} aria-hidden="true" />;
}

export function ConnectionOrb({ phase, large, points, label, disabled, onPress, switching, choose }: SpectrumProps & {
  label: string;
  disabled: boolean;
  onPress: () => void;
  switching: boolean;
  choose: boolean;
}) {
  const icon = choose ? "add" : switching ? "switch" : "power";
  return (
    <div className={large ? "power-stage hero" : "power-stage mini"} data-phase={phase}>
      <Spectrum phase={phase} large={large} points={points} />
      <button type="button" className="connection-orb" data-icon={icon} aria-label={label}
        disabled={disabled} onClick={onPress}>
        <Power className="orb-power" strokeWidth={large ? 1.65 : 2} aria-hidden="true" />
        <ArrowLeftRight className="orb-switch" strokeWidth={large ? 1.65 : 2} aria-hidden="true" />
        <ListPlus className="orb-add" strokeWidth={large ? 1.65 : 2} aria-hidden="true" />
      </button>
    </div>
  );
}

export function TransferRates({ down, up, totals }: Pick<TrafficPoint, "up" | "down"> & { totals?: [string, string] }) {
  return <div className="home-rates" aria-label="Скорость передачи данных">
    {([["Получение", ArrowDown, down], ["Отправка", ArrowUp, up]] as const).map(([label, Icon, rate], i) =>
      <div key={label} className="home-rate" role="group" aria-label={label} aria-description={totals ? label + " за сеанс " + totals[i] : label}>
        <Icon size={16} aria-hidden="true" />
        <strong>{formatBytes(rate)}<small> в сек</small></strong>
      </div>
    )}
  </div>;
}

export function ProfileStrip({ open, onToggle, name, detail, latency, protocol }: {
  open: boolean; onToggle: () => void; name: string; detail?: string;
  latency?: number | null; protocol?: ReactNode;
}) {
  const start = useRef<{ x: number; y: number } | null>(null);
  const swiped = useRef(false);
  return (
    <button type="button" className="profile-strip" aria-label="Профили"
      aria-expanded={open} aria-controls="profile-drawer"
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0) return;
        swiped.current = false;
        start.current = { x: e.clientX, y: e.clientY };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerCancel={() => { start.current = null; }}
      onPointerUp={e => {
        if (!e.isPrimary || e.button !== 0) return;
        const from = start.current;
        start.current = null;
        if (!from) return;
        const dx = Math.abs(e.clientX - from.x);
        const dy = e.clientY - from.y;
        swiped.current = Math.max(dx, Math.abs(dy)) >= 12;
        if (swiped.current && Math.abs(dy) > dx && (dy > 0) === open) onToggle();
      }}
      onClick={e => {
        // A mouse drag emits an extra click, a touchscreen swipe may not.
        if (!swiped.current || e.detail === 0) onToggle();
      }}>
      <Server size={20} aria-hidden="true" />
      <span className="strip-server">
        <small>{open ? "Вернуться к подключению" : detail || "Профили"}</small>
        <strong>{name}</strong>
      </span>
      {protocol && <span className="strip-protocol">{protocol}</span>}
      {latency != null && <span className="strip-delay"><Activity size={13} />{latency} мс</span>}
    </button>
  );
}
