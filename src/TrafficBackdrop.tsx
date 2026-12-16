import { useEffect, useRef, useState } from "react";
import type { Runtime } from "./api";

type Counter = { at: number; sent: number; received: number; active: boolean; profile?: string | null };
export type TrafficPoint = { at: number; down: number; up: number };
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
    setPoints((old) =>
      [...old.filter((p) => p.at >= current.at - 120000), point].slice(-240),
    );
  }, [runtime]);
  return points;
}
function rate(value: number) {
  if (value >= 1048576) return `${(value / 1048576).toFixed(1)} МБ в секунду`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} КБ в секунду`;
  return `${Math.round(value)} Б в секунду`;
}
export function TrafficBackdrop({ points }: { points: TrafficPoint[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef(points);
  latest.current = points;
  useEffect(() => {
    const element = canvas.current!;
    const context = element.getContext("2d");
    if (!context) return;
    let width = 0,
      height = 0,
      frame = 0,
      lastFrame = 0,
      scale = 1024;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    function paint(now: number) {
      if (!width || !height) return;
      const history = latest.current;
      const right = reduced.matches ? (history[history.length - 1]?.at ?? now) : now;
      const visible = history.filter((p) => p.at >= right - 120000);
      const peak = Math.max(1024, ...visible.flatMap((p) => [p.down, p.up]));
      const target = 2 ** Math.ceil(Math.log2(peak));
      scale += (target - scale) * (reduced.matches ? 1 : 0.15);
      context!.clearRect(0, 0, width, height);
      const styles = getComputedStyle(element);
      context!.strokeStyle = styles.getPropertyValue("--border");
      context!.globalAlpha = 0.07;
      context!.lineWidth = 1;
      for (let i = 1; i < 4; i++) {
        const y = Math.round((height * i) / 4) + 0.5;
        context!.beginPath();
        context!.moveTo(0, y);
        context!.lineTo(width, y);
        context!.stroke();
      }
      for (const [key, color] of [
        ["down", "--traffic-down"],
        ["up", "--traffic-up"],
      ] as const) {
        if (!visible.length) continue;
        const coordinates = visible.map((p) => [
          Math.max(0, width * (1 - (right - p.at) / 120000)),
          height - 2 - Math.min(1, p[key] / scale) * Math.max(0, height - 14),
        ]);
        context!.beginPath();
        context!.moveTo(coordinates[0][0], height);
        for (const [x, y] of coordinates) context!.lineTo(x, y);
        context!.lineTo(width, coordinates[coordinates.length - 1][1]);
        context!.lineTo(width, height);
        context!.closePath();
        const gradient = context!.createLinearGradient(0, 0, 0, height);
        const colorValue = styles.getPropertyValue(color).trim();
        gradient.addColorStop(0, colorValue);
        gradient.addColorStop(1, "transparent");
        context!.fillStyle = gradient;
        context!.globalAlpha = 0.035;
        context!.fill();
        context!.beginPath();
        coordinates.forEach(([x, y], i) =>
          i ? context!.lineTo(x, y) : context!.moveTo(x, y),
        );
        context!.lineTo(width, coordinates[coordinates.length - 1][1]);
        context!.strokeStyle = colorValue;
        context!.globalAlpha = 0.1;
        context!.lineWidth = 1;
        context!.stroke();
      }
      context!.globalAlpha = 1;
    }
    // Resizing a canvas clears its bitmap: repaint in the same observer callback.
    // History and scale belong to this mounted component, not to its dimensions.
    const resize = new ResizeObserver(([entry]) => {
      width = entry.contentRect.width;
      height = entry.contentRect.height;
      const pixelRatio = Math.min(devicePixelRatio || 1, 2);
      const pixelsWide = Math.round(width * pixelRatio);
      const pixelsHigh = Math.round(height * pixelRatio);
      if (element.width !== pixelsWide) element.width = pixelsWide;
      if (element.height !== pixelsHigh) element.height = pixelsHigh;
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      paint(performance.now());
    });
    resize.observe(element);
    function draw(now: number) {
      frame = requestAnimationFrame(draw);
      if (document.hidden || now - lastFrame < (reduced.matches ? 1000 : 33))
        return;
      lastFrame = now;
      paint(now);
    }
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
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
