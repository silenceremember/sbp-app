import { ServerChevron } from "./ServerChevron";
import { useEffect, useRef, useState } from "react";
import {
  ClipboardPaste,
  FileImage,
  Plus,
  ScanQrCode,
  Link2,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { errorText, protocols } from "./api";
export function ConfigurationMenu({
  disabled,
  onCreate,
  onImport,
  onError,
  onSubscription,
}: {
  onSubscription: (kind: "sbp" | "external") => void;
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
    const handler = (e: KeyboardEvent) => {
      if (disabled || busy || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (
        (e.target as HTMLElement)?.closest(
          'input,textarea,select,[contenteditable="true"]',
        )
      )
        return;
      const key = e.key.toLowerCase();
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
          }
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
          {busy ? "Чтение…" : "Добавить"}
          <ServerChevron />
        </summary>
        <div className="configuration-options">
          <button
            onClick={() => {
              if (menu.current) menu.current.open = false;
              onSubscription("sbp");
            }}
          >
            <Link2 size={15} />
            Добавить SBP
          </button>
          <button
            onClick={() => {
              if (menu.current) menu.current.open = false;
              onSubscription("external");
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
            <Plus size={15} />
            Ссылки / файл<kbd>Ctrl I</kbd>
          </button>
          <button onClick={() => void read("read_clipboard")}>
            <ClipboardPaste size={15} />
            Из буфера обмена<kbd>Ctrl V</kbd>
          </button>
          <button onClick={() => void read("scan_qr_screen")}>
            <ScanQrCode size={15} />
            QR на экране<kbd>Ctrl S</kbd>
          </button>
          <button
            onClick={() => {
              if (menu.current) menu.current.open = false;
              file.current?.click();
            }}
          >
            <FileImage size={15} />
            QR из изображения
          </button>
          <div className="protocol-options">
            {protocols.map(([key, label]) => (
              <button key={key} onClick={() => create(key)}>
                {label}
              </button>
            ))}
          </div>
          <button onClick={() => create("custom")}>Custom config</button>
          <button onClick={() => create("policy")}>Policy Group</button>
          <button onClick={() => create("chain")}>Proxy Chain</button>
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
