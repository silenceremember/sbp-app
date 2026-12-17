import { ServerChevron } from "./ServerChevron";
import { ScrollPane } from "./OverlayScrollbar";
import { useEffect, useRef, useState } from "react";
import {
  ClipboardPaste,
  FileCode2,
  FileImage,
  FileUp,
  GitFork,
  Plus,
  Route,
  ScanQrCode,
  Link2,
  MonitorSmartphone,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { errorText, isAndroid, protocols } from "./api";

export const customProfiles = [
  ["custom", "Конфигурация JSON", FileCode2, "Custom config"],
  ["policy", "Группа с автовыбором", GitFork, "Policy Group"],
  ["chain", "Цепочка прокси", Route, "Proxy Chain"],
] as const;

export function ConfigurationMenu({
  disabled,
  onCreate,
  onImport,
  onError,
  onSubscription,
  onPremium,
}: {
  onSubscription: () => void;
  onPremium?: () => void;
  disabled: boolean;
  onCreate: (p: string) => void;
  onImport: (s: string) => void;
  onError: (s: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null),
    file = useRef<HTMLInputElement>(null);
  async function read(
    command: "read_clipboard" | "scan_qr_screen",
    data?: string,
  ) {
    if (busy || disabled) return;
    setBusy(true);
    if (menu.current) menu.current.open = false;
    try {
      if (data !== undefined) {
        const result = await invoke<string[]>("scan_qr_image", { data });
        onImport(result.join("\n"));
      } else if (command === "read_clipboard") {
        onImport(await invoke<string>(command));
      } else {
        const result = await invoke<string[]>(command);
        onImport(result.join("\n"));
      }
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (disabled && menu.current) menu.current.open = false;
  }, [disabled]);
  useEffect(() => {
    if (isAndroid) return;
    const handler = (e: KeyboardEvent) => {
      if (disabled || busy || e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (
        (e.target as HTMLElement)?.closest(
          'input,textarea,select,[contenteditable="true"]',
        )
      )
        return;
      const key = e.code === "KeyV" ? "v" : e.code === "KeyS" ? "s" : e.key.toLowerCase();
      if (key === "v" || key === "s") {
        e.preventDefault();
        void read(key === "v" ? "read_clipboard" : "scan_qr_screen");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [disabled, busy, onImport]);
  useEffect(() => {
    const close = (e: PointerEvent) => {
      if (menu.current && !menu.current.contains(e.target as Node))
        menu.current.open = false;
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, []);
  function create(protocol: string) {
    if (menu.current) menu.current.open = false;
    onCreate(protocol);
  }
  return (
    <>
      <details
        ref={menu}
        className="configuration-menu"
        onKeyDown={(e) => {
          if (e.key === "Escape" && menu.current?.open) {
            e.preventDefault();
            e.stopPropagation();
            menu.current.open = false;
            menu.current.querySelector("summary")?.focus();
            return;
          }
          if (disabled || busy || e.ctrlKey || e.metaKey || e.altKey) return;
          const el = e.currentTarget;
          const initial = el.open && /^[a-zа-яё0-9]$/i.test(e.key);
          if (!initial && !["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
          if (!el.open && e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          const target = e.target as HTMLElement;
          const grid = target.closest(".protocol-options");
          const horizontal = e.key === "ArrowRight" || e.key === "ArrowLeft";
          if (horizontal && !grid) return;
          e.preventDefault();
          e.stopPropagation();
          el.open = true;
          const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
          const index = buttons.findIndex((b) => b === target);
          if (initial) {
            const ordered = [...buttons.slice(index + 1), ...buttons.slice(0, index + 1)];
            ordered.find((button) => button.textContent?.trim().toLowerCase().startsWith(e.key.toLowerCase()))?.focus();
            return;
          }
          const next = e.key === "ArrowDown" || e.key === "ArrowRight";
          const step = next ? 1 : -1;
          let dest = index + step;
          if (e.key === "Home" || (index === -1 && next)) dest = 0;
          else if (e.key === "End" || index === -1) dest = buttons.length - 1;
          else if (grid) {
            // Stay in the visible column, then land on the adjacent full-width action.
            const neighbour = buttons[dest];
            const sameRow = grid.contains(neighbour) && neighbour.offsetTop === target.offsetTop;
            if (horizontal && !sameRow) return;
            if (!horizontal && sameRow) dest += step;
            else if (!horizontal && grid.contains(neighbour) && neighbour.offsetLeft !== target.offsetLeft
                && grid.contains(buttons[dest + step])) dest += step;
          }
          dest = (dest + buttons.length) % buttons.length;
          buttons[dest]?.focus();
        }}
        onBlur={(e) => {
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
        }}
      >
        <summary
          className="button"
          aria-disabled={disabled || busy}
          onClick={(e) => {
            if (disabled || busy) e.preventDefault();
          }}
        >
          <Plus size={16} />
          {busy ? "Чтение" : "Добавить"}
          <ServerChevron />
        </summary>
        <div className="configuration-options">
          <ScrollPane menu className="menu-scroll" label="Прокрутка меню добавления">
            <button
              onClick={() => {
                if (menu.current) menu.current.open = false;
                onSubscription();
              }}
            >
              <Link2 size={15} />
              Добавить подписку
            </button>
            {onPremium && (
              <button onClick={() => {
                if (menu.current) menu.current.open = false;
                onPremium();
              }}>
                <MonitorSmartphone size={15} />Amnezia Premium
              </button>
            )}
            <button
              onClick={() => {
                if (menu.current) menu.current.open = false;
                onImport("");
              }}
            >
              <FileUp size={15} />
              Ссылки или файл<kbd>Ctrl I</kbd>
            </button>
            {!isAndroid && <button onClick={() => void read("read_clipboard")}>
              <ClipboardPaste size={15} />
              Из буфера обмена<kbd>Ctrl V</kbd>
            </button>}
            {!isAndroid && <button onClick={() => void read("scan_qr_screen")}>
              <ScanQrCode size={15} />
              QR на экране<kbd>Ctrl S</kbd>
            </button>}
            <button
              onClick={() => {
                if (menu.current) menu.current.open = false;
                file.current?.click();
              }}
            >
              <FileImage size={15} />
              QR из изображения
            </button>
            <div className="protocol-options" role="group" aria-label="Протоколы">
              <span className="protocols-title">Добавить вручную</span>
              {protocols.map(([key, label]) => (
                <button key={key} onClick={() => create(key)}>
                  {label}
                </button>
              ))}
            </div>
            {customProfiles.map(([key,label,Icon,term]) => (
              <button key={key} onClick={() => create(key)} aria-description={term}>
                <Icon size={15} aria-hidden="true" />{label}
              </button>
            ))}
          </ScrollPane>
        </div>
      </details>
      <input
        ref={file}
        hidden
        type="file"
        accept="image/png,image/jpeg,image/webp,image/bmp"
        onChange={(e) => {
          const image = e.target.files?.[0];
          e.target.value = "";
          if (!image) return;
          if (image.size > 18 * 1024 * 1024) {
            onError("Изображение больше 18 МБ.");
            return;
          }
          const reader = new FileReader();
          reader.onload = () =>
            void read("scan_qr_screen", String(reader.result).split(",")[1]);
          reader.onerror = () => onError("Не удалось прочитать файл.");
          reader.readAsDataURL(image);
        }}
      />
    </>
  );
}
