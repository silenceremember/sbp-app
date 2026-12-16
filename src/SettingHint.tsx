import { Info } from "lucide-react";
import { createPortal } from "react-dom";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

export function SettingHint({ children }: { children: ReactNode }) {
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 8, top: 8 });
  useLayoutEffect(() => {
    if (!open || !anchor.current || !tip.current) return;
    const a = anchor.current.getBoundingClientRect(),
      t = tip.current.getBoundingClientRect();
    setPosition({
      left: Math.max(8, Math.min(a.left, innerWidth - t.width - 8)),
      top:
        a.top >= t.height + 16
          ? a.top - t.height - 6
          : Math.min(a.bottom + 6, innerHeight - t.height - 8),
    });
  }, [open, children]);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    const outside = (e: PointerEvent) => {
      if (!anchor.current?.contains(e.target as Node)) close();
    };
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", close);
    document.addEventListener("scroll", close, true);
    document.addEventListener("pointerdown", outside);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", close);
      document.removeEventListener("scroll", close, true);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open]);
  return (
    <>
      {/* A native button inside a label would become its associated control.
          Keep the setting input associated and provide keyboard activation. */}
      <span
        ref={anchor}
        role="button"
        tabIndex={0}
        className="setting-hint"
        aria-label="Справка"
        aria-describedby={open ? id : undefined}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => {
          if (document.activeElement !== anchor.current) setOpen(false);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            setOpen(true);
          }
        }}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
      >
        <Info size={13} aria-hidden="true" />
      </span>
      {open &&
        createPortal(
          <span
            id={id}
            role="tooltip"
            ref={tip}
            className="setting-tooltip"
            style={position}
          >
            {children}
          </span>,
          document.body,
        )}
    </>
  );
}

const fieldHints: Record<string, string> = {
  "MTU": "Максимальный размер пакета в байтах. Допустимы значения от 1280 до 9000.",
  "Сетевой стек": "Определяет, как VPN обрабатывает пакеты. Если соединение работает стабильно, оставьте текущее значение.",
  "Уровень журнала": "Отладка показывает подробности работы движка. Для повседневной работы достаточно предупреждений и ошибок.",
  "DNS для прямых подключений": "Сервер, к которому приложение обращается за адресами сайтов при подключении напрямую.",
  "Отключить DNS-кэш": "Запрашивать адреса заново, даже если ответ уже получен. Это может замедлить открытие сайтов.",
  "Таймаут теста скорости, с": "Сколько секунд ждать результата проверки одного профиля.",
};

export function SettingLabel({
  children,
  hint,
}: {
  children: ReactNode;
  hint?: ReactNode;
}) {
  if (typeof children === "string") hint ??= fieldHints[children];
  const words =
    typeof children === "string" && hint ? children.trim().split(/\s+/) : null;
  const tail = words?.pop();
  return (
    <span className="setting-label">
      <span>
        {words ? (
          <>
            {words.length ? `${words.join(" ")} ` : ""}
            <span className="setting-label-tail">
              {tail}
              <SettingHint>{hint}</SettingHint>
            </span>
          </>
        ) : (
          <>
            {children}
            {hint && <SettingHint>{hint}</SettingHint>}
          </>
        )}
      </span>
    </span>
  );
}
