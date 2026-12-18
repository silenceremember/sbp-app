import { ServerChevron } from "./ServerChevron";
import { ScrollPane } from "./OverlayScrollbar";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AmneziaQr, maxQrParts, QrError, type QrProgress } from "./amneziaQr";
import { useDialogFocus } from "./useDialogFocus";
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
  X,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { errorText, isAndroid, protocols } from "./api";

export const customProfiles = [
  ["custom", "Конфигурация JSON", FileCode2, "Custom config"],
  ["policy", "Группа с автовыбором", GitFork, "Policy Group"],
  ["chain", "Цепочка прокси", Route, "Proxy Chain"],
] as const;

function imageData(image: File): Promise<string> {
  if (image.size > 18 * 1024 * 1024) return Promise.reject("image_too_large");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = reader.onabort = () => reject("invalid_image");
    reader.readAsDataURL(image);
  });
}

export function ConfigurationMenu({
  disabled,
  onCreate,
  onImport,
  onError,
  onSubscription,
}: {
  onSubscription: () => void;
  disabled: boolean;
  onCreate: (p: string) => void;
  onImport: (s: string) => void;
  onError: (s: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null),
    file = useRef<HTMLInputElement>(null);
  const [qr] = useState(() => new AmneziaQr());
  const [progress, setProgress] = useState<QrProgress | null>(null);
  const [scanError, setScanError] = useState("");
  const sequence = useRef(0);
  const cancel = () => {
    sequence.current++;
    qr.reset();
    setProgress(null);
    setBusy(false);
    setScanError("");
  };
  const dialog = useDialogFocus(!!progress, cancel);
  useEffect(() => () => { sequence.current++; qr.reset(); }, [qr]);
  useEffect(() => {
    if (!progress || busy) return;
    const timer = window.setTimeout(cancel, 120_000);
    return () => window.clearTimeout(timer);
  }, [progress, busy]);
  async function read(command: "read_clipboard" | "scan_qr_screen" | File[]) {
    if (busy || disabled) return;
    const request = ++sequence.current;
    setBusy(true);
    setScanError("");
    if (menu.current) menu.current.open = false;
    try {
      if (command === "read_clipboard") {
        const text = await invoke<string>(command);
        if (sequence.current === request) onImport(text);
        return;
      }
      const codes: string[] = [];
      if (command === "scan_qr_screen") {
        codes.push(...await invoke<string[]>(command));
      } else {
        if (command.length > maxQrParts) throw new QrError("Выберите не более " + maxQrParts + " изображений.");
        for (const image of command) {
          const data = await imageData(image);
          if (sequence.current !== request) return;
          codes.push(...await invoke<string[]>("scan_qr_image", { data }));
          if (sequence.current !== request) return;
        }
      }
      if (sequence.current !== request) return;
      const result = qr.read(codes);
      if ("text" in result) {
        setProgress(null);
        onImport(result.text);
      } else {
        if (progress?.received === result.received) setScanError("Эта часть уже добавлена.");
        setProgress(result);
      }
    } catch (e) {
      if (sequence.current !== request) return;
      const code = e instanceof Error ? e.message : String(e);
      const message = errorText(code);
      if (e instanceof QrError) {
        cancel();
        onError(e.message);
      } else {
        const report = progress ? setScanError : onError;
        report(message === code ? "Не удалось прочитать данные для импорта." : message);
      }
    } finally {
      if (sequence.current === request) setBusy(false);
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
            <button
              onClick={() => {
                if (menu.current) menu.current.open = false;
                onImport("");
              }}
            >
              <FileUp size={15} />
              Ссылки или файл<kbd>Ctrl I</kbd>
            </button>
            <button onClick={() => void read("read_clipboard")}>
              <ClipboardPaste size={15} />
              Из буфера обмена{!isAndroid && <kbd>Ctrl V</kbd>}
            </button>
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
        multiple
        accept="image/png,image/jpeg,image/webp,image/bmp"
        onChange={(e) => {
          const images = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (images.length) void read(images);
        }}
      />
      {progress && createPortal(
        <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) cancel(); }}>
          <section ref={dialog} className="modal subscription-dialog ui-compact-form"
            role="dialog" aria-modal="true" aria-label="Части QR-кода"
            onKeyDown={(e) => {
              if (!e.ctrlKey && !e.metaKey) return;
              e.stopPropagation();
              if (!isAndroid && e.code === "KeyS") {
                e.preventDefault();
                void read("scan_qr_screen");
              }
            }}>
            <div className="subscription-add-heading">
              <h2>Части QR-кода</h2>
              <button type="button" className="icon-button" aria-label="Отмена" onClick={cancel}>
                <X size={15} />
              </button>
            </div>
            <p className="editor-note" role="status">
              Считано {progress.received} из {progress.total}. Отсканируйте часть {progress.next} или выберите остальные изображения.
            </p>
            {scanError && <p className="editor-note" role="alert">{scanError}</p>}
            <div className="subscription-add-actions">
              {!isAndroid && <button className="button primary" disabled={busy || disabled}
                onClick={() => void read("scan_qr_screen")}>
                <ScanQrCode size={14} />QR на экране
              </button>}
              <button className="button" disabled={busy || disabled} onClick={() => file.current?.click()}>
                <FileImage size={14} />QR из изображения
              </button>
            </div>
          </section>
        </div>,
        menu.current?.closest(".app") ?? document.body,
      )}
    </>
  );
}
