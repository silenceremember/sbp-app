import { Import, LoaderCircle } from "lucide-react";
import { useJournal } from "./journal";
import { ToggleSwitch } from "./ToggleSwitch";
import { SettingLabel } from "./SettingHint";
import { useLayoutEffect, useRef, useState } from "react";
import { call, isAndroid, type NetworkSettings } from "./api";
import { mergeProxyExclusions } from "./proxyExclusions";
import { ServerSelect } from "./ServerSelect";

export function NetworkControls({
  section,
  value,
  change,
}: {
  section: string;
  value: NetworkSettings;
  change: (patch: Partial<NetworkSettings>) => void;
}) {
  const [importing, setImporting] = useState(false);
  const journal = useJournal();
  const [notice, setNotice] = useState("");
  const current = useRef<{ value: NetworkSettings; change: typeof change } | null>(null);
  useLayoutEffect(() => {
    current.current = section === "proxy" ? { value, change } : null;
    return () => { current.current = null; };
  }, [value, change, section]);
  async function importExclusions() {
    setImporting(true);
    setNotice("");
    try {
      const windows = await call<string>("windows_proxy_exclusions");
      const draft = current.current;
      if (!draft) return;
      const { patch, added, localAdded } = mergeProxyExclusions(draft.value, windows);
      if (draft.value.proxy_bypass !== patch.proxy_bypass || localAdded) draft.change(patch);
      const text = [
        added && `Добавлено исключений: ${added}`,
        localAdded && "Включены локальные имена",
      ].filter(Boolean).join(". ");
      setNotice(text || "Новых исключений нет");
    } catch (error) {
      journal.error(error);
    } finally {
      setImporting(false);
    }
  }
  const toggle = (key: keyof NetworkSettings, label: string, hint?: string) => (
    <label className="setting-row">
      <SettingLabel hint={hint}>{label}</SettingLabel>
      <ToggleSwitch
        aria-label={label}
        checked={Boolean(value[key])}
        onChange={(e) => change({ [key]: e.target.checked })}
      />
    </label>
  );
  const number = (
    key: keyof NetworkSettings,
    label: string,
    min: number,
    max: number,
    hint?: string,
  ) => (
    <label className="setting-row">
      <SettingLabel hint={hint}>{label}</SettingLabel>
      <input
        type="number"
        aria-label={label}
        required
        min={min}
        max={max}
        value={Number(value[key]) || ""}
        aria-invalid={Number(value[key]) < min || Number(value[key]) > max || undefined}
        onChange={(e) => change({ [key]: Number(e.target.value) })}
      />
    </label>
  );
  const text = (
    key: keyof NetworkSettings,
    label: string,
    hint?: string,
    placeholder?: string,
  ) => (
    <label className="setting-row">
      <SettingLabel hint={hint}>{label}</SettingLabel>
      <input
        aria-label={label}
        type={key === "lan_password" ? "password" : "text"}
        placeholder={placeholder}
        value={String(value[key])}
        onChange={(e) => change({ [key]: e.target.value })}
      />
    </label>
  );
  const select = (
    key: keyof NetworkSettings,
    label: string,
    options: string[][],
    hint?: string,
  ) => (
    <label className="setting-row">
      <SettingLabel hint={hint}>{label}</SettingLabel>
      <ServerSelect
        aria-label={label}
        value={String(value[key])}
        onChange={(e) => change({ [key]: e.target.value })}
      >
        {options.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </ServerSelect>
    </label>
  );
  return (
    <div
      className={`settings-section network-settings${section === "tests" ? " settings-general" : ""}`}
    >
      {section === "tun" && (
        <>
          {number("tun_mtu", "MTU", 1280, 9000)}
          {select("tun_stack", "Сетевой стек", [
            ["mixed", "Mixed"],
            ["system", "System"],
            ["gvisor", "gVisor"],
          ])}
          {toggle(
            "tun_auto_route",
            "Автоматические маршруты",
            "Если выключено, маршруты для TUN нужно настроить вручную.",
          )}
          {toggle(
            "tun_strict_route",
            "Строгая маршрутизация",
            "В Windows ограничивает обход TUN, включая DNS вне VPN.",
          )}
          {toggle(
            "tun_ipv6",
            "IPv6 в TUN",
            "Параметры интерфейса Windows применяются при следующем подключении VPN.",
          )}
        </>
      )}
      {section === "proxy" && (
        <>
          {toggle(
            "lan_enabled",
            "Прокси для локальной сети",
            "Отдельный порт для HTTP и SOCKS5 с авторизацией. Применяется при следующем подключении.",
          )}
          {value.lan_enabled && (
            <>
              {number(
                "lan_port",
                "Порт LAN-прокси",
                1024,
                65535,
                "На другом устройстве укажите локальный IPv4 этого компьютера и этот порт. Используйте в доверенной сети: авторизация прокси не шифрует соединение до компьютера. Доступ также зависит от брандмауэра Windows.",
              )}
              {text("lan_username", "Логин LAN-прокси")}
              {text("lan_password", "Пароль LAN-прокси")}
            </>
          )}
          <label>
            <SettingLabel hint="Введите адреса по одному на строку или через точку с запятой. Примеры: localhost, 127.*, *.example.org. Правила VPN задаются отдельно в разделе «Маршрутизация».">
              Исключения системного прокси
            </SettingLabel>
            <textarea
              aria-label="Исключения системного прокси"
              rows={5}
              spellCheck={false}
              placeholder={"localhost\n127.*\n*.example.org"}
              value={value.proxy_bypass.replace(/;/g, "\n")}
              onChange={(e) =>
                change({ proxy_bypass: e.target.value.replace(/\r?\n/g, ";") })
              }
            />
          </label>
          {/Windows/i.test(navigator.userAgent) && (
            <div className="proxy-import">
              <button type="button" className="button" disabled={importing} onClick={importExclusions}>
                {importing ? <LoaderCircle className="spin" size={14} /> : <Import size={14} />}
                {importing ? "Чтение" : "Добавить из Windows"}
              </button>
              <span role="status">{notice}</span>
            </div>
          )}
          {toggle(
            "proxy_bypass_local",
            "Локальные имена напрямую",
            "Пропускает через локальную сеть имена без точки, например printer. В Windows это исключение <local>.",
          )}
        </>
      )}
      {section === "engine" && (
        <>
          {toggle(
            "sniff",
            "Определять домены из трафика",
            isAndroid ? "Позволяет применять правила по имени сайта, если приложению известен только IP." : "Xray, локальный прокси и TUN смогут применять правила сайтов, даже если приложение передало только IP.",
          )}
          {select("log_level", "Уровень журнала", [
            ["debug", "Отладка"],
            ["info", "Информация"],
            ["warn", "Предупреждения"],
            ["error", "Ошибки"],
            ["none", "Выключен"],
          ], "Адреса и маршруты видны в логах до закрытия приложения или очистки. Режим «Выключен» отключает их запись.")}
          {select(
            "tls_fingerprint",
            "Отпечаток TLS",
            [
              ["", "Из профиля"],
              ["chrome", "Chrome"],
              ["firefox", "Firefox"],
              ["safari", "Safari"],
              ["edge", "Edge"],
              ["random", "Случайный браузер"],
              ["randomized", "Случайный набор параметров"],
            ],
            "Xray и sing-box используют его только в профилях без собственного отпечатка.",
          )}
        </>
      )}
      {section === "tests" && (
        <>
          {number("test_timeout_secs", "Таймаут теста скорости, с", 3, 120)}
          {number(
            "speed_test_mib",
            "Объём теста скорости, МиБ",
            1,
            100,
            "Предел на один профиль. Для большего объёма нужен подходящий URL теста.",
          )}
        </>
      )}
      {section === "dns" && (
        <>
          {text(
            "dns_remote",
            "DNS для VPN и прокси",
            "Укажите IP или адрес DNS по UDP, TCP, TLS или HTTPS. Пустое поле оставляет первый сервер из списка выше.",
            "IP или адрес DNS",
          )}
          {text("dns_direct", "DNS для прямых подключений")}
          {text(
            "dns_bootstrap",
            "Начальный DNS",
            "IP-адрес сервера, который найдёт остальные DNS-серверы по имени.",
          )}
          {toggle("dns_disable_cache", "Отключить DNS-кэш")}
          {toggle(
            "dns_block_https",
            "Блокировать HTTPS и SVCB в DNS",
            "Отключает объявления ECH и HTTP версии 3 через DNS.",
          )}
          <label>
            <SettingLabel hint={isAndroid ? "Укажите домен и IP-адреса через пробел. Каждый домен с новой строки." : "Одна строка содержит домен и IP-адреса через пробел. Расширенный DNS применяется в маршрутизаторе прокси и Windows TUN для всех транспортов, включая AWG и Whitelist Bypass."}>
              Локальные имена DNS
            </SettingLabel>
            <textarea
              aria-label="Локальные имена DNS"
              spellCheck={false}
              rows={5}
              placeholder="example.org 192.0.2.1"
              value={value.dns_hosts}
              onChange={(e) => change({ dns_hosts: e.target.value })}
            />
          </label>
        </>
      )}
    </div>
  );
}
