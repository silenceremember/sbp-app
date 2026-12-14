import { useJournal } from "./journal";
import { useDialogFocus } from "./useDialogFocus";
import { ServerDisclosure } from "./ServerChevron";
import { ServerSelect } from "./ServerSelect";
import { SettingLabel } from "./SettingHint";
import { useState } from "react";
import { ArrowDown, ArrowUp, Check, LoaderCircle, X } from "lucide-react";
import {
  call,
  protocols,
  type Library,
  type ProfileDraft,
} from "./api";

export function ProfileEditor({
  initial,
  library,
  onSaved,
  onClose,
}: {
  initial: ProfileDraft;
  library: Library;
  onSaved: (v: Library) => void;
  onClose: () => void;
}) {
  const journal = useJournal();
  const [draft, setDraft] = useState(initial),
    [busy, setBusy] = useState(false),
    [validated, setValidated] = useState(false);
  const dialogRef = useDialogFocus(true, () => { if (!busy) onClose(); });
  const managed = library.profiles.find((p) => p.id === initial.id)?.source;
  const change = (patch: Partial<ProfileDraft>) => {
    setDraft((old) => ({ ...old, ...patch }));
    setValidated(false);
  };
  const field = (key: string, value: string) =>
    change({ fields: { ...draft.fields, [key]: value } });
  const input = (
    key: string,
    label: string,
    secret = false,
    placeholder = "",
    required = false,
  ) => (
    <label key={key}>
      {label}
      <input
        aria-label={label}
        type={secret ? "password" : "text"}
        autoComplete="off"
        value={draft.fields[key] ?? ""}
        onChange={(e) => field(key, e.target.value)}
        placeholder={placeholder}
        required={required}
      />
    </label>
  );
  const select = (key: string, label: string, options: readonly string[]) => (
    <label key={key}>
      {label}
      <ServerSelect
        value={draft.fields[key] ?? options[0]}
        onChange={(e) => field(key, e.target.value)}
      >
        {options.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </ServerSelect>
    </label>
  );
  const composition = ["policy", "chain"].includes(draft.protocol),
    custom = draft.protocol === "custom",
    awg =
      draft.protocol === "amneziawg" ||
      (draft.protocol === "wireguard" && !!draft.configuration),
    raw = draft.raw_mode;
  const xray = ["vless", "vmess", "trojan", "socks", "http"].includes(
    draft.protocol,
  );
  async function submit(save: boolean) {
    setBusy(true);
    try {
      if (save) {
        onSaved(await call<Library>("save_profile", { draft }));
        onClose();
      } else {
        await call("validate_profile", { draft });
        setValidated(true);
      }
    } catch (e) {
      setValidated(false);
      journal.error(e);
    } finally {
      setBusy(false);
    }
  }
  const move = (index: number, delta: number) => {
    const members = [...draft.members];
    [members[index], members[index + delta]] = [
      members[index + delta],
      members[index],
    ];
    change({ members });
  };
  return (
    <div className="modal-backdrop">
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="editor-title"
        className="modal profile-editor ui-compact-form"
      >
        <header>
          <h2 id="editor-title">
            {initial.id ? "Изменить" : "Добавить"}{" "}
            {protocols.find(([key]) => key === draft.protocol)?.[1] ??
              (
                {
                  policy: "Policy Group",
                  chain: "Proxy Chain",
                  custom: "Custom config",
                } as Record<string, string>
              )[draft.protocol] ??
              draft.protocol}
          </h2>
          <button
            className="icon-button"
            aria-label="Закрыть редактор"
            disabled={busy}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit(true);
          }}
        >
          <div className="editor-scroll">
            {managed && (
              <p className="editor-note">
                Изменения сохранятся отдельным личным профилем. Подписка
                продолжит обновлять оригинал.
              </p>
            )}
            <div className="editor-grid">
              <label>
                Название
                <input
                  autoFocus
                  required
                  maxLength={256}
                  value={draft.name}
                  onChange={(e) => change({ name: e.target.value })}
                />
              </label>
              <label>
                Группа
                <input
                  required
                  maxLength={256}
                  value={draft.group}
                  list="editor-groups"
                  onChange={(e) => change({ group: e.target.value })}
                />
                <datalist id="editor-groups">
                  {[...new Set(library.profiles.map((p) => p.group))].map(
                    (g) => (
                      <option key={g}>{g}</option>
                    ),
                  )}
                </datalist>
              </label>
            </div>
            {composition ? (
              <>
                {draft.protocol === "policy" ? (
                  <label>
                    Выбор узла
                    <ServerSelect
                      value={draft.strategy}
                      onChange={(e) => change({ strategy: e.target.value })}
                    >
                      <option value="leastPing">Наименьшая задержка</option>
                      <option value="leastLoad">Наименьшая нагрузка</option>
                      <option value="fallback">Первый доступный</option>
                      <option value="random">Случайный</option>
                      <option value="roundRobin">По очереди</option>
                    </ServerSelect>
                  </label>
                ) : (
                  <SettingLabel hint="Трафик проходит от устройства через узлы по порядку, затем выходит в интернет. AWG, Whitelist Bypass и пользовательские конфигурации поддерживаются на входе цепочки.">
                    Узлы цепочки
                  </SettingLabel>
                )}
                <div className="member-order">
                  {draft.members.map((id, index) => (
                    <div key={id}>
                      <span>
                        {index + 1}.{" "}
                        {library.profiles.find((p) => p.id === id)?.name ??
                          "Удалённый профиль"}
                      </span>
                      <button
                        type="button"
                        className="icon-button"
                        disabled={index === 0 || busy}
                        aria-label={`Поднять узел ${index + 1}`}
                        onClick={() => move(index, -1)}
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        disabled={index === draft.members.length - 1 || busy}
                        aria-label={`Опустить узел ${index + 1}`}
                        onClick={() => move(index, 1)}
                      >
                        <ArrowDown size={14} />
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`Убрать узел ${index + 1}`}
                        onClick={() =>
                          change({
                            members: draft.members.filter((m) => m !== id),
                          })
                        }
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                </div>
                <div className="member-options">
                  {library.profiles
                    .filter((p) => p.id !== draft.id)
                    .map((p) => (
                      <label key={p.id}>
                        <input
                          type="checkbox"
                          checked={draft.members.includes(p.id)}
                          onChange={(e) =>
                            change({
                              members: e.target.checked
                                ? [...draft.members, p.id]
                                : draft.members.filter((id) => id !== p.id),
                            })
                          }
                        />
                        <span>
                          {p.name}
                          <small>
                            <span>{p.protocol.toUpperCase()}</span><span>{p.group}</span>
                          </small>
                        </span>
                      </label>
                    ))}
                </div>
              </>
            ) : custom ? (
              <>
                <label>
                  Движок
                  <ServerSelect
                    value={draft.engine}
                    onChange={(e) => change({ engine: e.target.value })}
                  >
                    <option value="xray">Xray</option>
                    <option value="sing_box">sing-box</option>
                  </ServerSelect>
                </label>
                <label>
                  <SettingLabel hint="SBP заменяет входящие слушатели локальным прокси, сохраняет тег первого входа, исходящие подключения, DNS и маршрутизацию. Управляющие API и внешние службы отключены.">
                    JSON конфигурация
                  </SettingLabel>
                  <textarea
                    aria-label="JSON конфигурация"
                    spellCheck={false}
                    rows={16}
                    required
                    value={draft.configuration}
                    onChange={(e) => change({ configuration: e.target.value })}
                  />
                </label>
              </>
            ) : awg ? (
              <label>
                Конфигурация{" "}
                {draft.protocol === "amneziawg" ? "AmneziaWG" : "WireGuard"}
                <textarea
                  spellCheck={false}
                  rows={16}
                  required
                  placeholder="[Interface]…"
                  value={draft.configuration}
                  onChange={(e) => change({ configuration: e.target.value })}
                />
              </label>
            ) : raw ? (
              <>
                <label>
                  <SettingLabel hint="JSON редактируется напрямую и проверяется движком перед сохранением.">
                    Исходящая конфигурация JSON
                  </SettingLabel>
                  <textarea
                    spellCheck={false}
                    rows={16}
                    required
                    value={draft.raw_outbound}
                    onChange={(e) => change({ raw_outbound: e.target.value })}
                  />
                </label>
                {!draft.protocol.startsWith("bypass-") && (
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      setBusy(true);
                      void call<ProfileDraft>("profile_configuration", {
                        draft,
                      })
                        .then((value) => {
                          change({ ...value, raw_mode: false });
                        })
                        .catch(journal.error)
                        .finally(() => setBusy(false));
                    }}
                  >
                    Показать поля
                  </button>
                )}
              </>
            ) : (
              <>
                <div className="editor-grid server-fields">
                  <label>
                    Сервер
                    <input
                      required
                      autoComplete="off"
                      value={draft.server}
                      onChange={(e) => change({ server: e.target.value })}
                    />
                  </label>
                  <label>
                    Порт
                    <input
                      required
                      type="number"
                      min={1}
                      max={65535}
                      value={draft.port || ""}
                      onChange={(e) => change({ port: Number(e.target.value) })}
                    />
                  </label>
                </div>
                <div className="editor-grid">
                  {["vless", "vmess", "tuic"].includes(draft.protocol) &&
                    input("id", "UUID", false, "", true)}
                  {draft.protocol === "vless" &&
                    input("flow", "Flow", false, "xtls-rprx-vision")}
                  {draft.protocol === "vmess" && (
                    <>
                      {input("alter_id", "Alter ID", false, "0")}
                      {select("cipher", "Шифрование", [
                        "auto",
                        "aes-128-gcm",
                        "chacha20-poly1305",
                        "none",
                        "zero",
                      ])}
                    </>
                  )}
                  {["http", "socks", "naive"].includes(draft.protocol) &&
                    input("username", "Имя пользователя")}
                  {[
                    "http",
                    "socks",
                    "naive",
                    "trojan",
                    "shadowsocks",
                    "hysteria2",
                    "tuic",
                    "anytls",
                  ].includes(draft.protocol) &&
                    input(
                      "password",
                      "Пароль",
                      true,
                      "",
                      !["http", "socks"].includes(draft.protocol),
                    )}
                  {draft.protocol === "shadowsocks" &&
                    select("method", "Метод", [
                      "aes-128-gcm",
                      "aes-256-gcm",
                      "chacha20-ietf-poly1305",
                      "2022-blake3-aes-128-gcm",
                      "2022-blake3-aes-256-gcm",
                      "2022-blake3-chacha20-poly1305",
                    ])}
                  {draft.protocol === "hysteria2" && (
                    <>
                      {input("obfs_password", "Пароль Salamander", true)}
                      {input("up_mbps", "Отдача, Мбит/с")}
                      {input("down_mbps", "Загрузка, Мбит/с")}
                    </>
                  )}
                  {draft.protocol === "tuic" && (
                    <>
                      {select("congestion_control", "Congestion control", [
                        "cubic",
                        "new_reno",
                        "bbr",
                      ])}
                      {select("udp_relay_mode", "Режим UDP", [
                        "native",
                        "quic",
                      ])}
                    </>
                  )}
                  {draft.protocol === "naive" &&
                    select("quic", "QUIC", ["false", "true"])}
                  {draft.protocol === "wireguard" && (
                    <>
                      {input("private_key", "Приватный ключ", true, "", true)}
                      {input(
                        "public_key",
                        "Публичный ключ сервера",
                        false,
                        "",
                        true,
                      )}
                      {input("preshared_key", "Preshared key", true)}
                      {input(
                        "address",
                        "Адреса интерфейса",
                        false,
                        "10.0.0.2/32",
                        true,
                      )}
                      {input(
                        "allowed_ips",
                        "Allowed IPs",
                        false,
                        "0.0.0.0/0, ::/0",
                      )}
                      {input("keepalive", "Keepalive, с", false, "25")}
                      {input("mtu", "MTU", false, "1420")}
                    </>
                  )}
                </div>
                {xray && (
                  <details open>
                    <ServerDisclosure>Транспорт и TLS</ServerDisclosure>
                    <div className="editor-grid">
                      {select("type", "Транспорт", [
                        "raw",
                        "ws",
                        "grpc",
                        "xhttp",
                        "httpupgrade",
                        "kcp",
                      ])}
                      {select("security", "Защита", ["none", "tls", "reality"])}
                      {draft.fields.security !== "none" && (
                        <>
                          {input("sni", "SNI")}
                          {input("fp", "Fingerprint", false, "chrome")}
                          {input("alpn", "ALPN", false, "h2,http/1.1")}
                        </>
                      )}
                      {draft.fields.security === "reality" && (
                        <>
                          {input(
                            "pbk",
                            "Публичный ключ Reality",
                            false,
                            "",
                            true,
                          )}
                          {input("sid", "Short ID")}
                          {input("spx", "SpiderX")}
                        </>
                      )}
                      {["ws", "xhttp", "httpupgrade"].includes(
                        draft.fields.type,
                      ) && (
                        <>
                          {input("path", "Path", false, "/")}
                          {input("host", "Host")}
                        </>
                      )}
                      {draft.fields.type === "grpc" && (
                        <>
                          {input("serviceName", "Service name")}
                          {input("authority", "Authority")}
                        </>
                      )}
                      {draft.fields.type === "xhttp" && (
                        <>
                          {select("mode", "Режим XHTTP", [
                            "auto",
                            "packet-up",
                            "stream-up",
                            "stream-one",
                          ])}
                          {input("extra", "XHTTP extra JSON")}
                        </>
                      )}
                      {draft.fields.type === "kcp" && input("seed", "Seed")}
                    </div>
                  </details>
                )}
                {["hysteria2", "tuic", "anytls", "naive"].includes(
                  draft.protocol,
                ) && (
                  <details open>
                    <ServerDisclosure>TLS</ServerDisclosure>
                    <div className="editor-grid">
                      {input("sni", "SNI")}
                      {input("alpn", "ALPN", false, "h3")}
                      {draft.protocol !== "naive" &&
                        input(
                          "pinSHA256",
                          "SHA-256 публичного ключа сертификата",
                        )}
                    </div>
                  </details>
                )}
                <button
                  type="button"
                  className="button"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    void call<ProfileDraft>("profile_configuration", { draft })
                      .then((value) => change({ ...value, raw_mode: true }))
                      .catch(journal.error)
                      .finally(() => setBusy(false));
                  }}
                >
                  Редактировать JSON
                </button>
              </>
            )}
          </div>
          <div className="modal-actions">
            <span className="validation-result" role="status">
              {validated && (
                <>
                  <Check size={14} /> Конфигурация принята движком
                </>
              )}
            </span>
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => void submit(false)}
            >
              Проверить
            </button>
            <button className="button primary" disabled={busy}>
              {busy ? (
                <LoaderCircle size={15} className="spin" />
              ) : (
                <Check size={15} />
              )}
              Сохранить{managed ? " копию" : ""}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
