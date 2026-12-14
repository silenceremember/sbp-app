import { useJournal } from "./journal";
import { useDialogFocus } from "./useDialogFocus";
import { ServerDisclosure } from "./ServerChevron";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { profileGroup } from "./connections";
import { invoke } from "@tauri-apps/api/core";
import { MoreHorizontal, X, Square } from "lucide-react";
import {
  call,
  errorText,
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
type Props = {
  library: Library;
  addSubscription: (kind: "sbp" | "external") => void;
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
export function ProfileActions(p: Props) {
  const journal = useJournal();
  const [dialog, setDialog] = useState<"group" | "share" | null>(null),
    [group, setGroup] = useState(""),
    [target, setTarget] = useState<string[]>([]),
    [shared, setShared] = useState<{ text: string; svg: string | null } | null>(
      null,
    ),
    [notice, setNotice] = useState(""),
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
      for (let i = 0; i < ids.length && !cancelled.current; i++) {
        setProgress({
          done: i,
          total: ids.length,
          name: p.library.profiles.find((v) => v.id === ids[i])?.name || "",
        });
        try {
          const r = await call<TestResult>("test_profile", {
            id: ids[i],
            kind,
          });
          if (!cancelled.current) {
            if (!r.ok) {
              const profile = p.library.profiles.find((item) => item.id === ids[i]);
              const test = { tcp: "TCP", speed: "Скорость", delay: "HTTPS" }[kind];
              journal.append([test, profile?.name, r.error && errorText(r.error)].filter(Boolean).join(": "), "error");
            }
            p.result(ids[i], r);
          }
        } catch (e) {
          if (!cancelled.current) journal.error(e);
          break;
        }
      }
    } finally {
      setProgress(null);
      running.current = false;
    }
  }
  const dialogRef = useDialogFocus(!!dialog, () => { if (!p.busy) setDialog(null); });
  const share = (id: string) =>
    void p.task(async () => {
      setShared(await call("share_profile", { id }));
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
      void tests(ids, name as TestKind);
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
      if (
        (e.target as HTMLElement)?.closest(
          'input,textarea,select,[contenteditable="true"],[role="dialog"]',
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
          menu.current?.querySelectorAll<HTMLButtonElement>(
            "button:not(:disabled)",
          ) || [],
        );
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
        k = e.key.toLowerCase();
      if (mod && k === "a") {
        e.preventDefault();
        p.setChecked(new Set(p.visible.map((v) => v.id)));
        return;
      }
      const name =
        mod && k === "d"
          ? "edit"
          : mod && k === "o"
            ? "tcp"
            : mod && k === "r"
              ? "delay"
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
    if (p.context && menu.current) {
      const rect = menu.current.getBoundingClientRect();
      menu.current.style.top =
        Math.max(
          4,
          Math.min(p.context.y, window.innerHeight - rect.height - 4),
        ) + "px";
      menu.current.focus();
    }
  }, [p.context]);
  const ids = p.context?.ids || selectedIds(),
    disabled = p.busy || !!progress;
  const item = (label: string, name: string, shortcut?: string) => (
    <button
      role="menuitem"
      aria-label={label}
      disabled={disabled || !ids.length}
      onClick={() => action(name, ids)}
    >
      {label}
      {shortcut && <kbd>{shortcut}</kbd>}
    </button>
  );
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
        <MoreHorizontal size={16} />
        Действия
      </button>
      {progress && (
        <span className="test-progress" role="status" title={progress.name}>
          {progress.done + 1}/{progress.total}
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
          {notice} ×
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
                ? Math.max(80, window.innerHeight - p.context.y - 6)
                : undefined,
            left: Math.max(4, Math.min(p.context.x, window.innerWidth - 292)),
            top: Math.max(4, Math.min(p.context.y, window.innerHeight - 40)),
          }}
        >
          <button
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              close();
              p.addSubscription("sbp");
            }}
          >
            Добавить SBP
          </button>
          <button
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              close();
              p.addSubscription("external");
            }}
          >
            Добавить подписку
          </button>
          <button
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              close();
              p.importProfiles("");
            }}
          >
            Импортировать ссылки / файл…
          </button>
          <button
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              close();
              void p.task(async () =>
                p.importProfiles(await invoke<string>("read_clipboard")),
              );
            }}
          >
            Из буфера обмена
          </button>
          <details>
            <ServerDisclosure>Добавить профиль</ServerDisclosure>
            <div>
              {[
                ...protocols,
                ["custom", "Custom config"],
                ["policy", "Policy Group"],
                ["chain", "Proxy Chain"],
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
          {ids.length > 0 && (
            <>
              <hr />
              {item("Выбрать активным", "select", "Enter")}
              {item("Изменить", "edit", "Ctrl D")}
              {item("Клонировать выбранные", "clone")}
              {item("Удалить выбранные", "remove", "Delete")}
              <button
                role="menuitem"
                disabled={disabled}
                onClick={() => cleanup("duplicates")}
              >
                Найти дубликаты в списке
              </button>
              <button
                role="menuitem"
                disabled={disabled}
                onClick={() => cleanup("failed")}
              >
                Удалить по неудачным проверкам…
              </button>
              <hr />
              {item("Проверить TCP", "tcp", "Ctrl O")}
              {item("Реальная задержка", "delay", "Ctrl R")}
              {item("Скорость загрузки", "speed", "Ctrl T")}
              <details>
                <ServerDisclosure>Сортировать по результату</ServerDisclosure>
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
              {item("Перенести в группу…", "group")}
              <details>
                <ServerDisclosure>Порядок профилей</ServerDisclosure>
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
                Выбрать все<kbd>Ctrl A</kbd>
              </button>
              {item("Поделиться / QR…", "share", "Ctrl Shift S")}
              <details>
                <ServerDisclosure>Экспорт выбранных</ServerDisclosure>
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
                <ServerDisclosure>Создать Policy Group</ServerDisclosure>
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
                  mutate(target, "group", group);
                }}
              >
                <label className="setting-row vertical">
                  Группа
                  <input
                    autoFocus
                    list="action-groups"
                    value={group}
                    onChange={(e) => setGroup(e.target.value)}
                    required
                    maxLength={256}
                  />
                </label>
                <datalist id="action-groups">
                  {[...new Set(p.library.profiles.map(profileGroup))].map(
                    (g) => (
                      <option key={g}>{g}</option>
                    ),
                  )}
                </datalist>
                <div className="modal-actions">
                  <button className="button primary" disabled={p.busy}>
                    Перенести {target.length}
                  </button>
                </div>
              </form>
            ) : (
              shared && (
                <>
                  <p className="muted">
                    Ссылка содержит ключи доступа. Передавайте её только
                    получателю.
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
                      Профиль слишком большой для QR. Используйте ссылку или
                      экспорт.
                    </p>
                  )}
                  <textarea
                    aria-label="Ссылка профиля"
                    readOnly
                    value={shared.text}
                    rows={4}
                  />
                  <div className="modal-actions">
                    <button
                      className="button primary"
                      onClick={() =>
                        void p.task(async () => {
                          await invoke("copy_text", { text: shared.text });
                          setNotice("Ссылка скопирована.");
                        })
                      }
                    >
                      Копировать ссылку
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
