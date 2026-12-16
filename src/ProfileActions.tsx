import { useJournal } from "./journal";
import { useDialogFocus } from "./useDialogFocus";
import { ServerChevron, ServerDisclosure } from "./ServerChevron";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { connectionSections, profileGroup, protocolLabels } from "./connections";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowUpDown, CheckCheck, CircleCheck, ClipboardPaste, Copy, CopyCheck,
  Download, Files, FileUp, FolderInput, Gauge, GitFork, Link2, ListFilter,
  ListChecks, Network, Pencil, Plus, ScanQrCode, Square, Timer,
  Trash2, X, type LucideIcon,
} from "lucide-react";
import { customProfiles } from "./ConfigurationMenu";
import {
  call,
  errorText,
  isAndroid,
  newDraft,
  protocols,
  type Library,
  type Profile,
  type ProfileDraft,
  type TestKind,
  type TestResult,
} from "./api";

export type ContextTarget = {
  x: number;
  y: number;
  ids: string[];
  origin?: "toolbar";
};
const actionIcons: Record<string, LucideIcon> = {
  select: CircleCheck, edit: Pencil, clone: Copy, remove: Trash2,
  tcp: Network, speed: Gauge, delay: Timer, group: FolderInput, share: ScanQrCode,
};
type Props = {
  library: Library;
  addSubscription: () => void;
  importProfiles: (text: string) => void;
  visible: Profile[];
  selected: string | null;
  checked: Set<string>;
  setChecked: (ids: Set<string>) => void;
  context: ContextTarget | null;
  setContext: (target: ContextTarget | null) => void;
  select: (id: string) => void;
  edit: (p: Profile) => void;
  create: (d: ProfileDraft) => void;
  accept: (l: Library) => void;
  remove: (ids: string[]) => void;
  sort: (key: "manual" | TestKind) => void;
  result: (id: string, result: TestResult) => void;
  task: (work: () => Promise<void>) => Promise<void>;
  busy: boolean;
  enabled: boolean;
};

// A selected table row represents a server, including its other protocol chips.
// A context menu on an individual chip remains scoped to that exact profile.
export function httpsTargets(
  p: Pick<Props, "library" | "visible" | "checked" | "selected" | "context">,
  sectionKey?: string,
) {
  if (p.context && p.context.origin !== "toolbar" && p.context.ids.length === 1)
    return p.context.ids;
  const allVisible = p.visible.length > 0 && p.visible.every((v) => p.checked.has(v.id));
  if (sectionKey && !allVisible) {
    const section = connectionSections(p.library, p.library.profiles)
      .find((s) => s.key === sectionKey);
    return section?.servers.flatMap((s) => s.profiles.map((v) => v.id)) ?? [];
  }
  if (!p.checked.size)
    return p.context?.ids ?? (p.selected ? [p.selected] : p.visible.map((v) => v.id));
  return connectionSections(p.library, p.visible)
    .flatMap((s) => s.servers)
    .filter((server) => server.profiles.some((v) => p.checked.has(v.id)))
    .flatMap((server) => server.profiles.map((v) => v.id));
}

function testLabels(library: Library) {
  const sections = connectionSections(library, library.profiles);
  const labels = protocolLabels(sections);
  const result = new Map<string, string>();
  sections.flatMap((s) => s.servers).forEach((server, index) => {
    for (const profile of server.profiles) {
      // Imported names can be addresses, credentials or entire share links.
      const label = profile.server_label?.trim();
      const name = label && label !== profile.server &&
        /^[\p{L}\d\p{Regional_Indicator} _()-]{1,48}$/u.test(label) &&
        !/[\w-]{20,}/.test(label) ? label : "Сервер " + (index + 1);
      const protocol = labels.get(profile.id) ?? "";
      result.set(profile.id, /^[A-Z0-9 -]{1,24}$/.test(protocol) ? name + " (" + protocol + ")" : name);
    }
  });
  return result;
}

export async function runProfileTests(
  p: Pick<Props, "library" | "result">,
  ids: string[],
  kind: TestKind,
  append: ReturnType<typeof useJournal>["append"],
  cancelled: { current: boolean },
  progress: (value: { done: number; total: number; name: string }) => void,
) {
  const labels = testLabels(p.library);
  const test = { tcp: "TCP", speed: "Скорость", delay: "HTTPS" }[kind];
  for (const [i, id] of ids.entries()) {
    if (cancelled.current) break;
    const name = labels.get(id) ?? "Профиль";
    progress({ done: i, total: ids.length, name });
    const log = (error: unknown) => {
      const code = error instanceof Error ? error.message : String(error);
      const skipped = code === "profile_test_in_use";
      const message = errorText(code);
      const reason = message !== code ? message : skipped ? "Профиль используется" : "Проверка не удалась";
      append([test, name, reason].join("  "), skipped ? "warn" : "error");
      return skipped;
    };
    try {
      const r = await call<TestResult>("test_profile", { id, kind });
      if (cancelled.current) break;
      if (!r.ok) {
        if (log(r.error)) continue;
      } else if (kind === "delay") {
        append([test, name, r.latency_ms == null ? "Успешно" : r.latency_ms + " мс"].join("  "), "info");
      }
      p.result(id, r);
    } catch (e) {
      if (cancelled.current || !log(e)) break;
    }
  }
}

export function ProfileActions(p: Props) {
  const journal = useJournal();
  const [dialog, setDialog] = useState<"group" | "share" | null>(null),
    [group, setGroup] = useState(""),
    [target, setTarget] = useState<string[]>([]),
    [shared, setShared] = useState<{ text: string; svg: string | null } | null>(
      null,
    ),
    [notice, setNotice] = useState(""),
    [copied, setCopied] = useState(false),
    [progress, setProgress] = useState<{
      done: number;
      total: number;
      name: string;
    } | null>(null);
  const cancelled = useRef(false),
    running = useRef(false),
    menu = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const selectedIds = () =>
    p.checked.size ? [...p.checked] : p.selected ? [p.selected] : [];
  const close = () => p.setContext(null);
  const mutate = (ids: string[], action: string, value?: string) =>
    void p.task(async () => {
      p.accept(await call<Library>("profile_action", { ids, action, value }));
      if (["up", "down", "top", "bottom"].includes(action)) p.sort("manual");
      close();
      setDialog(null);
    });
  const cleanup = (kind: string) =>
    void p.task(async () => {
      const ids = await call<string[]>("profile_cleanup_candidates", {
        ids: p.visible.map((v) => v.id),
        kind,
      });
      close();
      if (ids.length) p.remove(ids);
      else
        setNotice(
          kind === "failed"
            ? "Нет актуальных неудачных проверок HTTPS."
            : "Дубликатов в текущем списке нет.",
        );
    });
  async function tests(ids: string[], kind: TestKind) {
    if (running.current || p.busy) return;
    running.current = true;
    cancelled.current = false;
    close();
    setNotice("");
    try {
      await runProfileTests(p, ids, kind, journal.append, cancelled, setProgress);
    } finally {
      setProgress(null);
      running.current = false;
    }
  }
  const dialogRef = useDialogFocus(!!dialog, () => { if (!p.busy) setDialog(null); });
  const share = (id: string) =>
    void p.task(async () => {
      setShared(await call("share_profile", { id }));
      setCopied(false);
      setDialog("share");
      close();
    });
  const policy = (ids: string[], strategy: string) => {
    p.create({
      ...newDraft("policy"),
      name: "Новая Policy Group",
      members: ids,
      strategy,
    });
    close();
  };
  function action(name: string, ids: string[]) {
    if (p.busy || running.current || !ids.length) return;
    const first = p.library.profiles.find((v) => v.id === ids[0]);
    if (name === "select") {
      p.select(ids[0]);
      close();
    } else if (name === "edit" && first) {
      p.edit(first);
      close();
    } else if (name === "remove") {
      p.remove(ids);
      close();
    } else if (name === "share") share(ids[0]);
    else if (name === "group") {
      setTarget(ids);
      setGroup(first ? profileGroup(first) : "Без группы");
      setDialog("group");
      close();
    } else if (["tcp", "delay", "speed"].includes(name))
      void tests(name === "delay" ? httpsTargets(p) : ids, name as TestKind);
    else mutate(ids, name);
  }
  useEffect(() => {
    const pointer = (e: PointerEvent) => {
      if (
        menu.current &&
        !menu.current.contains(e.target as Node) &&
        !trigger.current?.contains(e.target as Node)
      )
        close();
    };
    const key = (e: KeyboardEvent) => {
      if (!p.enabled) return;
      if (e.key === "Escape") {
        if (document.querySelector('.modal[role="dialog"]')) return;
        close();
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      if (
        target?.closest(
          'input,textarea,select,[contenteditable="true"],[role="dialog"],.configuration-menu[open]',
        ) ||
        document.querySelector('[role="dialog"]')
      )
        return;
      if (
        p.context &&
        ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)
      ) {
        e.preventDefault();
        const items = Array.from(
          menu.current?.querySelectorAll<HTMLElement>(
            "button:not(:disabled), summary",
          ) || [],
        ).filter((el) => !!el.getClientRects().length);
        let index = items.indexOf(document.activeElement as HTMLButtonElement);
        index =
          e.key === "Home"
            ? 0
            : e.key === "End"
              ? items.length - 1
              : (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) %
                items.length;
        items[index]?.focus();
        return;
      }
      const mod = e.ctrlKey || e.metaKey,
        k = /^Key[AR]$/.test(e.code) ? e.code.slice(-1).toLowerCase() : e.key.toLowerCase();
      if (mod && k === "a") {
        e.preventDefault();
        p.setChecked(new Set(p.visible.map((v) => v.id)));
        return;
      }
      if (mod && k === "r") {
        e.preventDefault();
        const section = target?.closest<HTMLElement>("[data-section-key]");
        const targets = httpsTargets(p, section?.dataset.sectionKey);
        if (targets.length && !e.repeat) void tests(targets, "delay");
        return;
      }
      const name =
        mod && k === "d"
          ? "edit"
          : mod && k === "o"
            ? "tcp"
            : mod && k === "t"
              ? "speed"
              : mod && e.shiftKey && k === "s"
                ? "share"
                : e.key === "Delete" || e.key === "Backspace"
                  ? "remove"
                  : null;
      if (name) {
        e.preventDefault();
        action(name, selectedIds());
      }
    };
    document.addEventListener("pointerdown", pointer);
    window.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", pointer);
      window.removeEventListener("keydown", key);
    };
  });
  useEffect(
    () => () => {
      if (running.current) {
        cancelled.current = true;
        void call("cancel_profile_tests");
      }
    },
    [],
  );
  useLayoutEffect(() => {
    const el = menu.current, anchor = p.context;
    if (!el || !anchor) return;
    const position = () => {
      const { width, height } = el.getBoundingClientRect();
      el.style.top = Math.max(6, Math.min(anchor.y, window.innerHeight - height - 6)) + "px";
      el.style.left = Math.max(6, Math.min(anchor.x, window.innerWidth - width - 6)) + "px";
    };
    const showSection = (event: Event) => {
      const details = event.target;
      if (!(details instanceof HTMLDetailsElement) || !details.open) return;
      for (const other of el.querySelectorAll("details[open]"))
        if (other !== details) other.removeAttribute("open");
      position();
      const section = details.getBoundingClientRect(), bounds = el.getBoundingClientRect();
      if (section.bottom > bounds.bottom || section.top < bounds.top)
        el.scrollTop += section.height >= bounds.height || section.top < bounds.top
          ? section.top - bounds.top - 5 : section.bottom - bounds.bottom + 5;
    };
    const observer = new ResizeObserver(position);
    observer.observe(el);
    window.addEventListener("resize", position);
    el.addEventListener("toggle", showSection, true);
    position();
    el.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      el.removeEventListener("toggle", showSection, true);
    };
  }, [p.context]);
  const ids = p.context?.ids || selectedIds(),
    disabled = p.busy || !!progress;
  const item = (label: string, name: string, shortcut?: string) => {
    const Icon = actionIcons[name];
    return (
    <button
      role="menuitem"
      aria-label={label}
      className={name === "remove" ? "context-delete" : undefined}
      disabled={disabled || !ids.length}
      onClick={() => action(name, ids)}
    >
      <Icon aria-hidden="true" size={14} />{label}
      {shortcut && <kbd>{shortcut}</kbd>}
    </button>
    );
  };
  return (
    <>
      <button
        className="button"
        title="Действия с профилями"
        ref={trigger}
        aria-haspopup="menu"
        aria-expanded={!!p.context}
        disabled={disabled}
        onClick={(e) => {
          if (p.context) {
            close();
            return;
          }
          const r = e.currentTarget.getBoundingClientRect();
          p.setContext({
            origin: "toolbar",
            x: r.left,
            y: r.bottom + 4,
            ids: selectedIds().length
              ? selectedIds()
              : p.visible.map((v) => v.id),
          });
        }}
      >
        <ListChecks size={16} aria-hidden="true" />
        Действия
      </button>
      {progress && (
        <span className="test-progress" role="status" title={progress.name}>
          <span>{progress.done + 1} из {progress.total}</span>
          <button
            className="icon-button"
            title="Остановить проверки"
            aria-label="Остановить проверки"
            onClick={() => {
              cancelled.current = true;
              void call("cancel_profile_tests");
            }}
          >
            <Square size={12} />
          </button>
        </span>
      )}
      {notice && (
        <button className="action-notice" onClick={() => setNotice("")}>
          {notice}<X size={13} aria-label="Закрыть" />
        </button>
      )}
      {p.context && (
        <div
          ref={menu}
          role="menu"
          aria-label="Действия с профилями"
          tabIndex={-1}
          className="profile-context"
          style={{
            maxHeight:
              p.context.origin === "toolbar"
                ? `max(80px, calc(100dvh - ${p.context.y + 6}px))`
                : undefined,
            left: Math.max(4, Math.min(p.context.x, window.innerWidth - 292)),
            top: Math.max(4, Math.min(p.context.y, window.innerHeight - 40)),
          }}
        >
          {(!isAndroid || !ids.length) && <>
          <button
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              close();
              p.addSubscription();
            }}
          >
            <Link2 size={14} aria-hidden="true" />Добавить подписку
          </button>
          <button
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              close();
              p.importProfiles("");
            }}
          >
            <FileUp size={14} aria-hidden="true" />Импортировать ссылки или файл
          </button>
          {!isAndroid && <button
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              close();
              void p.task(async () =>
                p.importProfiles(await invoke<string>("read_clipboard")),
              );
            }}
          >
            <ClipboardPaste size={14} aria-hidden="true" />Из буфера обмена
          </button>}
          <details>
            <ServerDisclosure><Plus size={14} />Добавить профиль</ServerDisclosure>
            <div className="context-protocols">
              {[
                ...protocols,
                ...customProfiles,
              ].map(([key, label]) => (
                <button
                  role="menuitem"
                  key={key}
                  disabled={disabled}
                  onClick={() => {
                    close();
                    p.create(newDraft(key));
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </details>
          </>}
          {ids.length > 0 && (
            <>
              {!isAndroid && <hr />}
              {item("Выбрать активным", "select", "Enter")}
              {item("Изменить", "edit", "Ctrl D")}
              {item("Клонировать выбранные", "clone")}
              {item("Удалить выбранные", "remove", "Delete")}
              <button
                role="menuitem"
                disabled={disabled}
                onClick={() => cleanup("duplicates")}
              >
                <Files size={14} aria-hidden="true" />Найти дубликаты
              </button>
              <button
                role="menuitem"
                disabled={disabled}
                onClick={() => cleanup("failed")}
              >
                <ListFilter size={14} aria-hidden="true" />Удалить не прошедшие проверку
              </button>
              <hr />
              {item("Проверить TCP", "tcp", "Ctrl O")}
              {item("Реальная задержка", "delay", "Ctrl R")}
              {item("Скорость загрузки", "speed", "Ctrl T")}
              <details>
                <ServerDisclosure><ArrowUpDown size={14} />Сортировать по результату</ServerDisclosure>
                <div>
                  {(
                    [
                      ["tcp", "TCP"],
                      ["delay", "HTTPS"],
                      ["speed", "Скорость"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      role="menuitem"
                      key={key}
                      onClick={() => {
                        p.sort(key);
                        close();
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </details>
              <hr />
              {item("Перенести в группу", "group")}
              <details>
                <ServerDisclosure><ArrowUpDown size={14} />Порядок профилей</ServerDisclosure>
                <div>
                  {[
                    ["up", "Выше"],
                    ["down", "Ниже"],
                    ["top", "В начало"],
                    ["bottom", "В конец"],
                  ].map(([key, label]) => (
                    <button
                      role="menuitem"
                      key={key}
                      disabled={disabled}
                      onClick={() => mutate(ids, key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </details>
              <button
                role="menuitem"
                onClick={() => {
                  p.setChecked(new Set(p.visible.map((v) => v.id)));
                  close();
                }}
              >
                <CheckCheck size={14} aria-hidden="true" />Выбрать все<kbd>Ctrl A</kbd>
              </button>
              {item("Поделиться ссылкой или QR", "share", "Ctrl Shift S")}
              <details>
                <ServerDisclosure><Download size={14} />Экспорт выбранных</ServerDisclosure>
                <div>
                  {[
                    ["archive", "SBP JSON с зависимостями"],
                    ["links", "Ссылки (TXT)"],
                  ].map(([format, label]) => (
                    <button
                      role="menuitem"
                      disabled={disabled}
                      key={format}
                      onClick={() =>
                        void p.task(async () => {
                          if (await call("export_profiles", { ids, format }))
                            setNotice("Профили экспортированы.");
                          close();
                        })
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </details>
              <details>
                <ServerDisclosure><GitFork size={14} />Создать группу с автовыбором</ServerDisclosure>
                <div>
                  {[
                    ["leastPing", "Минимальная задержка"],
                    ["leastLoad", "Минимальная нагрузка"],
                    ["random", "Случайный"],
                    ["roundRobin", "По очереди"],
                    ["fallback", "Первый доступный"],
                  ].map(([key, label]) => (
                    <button
                      role="menuitem"
                      disabled={disabled}
                      key={key}
                      onClick={() => policy(ids, key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </details>
            </>
          )}
        </div>
      )}
      {dialog && (
        <div className="modal-backdrop" onClick={() => { if (!p.busy) setDialog(null); }}>
          <section
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={
              dialog === "group" ? "Перенести в группу" : "Поделиться профилем"
            }
            className="modal share-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-heading">
              <h2>
                {dialog === "group"
                  ? "Перенести в группу"
                  : "Поделиться профилем"}
              </h2>
              <button
                className="icon-button"
                aria-label="Закрыть"
                disabled={p.busy}
                onClick={() => setDialog(null)}
              >
                <X size={18} />
              </button>
            </div>
            {dialog === "group" ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!p.busy && group.trim()) mutate(target, "group", group.trim());
                }}
              >
                <label className="setting-row vertical">
                  Группа
                  <span className="editable-group">
                    <input
                      autoFocus
                      list="action-groups"
                      placeholder="Выберите группу или введите новую"
                      disabled={p.busy}
                      value={group}
                      onChange={(e) => setGroup(e.target.value)}
                      required
                      maxLength={256}
                    />
                    <ServerChevron />
                  </span>
                </label>
                <datalist id="action-groups">
                  {[...new Set(p.library.profiles.map(profileGroup))].map(
                    (g) => (
                      <option key={g}>{g}</option>
                    ),
                  )}
                </datalist>
                <div className="modal-actions">
                  <button type="button" className="button secondary" disabled={p.busy} onClick={() => setDialog(null)}>Отмена</button>
                  <button className="button primary" disabled={p.busy || !group.trim()}>
                    <FolderInput size={14} aria-hidden="true" />
                    Перенести {target.length}
                  </button>
                </div>
              </form>
            ) : (
              shared && (
                <>
                  <p className="muted">
                    Ссылка даёт доступ к профилю. Отправляйте её только получателю.
                    {shared.text.startsWith("sbp-profile:")
                      ? " Формат SBP сохраняет все параметры профиля."
                      : ""}
                  </p>
                  {shared.svg ? (
                    <img
                      className="share-qr"
                      alt="QR профиля"
                      src={
                        "data:image/svg+xml;charset=utf-8," +
                        encodeURIComponent(shared.svg)
                      }
                    />
                  ) : (
                    <p>
                      Профиль не помещается в QR-код. Скопируйте ссылку.
                    </p>
                  )}
                  <textarea
                    aria-label="Ссылка профиля"
                    readOnly
                    spellCheck={false}
                    onFocus={(event) => event.target.select()}
                    value={shared.text}
                    rows={4}
                  />
                  <div className="modal-actions">
                    <button
                      className="button primary"
                      aria-live="polite"
                      disabled={p.busy}
                      onClick={() =>
                        void p.task(async () => {
                          await invoke("copy_text", { text: shared.text });
                          setCopied(true);
                        })
                      }
                    >
                      {copied ? <CopyCheck size={14} /> : <Copy size={14} />}
                      {copied ? "Ссылка скопирована" : "Копировать ссылку"}
                    </button>
                  </div>
                </>
              )
            )}
          </section>
        </div>
      )}
    </>
  );
}
