import { useJournal } from "./journal";
import { ToggleSwitch } from "./ToggleSwitch";
import { SettingLabel } from "./SettingHint";
import { useLayoutEffect, useRef, useState } from "react";
import { call, type NetworkSettings } from "./api";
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
        value={String(value[key])}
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
            "Отдельный порт HTTP / SOCKS5 с авторизацией. Применяется при следующем подключении.",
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
            <SettingLabel hint="Адреса через точку с запятой: localhost;127.*;*.example.org. Это исключения прокси Windows. Правила VPN задаются в разделе «Маршрутизация».">
              Исключения системного прокси
            </SettingLabel>
            <textarea
              aria-label="Исключения системного прокси"
              rows={5}
              value={value.proxy_bypass}
              onChange={(e) =>
                change({ proxy_bypass: e.target.value.replace(/\r?\n/g, ";") })
              }
            />
          </label>
          {/Windows/i.test(navigator.userAgent) && (
            <div className="proxy-import">
              <button type="button" className="button" disabled={importing} onClick={importExclusions}>
                {importing ? "Чтение…" : "Добавить из Windows"}
              </button>
              <span role="status">{notice}</span>
            </div>
          )}
          {toggle(
            "proxy_bypass_local",
            "Локальные имена напрямую",
            "Добавляет исключение Windows <local>.",
          )}
        </>
      )}
      {section === "engine" && (
        <>
          {toggle(
            "sniff",
            "Определять домены из трафика",
            "Sniffing для правил по доменам: Xray, маршрутизатор прокси и Windows TUN.",
          )}
          {select("log_level", "Уровень журнала движков", [
            ["debug", "Отладка"],
            ["info", "Информация"],
            ["warn", "Предупреждения"],
            ["error", "Ошибки"],
            ["none", "Выключен"],
          ], "Адреса и маршруты видны в логах до закрытия приложения или очистки. Режим «Выключен» отключает их запись.")}
          {select(
            "tls_fingerprint",
            "TLS fingerprint по умолчанию",
            [
              ["", "Из профиля"],
              ["chrome", "Chrome"],
              ["firefox", "Firefox"],
              ["safari", "Safari"],
              ["edge", "Edge"],
              ["random", "Random"],
              ["randomized", "Randomized"],
            ],
            "Для Xray и sing-box. Явное значение профиля имеет приоритет.",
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
            "DNS для VPN / прокси",
            "IP или udp://, tcp://, tls://, https://. Если поле пустое, используется первый DNS из списка выше.",
            "https://cloudflare-dns.com/dns-query",
          )}
          {text("dns_direct", "DNS для прямых подключений")}
          {text(
            "dns_bootstrap",
            "Bootstrap DNS",
            "IP-адрес для разрешения имени DNS-сервера.",
          )}
          {toggle("dns_disable_cache", "Отключить DNS-кэш")}
          {toggle(
            "dns_block_https",
            "Блокировать DNS-запросы HTTPS / SVCB",
            "Отключает объявления ECH и HTTP/3 через DNS.",
          )}
          <label>
            <SettingLabel hint="Одна строка содержит домен и IP-адреса через пробел. Расширенный DNS применяется в маршрутизаторе прокси и Windows TUN для всех транспортов, включая AWG и Whitelist Bypass.">
              DNS Hosts
            </SettingLabel>
            <textarea
              aria-label="DNS Hosts"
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
