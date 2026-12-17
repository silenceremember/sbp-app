import { useLayoutEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import {
  currentMonitor, getCurrentWindow, PhysicalPosition, PhysicalSize,
} from "@tauri-apps/api/window";

const storageKey = "sbp.desktop.layout";
export const narrowViewport = "(max-width: 700px)";
const desktop = !/Android|iPhone|iPad/i.test(navigator.userAgent);
type Bounds = { x: number; y: number; width: number; height: number };
type Frame = Bounds & { scale: number; maximized: boolean };

// Coordinates are physical screen pixels. The two layouts use logical sizes.
export function fitFrame(area: Bounds, frame: Bounds) {
  const width = Math.min(area.width, Math.round(frame.width));
  const height = Math.min(area.height, Math.round(frame.height));
  return {
    x: Math.max(area.x, Math.min(Math.round(frame.x), area.x + area.width - width)),
    y: Math.max(area.y, Math.min(Math.round(frame.y), area.y + area.height - height)),
    width, height,
  };
}

export function layoutFrame(area: Bounds, scale: number, previous: Frame, compact: boolean) {
  const width = compact ? 420 * scale : previous.width * scale / previous.scale;
  const height = compact ? 800 * scale : previous.height * scale / previous.scale;
  return fitFrame(area, {
    x: previous.x + (previous.width - width) / 2,
    y: previous.y + (previous.height - height) / 2,
    width, height,
  });
}

function savedCompact() {
  try { return desktop && localStorage.getItem(storageKey) === "compact"; }
  catch { return false; }
}

type Mode = "regular" | "compact" | "automatic";

function rememberLayout(compact: boolean) {
  try { localStorage.setItem(storageKey, compact ? "compact" : "regular"); } catch {}
}

export function useDesktopLayout(onError: (message: string) => void) {
  const [mode, setMode] = useState<Mode>(() => savedCompact() ? "compact" :
    desktop && window.matchMedia(narrowViewport).matches ? "automatic" : "regular");
  const [resizing, setResizing] = useState(false);
  const regular = useRef<Frame | null>(null);
  const applied = useRef(false);
  const pending = useRef<boolean | null>(null);

  // A manual choice lasts until the user drags across the layout boundary.
  // Native frame changes are initiated only by the explicit button.
  useLayoutEffect(() => {
    if (!desktop) return;
    const media = window.matchMedia(narrowViewport);
    const update = () => {
      if (pending.current !== null) {
        if (media.matches === pending.current) setMode(media.matches ? "compact" : "regular");
        return;
      }
      if (!media.matches) {
        regular.current = null;
        if (savedCompact()) rememberLayout(false);
      }
      // WebView2 can deliver the size notification after setSize resolves.
      if (media.matches) setMode(current => current === "compact" ? current : "automatic");
      else setMode("regular");
    };
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  async function resize(next: boolean) {
    const win = getCurrentWindow();
    const maximized = await win.isMaximized();
    if (maximized) await win.unmaximize();
    const [position, size, scale, monitor] = await Promise.all([
      win.outerPosition(), win.innerSize(), win.scaleFactor(), currentMonitor(),
    ]);
    const current = { ...position, ...size, scale, maximized };
    if (next) regular.current = current;
    const original = regular.current ?? current;
    const area = monitor?.workArea;
    const bounds = area ? { ...area.position, ...area.size } : {
      x: position.x, y: position.y,
      width: screen.availWidth * scale, height: screen.availHeight * scale,
    };
    const target = layoutFrame(bounds, scale, original, next);
    await win.setSize(new PhysicalSize(target.width, target.height));
    setMode(next ? "compact" : "regular");
    rememberLayout(next);
    await win.setPosition(new PhysicalPosition(target.x, target.y));
    if (!next && original.maximized) await win.maximize();
  }

  function change(next: boolean) {
    if (!desktop || pending.current !== null) return;
    if (!next && mode === "automatic") {
      setMode("regular");
      return;
    }
    if (!isTauri()) {
      setMode(next ? "compact" : "regular");
      rememberLayout(next);
      return;
    }
    pending.current = next;
    setResizing(true);
    void resize(next).catch(() => {
      const narrow = window.matchMedia(narrowViewport).matches;
      setMode(narrow ? "automatic" : "regular");
      if (!narrow && savedCompact()) rememberLayout(false);
      onError("Не удалось изменить размер окна. Можно изменить его вручную.");
    }).finally(() => {
      pending.current = null;
      setResizing(false);
    });
  }

  useLayoutEffect(() => {
    if (applied.current) return;
    applied.current = true;
    if (mode === "compact") change(true);
  }, []);

  return {
    compact: mode !== "regular",
    automatic: mode === "automatic",
    resizing,
    change,
  };
}
