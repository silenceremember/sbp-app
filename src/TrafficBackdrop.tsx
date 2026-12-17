import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Runtime } from "./api";
import { formatBytes } from "./trafficSize";

type Counter = { at: number; sent: number; received: number; active: boolean; profile?: string | null };
export type TrafficPoint = { at: number; down: number; up: number };
const WINDOW_MS = 120_000;
const BLEND_MS = 4200;
export function trafficRate(
  previous: Counter | null,
  current: Counter,
): TrafficPoint {
  const seconds = previous ? (current.at - previous.at) / 1000 : 0;
  const valid =
    previous &&
    previous.active &&
    previous.profile === current.profile &&
    current.active &&
    seconds > 0 &&
    current.sent >= previous.sent &&
    current.received >= previous.received;
  return {
    at: current.at,
    down: valid ? (current.received - previous.received) / seconds : 0,
    up: valid ? (current.sent - previous.sent) / seconds : 0,
  };
}
export function useTrafficHistory(runtime: Runtime) {
  const previous = useRef<Counter | null>(null);
  const [points, setPoints] = useState<TrafficPoint[]>([]);
  useEffect(() => {
    const current = {
      at: performance.now(),
      sent: runtime.sent,
      received: runtime.received,
      active: runtime.session_active && runtime.state === 'connected',
      profile: runtime.profile_id,
    };
    const point = trafficRate(previous.current, current);
    previous.current = current;
    setPoints((old) => {
      // Include the last sample before the blend window to avoid a dip on
      // the left each time a reading rolls out of the viewport.
      const start = current.at - WINDOW_MS - BLEND_MS;
      const kept = old.filter((_, i) => i === old.length - 1 || old[i + 1].at >= start);
      return [...kept, point].slice(-256);
    });
  }, [runtime]);
  return points;
}
function rate(value: number) {
  return formatBytes(value) + " в секунду";
}
// A fixed logarithmic scale lets small uploads and large downloads share an
// unlabelled backdrop. The numeric counters always use measured rates.
const KNEE = 8 * 1024;
const CEILING = 128 * 1024 * 1024;
const RANGE = Math.log1p(CEILING / KNEE);
type Knot = { at: number; level: number; slope: number };

export function trafficCurve(points: TrafficPoint[], key: "down" | "up"): Knot[] {
  // A new reading adds a smooth step *after* its own timestamp. Overlapping
  // steps blend short bursts without moving any previously drawn samples.
  const steps: { at: number; target: number; delta: number }[] = [];
  let previous = 0;
  for (const point of points) {
    const target = Math.min(1, Math.log1p(point[key] / KNEE) / RANGE);
    if (target !== previous) {
      steps.push({ at: point.at, target, delta: target - previous });
      previous = target;
    }
  }
  // Between any two boundaries the sum is itself cubic. A value and tangent
  // at each boundary describe it exactly, even with irregular polling.
  const boundaries = new Set(steps.flatMap(({ at }) => [at, at + BLEND_MS]));
  let start = 0;
  return [...boundaries].sort((a, b) => a - b).map((at) => {
    while (start < steps.length && steps[start].at + BLEND_MS <= at) start++;
    let level = steps[start - 1]?.target ?? 0;
    let slope = 0;
    for (let i = start; i < steps.length && steps[i].at <= at; i++) {
      const t = (at - steps[i].at) / BLEND_MS;
      level += steps[i].delta * t * t * (3 - 2 * t);
      slope += steps[i].delta * 6 * t * (1 - t) / BLEND_MS;
    }
    return { at, level, slope };
  });
}

function traceCurve(knots: Knot[], anchor: number, width: number, height: number) {
  const x = (time: number) => width * (1 + (time - anchor) / WINDOW_MS);
  // Tall compact windows would otherwise stretch short bursts into needles.
  const amplitude = Math.min(width, height) * 0.88;
  const y = (level: number) => height + 1 - level * amplitude;
  const line = new Path2D();
  line.moveTo(x(knots[0].at), y(0));
  for (let i = 1; i < knots.length; i++) {
    const a = knots[i - 1];
    const b = knots[i];
    const third = (b.at - a.at) / 3;
    line.bezierCurveTo(
      x(a.at + third), y(a.level + a.slope * third),
      x(b.at - third), y(b.level - b.slope * third),
      x(b.at), y(b.level),
    );
  }
  const end = knots[knots.length - 1];
  line.lineTo(width * 2, y(end.level));
  const area = new Path2D(line);
  area.lineTo(width * 2, y(0));
  area.closePath();
  return { line, area };
}

export function TrafficBackdrop({ points }: { points: TrafficPoint[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef(points);
  const redraw = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    latest.current = points;
    redraw.current();
  }, [points]);

  useLayoutEffect(() => {
    const element = canvas.current!;
    const context = element.getContext("2d");
    if (!context) return;
    let width = 0, height = 0, frame = 0;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const refresh = () => {
      cancelAnimationFrame(frame);
      if (!width || !height || document.hidden) return;
      context.setTransform(element.width / width, 0, 0, element.height / height, 0, 0);
      const history = latest.current;
      const anchor = history.at(-1)?.at ?? 0;
      const styles = getComputedStyle(element);
      const layers = (["down", "up"] as const).flatMap((key) => {
        const knots = trafficCurve(history, key);
        if (!knots.length) return [];
        const color = styles.getPropertyValue("--traffic-" + key).trim();
        const gradient = context.createLinearGradient(0, 0, 0, height);
        gradient.addColorStop(0, color);
        gradient.addColorStop(1, "transparent");
        return [{ ...traceCurve(knots, anchor, width, height), color, gradient }];
      });

      // Geometry and colors are cached per sample and viewport size.
      // Animation frames only have to shift the existing paths.
      let lastPaint = -Infinity;
      const draw = (now: number) => {
        if (layers.length && !reduced.matches && now - anchor < WINDOW_MS)
          frame = requestAnimationFrame(draw);
        if (now - lastPaint < 32) return;
        lastPaint = now;
        context.clearRect(0, 0, width, height);
        if (!layers.length || now - anchor >= WINDOW_MS) return;
        const elapsed = reduced.matches ? 0 : Math.max(0, now - anchor);
        context.save();
        context.translate(-width * elapsed / WINDOW_MS, 0);
        for (const { line, area, color, gradient } of layers) {
          context.fillStyle = gradient;
          context.globalAlpha = 0.06;
          context.fill(area);
          context.strokeStyle = color;
          context.globalAlpha = 0.13;
          context.stroke(line);
        }
        context.restore();
      };
      draw(performance.now());
    };

    // Resizing clears the bitmap. Repaint before the same browser frame.
    const resize = new ResizeObserver(([entry]) => {
      width = entry.contentRect.width;
      height = entry.contentRect.height;
      const ratio = Math.min(devicePixelRatio || 1, 2);
      const pixelsWide = Math.round(width * ratio);
      const pixelsHigh = Math.round(height * ratio);
      if (element.width !== pixelsWide) element.width = pixelsWide;
      if (element.height !== pixelsHigh) element.height = pixelsHigh;
      refresh();
    });
    redraw.current = refresh;
    resize.observe(element);
    element.addEventListener("contextrestored", refresh);
    reduced.addEventListener("change", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      redraw.current = () => {};
      cancelAnimationFrame(frame);
      resize.disconnect();
      element.removeEventListener("contextrestored", refresh);
      reduced.removeEventListener("change", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  const current = points[points.length - 1];
  return (
    <div
      className="traffic-backdrop"
      role="img"
      aria-label={`Трафик за 2 минуты: входящий ${rate(current?.down ?? 0)}, исходящий ${rate(current?.up ?? 0)}`}
    >
      <canvas ref={canvas} aria-hidden="true" />
    </div>
  );
}
