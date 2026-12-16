import { Info } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject, type SyntheticEvent } from "react";

// Descriptions are readable without a mouse and never spawn a floating layer.
export function SettingHint({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <span
      className="setting-description"
      id={id}
      onClick={event => {
        // Selecting explanatory text inside a label must not toggle the field.
        event.preventDefault();
        event.stopPropagation();
      }}
    >{children}</span>
  );
}

const descriptions: Record<string, string> = {
  "MTU": "Размер пакета в байтах, от 1280 до 9000. Начните с 1280.",
  "Сетевой стек": "В режиме Mixed система обрабатывает TCP, а gVisor отвечает за UDP.",
  "DNS для прямых подключений": "Ищет адреса сайтов, для которых выбран прямой маршрут.",
  "Отключить DNS-кэш": "Каждый раз запрашивать адрес заново. Сайты могут открываться медленнее.",
  "Таймаут теста скорости, с": "Сколько секунд ждать результата для одного профиля.",
  "Тема": "Системная тема меняется вместе с оформлением устройства.",
  "Разрешение имён": "Отправлять DNS-запросы через профиль, напрямую или по настройкам движка.",
  "Логин LAN-прокси": "Имя для подключения с другого устройства. Двоеточие использовать нельзя.",
  "Пароль LAN-прокси": "Этот пароль понадобится на каждом устройстве, подключённом к прокси.",
};

export function SettingLabel({ children, hint }: { children: ReactNode; hint?: ReactNode }) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  if (typeof children === "string") hint ??= descriptions[children];
  return (
    <>
      <span className="setting-label">
        <span>{children}</span>
        {hint && (
          <span
            className="setting-info"
            role="button"
            tabIndex={0}
            aria-label="Справка"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              setExpanded(open => !open);
            }}
            onKeyDown={event => {
              if (event.key === "Escape") setExpanded(false);
              else if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) setExpanded(open => !open);
              }
            }}
          ><Info size={14} aria-hidden="true" /></span>
        )}
      </span>
      {hint && <SettingHint id={id}>{hint}</SettingHint>}
    </>
  );
}

// The active row is shared with the keyboard, native form controls, and
// search. Read the rendered description so conditional wording stays current.
export function useSettingsHelp(panel: RefObject<HTMLElement | null>, tab: string) {
  const active = useRef<HTMLElement | null>(null);
  const rows = ".settings-section > :is(.setting-row, label), .routing-heading, .settings-action:has(> .setting-label)";
  const [help, setHelp] = useState<{ name: string; text: string } | null>(null);
  const select = (row: HTMLElement | null) => {
    const name = row?.querySelector(":scope > .setting-label > span")?.textContent?.trim();
    const text = row?.querySelector(":scope > .setting-description")?.textContent?.trim();
    if (active.current !== row) {
      active.current?.removeAttribute("data-help-selected");
      active.current = row;
      if (text) row?.setAttribute("data-help-selected", "");
    }
    if (name && text) {
      if (name !== help?.name || text !== help?.text) setHelp({ name, text });
    } else if (help) setHelp(null);
  };
  useLayoutEffect(() => {
    active.current?.removeAttribute("data-help-selected");
    active.current = null;
  }, [tab]);
  useLayoutEffect(() => {
    const root = panel.current;
    if (!root) return;
    if (active.current && root.contains(active.current)) select(active.current);
    else select(root.querySelector<HTMLElement>(`:is(${rows}):has(> .setting-description)`));
  });
  const activate = (event: SyntheticEvent) => {
    if (!(event.target instanceof Element) || event.target.closest(".modal")) return;
    const target = event.target;
    const row = target.closest<HTMLElement>(rows)
      ?? target.closest(".routing-rules")?.querySelector<HTMLElement>(".routing-heading")
      ?? target.closest(".uwp-tools, .uwp-list")?.parentElement?.querySelector<HTMLElement>(".uwp-heading")
      ?? target.closest(".proxy-import")?.previousElementSibling;
    if (row instanceof HTMLElement && row.querySelector(":scope > .setting-description")) select(row);
  };
  return { help, activate };
}
