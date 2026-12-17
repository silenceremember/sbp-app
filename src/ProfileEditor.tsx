import { useJournal } from "./journal";
import { ScrollPane } from "./OverlayScrollbar";
import { defaultProfileGroup, groupSuggestions } from "./profileGroups";
import { profilePreview } from "./profilePreview";
import { useDialogFocus } from "./useDialogFocus";
import { ServerChevron, ServerDisclosure } from "./ServerChevron";
import { ServerSelect } from "./ServerSelect";
import { SettingLabel } from "./SettingHint";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, CircleAlert, CircleCheck, Eye, EyeOff, FileCode2, Info, ListChecks, LoaderCircle, ListFilter, X } from "lucide-react";
import "./ux-editors.css";
import { checkMembers, isEntryOnly, memberLimit } from "./chainMembers";
import {
  call,
  errorText,
  protocols,
  type Library,
  type ProfileDraft,
} from "./api";

const optionLabels: Record<string, Record<string, string>> = {
  type: { raw: "TCP (raw)", ws: "WebSocket", grpc: "gRPC", xhttp: "XHTTP", httpupgrade: "HTTP Upgrade", kcp: "mKCP" },
  security: { none: "Без защиты", tls: "TLS", reality: "Reality" },
  quic: { false: "Выключен", true: "Включён" },
  udp_relay_mode: { native: "UDP", quic: "QUIC" },
};

const policyStrategies: Record<string, { label: string; hint: string }> = {
  leastPing: { label: "Наименьшая задержка", hint: "Сравнивает задержку узлов каждые 10 секунд." },
  leastLoad: { label: "Наименьшая нагрузка", hint: "Оценивает нагрузку по серии замеров задержки." },
  fallback: { label: "Первый доступный", hint: "Проверяет узлы по порядку до первого ответа." },
  random: { label: "Случайный", hint: "Выбирает узел случайно для каждого подключения." },
  roundRobin: { label: "По очереди", hint: "Передаёт новые подключения узлам по кругу." },
};

const fieldHints: Record<string, string> = {
  id: "Идентификатор из настроек подключения на сервере.",
  flow: "Заполняйте, только если Flow указан в профиле на сервере.",
  keepalive: "Интервал служебных пакетов для поддержания соединения.",
  mtu: "Максимальный размер пакета в байтах.",
  sni: "Имя сервера для TLS. Может отличаться от адреса подключения.",
  alpn: "Перечислите протоколы через запятую.",
  path: "Укажите путь из настроек сервера без адреса сайта.",
  serviceName: "Имя службы gRPC из настроек сервера.",
};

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
  const [draft, setDraft] = useState(() => ({
    ...initial,
    configuration: profilePreview(initial.configuration),
  })),
    [pending, setPending] = useState<"check" | "save" | "json" | null>(null),
    [problem, setProblem] = useState(""),
    [revealed, setRevealed] = useState(""),
    [filter, setFilter] = useState(""),
    [validated, setValidated] = useState(false);
  const busy = pending !== null;
  const form = useRef<HTMLFormElement>(null);
  const memberListId = useId();
  const dialogRef = useDialogFocus(true, () => { if (!busy) onClose(); });
  const nameInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (initial.id && nameInput.current) {
      nameInput.current.setSelectionRange(0,0);
      nameInput.current.scrollLeft = 0;
    }
  }, [initial.id]);
  const managed = library.profiles.find((p) => p.id === initial.id)?.source;
  const change = (patch: Partial<ProfileDraft>) => {
    setDraft((old) => ({ ...old, ...patch }));
    setValidated(false);
    setProblem("");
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
    <label key={key} className={secret ? "editor-secret" : undefined} data-field={key}>
      {fieldHints[key] ? <SettingLabel hint={fieldHints[key]}>{label}</SettingLabel> : <span>{label}</span>}
      <input
        aria-label={label}
        type={secret && revealed !== key ? "password" : "text"}
        inputMode={["alter_id", "mtu", "keepalive", "up_mbps", "down_mbps"].includes(key) ? "numeric" : undefined}
        spellCheck={false}
        autoCapitalize="none"
        autoComplete="off"
        value={draft.fields[key] ?? ""}
        onChange={(e) => field(key, e.target.value)}
        placeholder={placeholder}
        required={required}
      />
      {secret && (
        <button
          type="button" className="icon-button reveal-field"
          aria-label={(revealed === key ? "Скрыть " : "Показать ") + label.toLocaleLowerCase()}
          aria-pressed={revealed === key}
          onClick={() => setRevealed(revealed === key ? "" : key)}
        >
          {revealed === key ? <EyeOff size={15} /> : <Eye size={15} />}
        </button>
      )}
    </label>
  );
  const select = (key: string, label: string, options: readonly string[]) => (
    <div className="control-field" key={key}>
      {label}
      <ServerSelect
        aria-label={label}
        value={draft.fields[key] ?? options[0]}
        onChange={(e) => field(key, e.target.value)}
      >
        {options.map((v) => (
          <option key={v} value={v}>
            {optionLabels[key]?.[v] ?? v}
          </option>
        ))}
      </ServerSelect>
    </div>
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
  const membersIssue = composition ? checkMembers(draft.protocol, draft.members, library.profiles) : null;
  const reorder = membersIssue?.reordered;
  const chain = draft.protocol === "chain";
  const needle = filter.trim().toLocaleLowerCase();
  const candidates = composition ? library.profiles.filter((p) => p.id !== draft.id &&
    (!needle || [p.name, p.group, p.server, p.protocol].some((s) => s?.toLocaleLowerCase().includes(needle)))) : [];
  function report(error: unknown) {
    const raw = error instanceof Error ? error.message : String(error);
    const message = errorText(raw);
    setProblem(message !== raw ? message : "Проверьте параметры подключения. Подробности в журнале.");
    setValidated(false);
    journal.error(error);
  }
  async function toggleJson() {
    if (busy) return;
    setPending("json");
    setProblem("");
    try {
      const value = await call<ProfileDraft>("profile_configuration", { draft });
      setRevealed("");
      change({ ...value, raw_mode: !raw });
    } catch (e) {
      report(e);
    } finally {
      setPending(null);
    }
  }
  async function submit(save: boolean) {
    if (busy) return;
    const missing = [...(form.current?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input:required, textarea:required") ?? [])]
      .find((field) => !field.validity.valid || (!field.closest(".editor-secret") && !field.value.trim()));
    if (missing) {
      const section = missing.closest("details");
      if (section) section.open = true;
      const caption = missing.getAttribute("aria-label") || missing.labels?.[0]?.textContent?.trim() || "";
      setProblem(missing.type === "number" ? "Введите порт от 1 до 65535." :
        caption ? `Заполните поле «${caption}».` : "Заполните обязательные поля.");
      missing.focus();
      missing.scrollIntoView({ block: "nearest" });
      return;
    }
    if (membersIssue) {
      form.current?.querySelector<HTMLInputElement>(".member-filter input")?.focus();
      return;
    }
    setPending(save ? "save" : "check");
    setProblem("");
    try {
      if (save) {
        onSaved(await call<Library>("save_profile", { draft }));
        onClose();
      } else {
        await call("validate_profile", { draft });
        setValidated(true);
      }
    } catch (e) {
      report(e);
    } finally {
      setPending(null);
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
        className="modal profile-editor ui-compact-form connection-editor"
      >
        <header>
          <h2 id="editor-title">
            {initial.id ? "Изменить" : "Добавить"}{" "}
            {protocols.find(([key]) => key === draft.protocol)?.[1] ??
              ({ policy: "группу с автовыбором", chain: "цепочку прокси", custom: "конфигурацию JSON" } as Record<string,string>)[draft.protocol] ??
              draft.protocol.replace(/^bypass-/, "").toUpperCase()}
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
          ref={form}
          noValidate
          data-validation-error={problem ? "true" : undefined}
          aria-busy={busy}
          onSubmit={(e) => {
            e.preventDefault();
            void submit(true);
          }}
        >
          <ScrollPane className="editor-scroll" label="Прокрутка параметров профиля" inert={busy}>
            {managed && (
              <p className="editor-note managed-copy">
                <Info size={14} /> Изменения сохранятся в личной копии. Оригинал останется в подписке.
              </p>
            )}
            <div className="editor-grid profile-identity">
              <label>
                Название
                <input
                  autoFocus
                  required
                  maxLength={256}
                  placeholder="Например, Дом"
                  ref={nameInput}
                  value={draft.name}
                  onChange={(e) => change({ name: e.target.value })}
                />
              </label>
              <label>
                Группа
                <span className="editable-group">
                  <input
                    required
                    maxLength={256}
                    value={draft.group}
                    list="editor-groups"
                    onChange={(e) => change({ group: e.target.value })}
                  />
                  <ServerChevron />
                </span>
                <datalist id="editor-groups">
                  {groupSuggestions(library.profiles, defaultProfileGroup(draft.protocol)).map(
                    (g) => <option key={g} value={g} />,
                  )}
                </datalist>
              </label>
            </div>
            {composition ? (
              <>
                {draft.protocol === "policy" ? (
                  <div className="control-field">
                    <SettingLabel hint={policyStrategies[draft.strategy]?.hint}>Выбор узла</SettingLabel>
                    <ServerSelect
                      aria-label="Выбор узла"
                      value={draft.strategy}
                      onChange={(e) => change({ strategy: e.target.value })}
                    >
                      {Object.entries(policyStrategies).map(([value, { label }]) => (
                        <option key={value} value={value}>{label}</option>
                      ))}
                    </ServerSelect>
                  </div>
                ) : (
                  <SettingLabel hint="Первый узел принимает трафик с устройства. Сайты видят адрес последнего узла. Порядок меняется стрелками.">
                    Узлы цепочки
                  </SettingLabel>
                )}
                <div className="scroll-frame">
                  <ScrollPane className="member-order" label="Прокрутка порядка узлов">
                    {draft.members.map((id, index) => (
                      <div key={id}>
                        <span aria-description={library.profiles.find(p => p.id === id)?.name}>
                          <b className="node-number">{index + 1}</b>
                          {library.profiles.find((p) => p.id === id)?.name ??
                            "Удалённый профиль"}
                        </span>
                        {chain && draft.members.length > 1 && (index === 0 || index === draft.members.length - 1) &&
                          <small className="chain-role">{index === 0 ? "Вход" : "Выход"}</small>}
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
                  </ScrollPane>
                </div>
                {membersIssue && <div className="member-guidance" role="status">
                  <span>{membersIssue.message}</span>
                  {reorder && <button type="button" className="button secondary" disabled={busy}
                    onClick={() => change({members: reorder})}>Сделать первым</button>}
                </div>}
                <div className="member-filter">
                  <ListFilter size={14} aria-hidden="true" />
                  <input type="search" value={filter} placeholder="Поиск по профилям" aria-label="Поиск по профилям"
                    onChange={(e) => setFilter(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }} />
                  <span role="status">{draft.members.length} выбрано</span>
                </div>
                <div className="scroll-frame">
                  <ScrollPane className="member-options" label="Прокрутка списка профилей">
                    {!candidates.length && (
                      <div className="editor-search-empty">
                        <span>{needle ? "Профили не найдены" : "Сначала добавьте профили подключения"}</span>
                        {needle && <button type="button" className="button secondary" onClick={() => {
                          setFilter("");
                          form.current?.querySelector<HTMLInputElement>(".member-filter input")?.focus();
                        }}>Сбросить поиск</button>}
                      </div>
                    )}
                    {candidates.map((p, index) => (
                        <div className="member-option" key={p.id}>
                          <input
                            type="checkbox"
                            aria-labelledby={memberListId + "-" + index}
                            checked={draft.members.includes(p.id)}
                            disabled={busy || (draft.members.length >= memberLimit && !draft.members.includes(p.id))}
                            onChange={(e) =>
                              change({
                                members: e.target.checked
                                  ? [...draft.members, p.id]
                                  : draft.members.filter((id) => id !== p.id),
                              })
                            }
                          />
                          <span id={memberListId + "-" + index}>
                            {p.name}
                            <small>
                              <span>{p.protocol.replace(/^bypass-/, "").toUpperCase()}</span>
                              {chain && isEntryOnly(p) && <span className="chain-role">Только вход</span>}
                              <span>{p.group}</span>
                            </small>
                          </span>
                        </div>
                      ))}
                  </ScrollPane>
                </div>
              </>
            ) : custom ? (
              <>
                <div className="control-field">
                  Движок
                  <ServerSelect
                    aria-label="Движок"
                    value={draft.engine}
                    onChange={(e) => change({ engine: e.target.value })}
                  >
                    <option value="xray">Xray</option>
                    <option value="sing_box">sing-box</option>
                  </ServerSelect>
                </div>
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
                  placeholder={"[Interface]\n\n[Peer]"}
                  value={draft.configuration}
                  onChange={(e) => change({ configuration: profilePreview(e.target.value) })}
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
                    onClick={() => void toggleJson()}
                  >
                    <ListChecks size={14} />Показать поля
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
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="Домен или IP"
                      value={draft.server}
                      onChange={(e) => change({ server: e.target.value })}
                    />
                  </label>
                  <label>
                    Порт
                    <input
                      required
                      type="number"
                      inputMode="numeric"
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
                      {input("up_mbps", "Отдача, Мбит в секунду")}
                      {input("down_mbps", "Загрузка, Мбит в секунду")}
                    </>
                  )}
                  {draft.protocol === "tuic" && (
                    <>
                      {select("congestion_control", "Контроль перегрузки", [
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
                      {input("preshared_key", "Общий ключ PSK", true)}
                      {input(
                        "address",
                        "Адреса интерфейса",
                        false,
                        "10.0.0.2/32",
                        true,
                      )}
                      {input(
                        "allowed_ips",
                        "Разрешённые IP",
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
                  onClick={() => void toggleJson()}
                >
                  <FileCode2 size={14} />Редактировать JSON
                </button>
              </>
            )}
          </ScrollPane>
          <div className="modal-actions">
            {problem && <span className="validation-result validation-error" role="alert">
              <CircleAlert size={14} />{problem}
            </span>}
            {!problem && (validated || pending === "json") && <span className="validation-result" role="status">
              {pending === "json" ? <><LoaderCircle size={14} className="spin" />Преобразование</> :
                <><CircleCheck size={14} />Проверка пройдена</>}
            </span>}
            <button
              type="button"
              className="button"
              disabled={busy || !!membersIssue}
              onClick={() => void submit(false)}
            >
              {pending === "check" ? <><LoaderCircle size={14} className="spin"/>Проверяем</> : "Проверить"}
            </button>
            <button className="button primary" disabled={busy || !!membersIssue}>
              {pending === "save" ? (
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
