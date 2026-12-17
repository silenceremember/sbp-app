import { memo, type ReactNode } from "react";
import { ChevronRight, CircleAlert, Info, Layers, TriangleAlert } from "lucide-react";
import type { Entry } from "./journal";
import { useColumnResize } from "./ColumnResize";
import { FlowAddress } from "./FlowAddress";
import "./journal.css";

const categories = { info: "Событие", warn: "Внимание", error: "Ошибка" };
const eventColumn = "Адрес или событие";
const columns = ["Время", eventColumn, "Маршрут", "Сервер или правило", "Результат"];

function groups(entries: Entry[]) {
  const rows: { entry: Entry; count: number; key: number }[] = [];
  for (const entry of entries) {
    const previous = rows[rows.length - 1];
    if (entry.traffic && previous?.entry.traffic && previous.entry.text === entry.text &&
        previous.entry.level === entry.level && previous.entry.traffic.state === entry.traffic.state &&
        entry.id === previous.entry.id + 1) {
      previous.entry = entry;
      previous.count++;
    } else rows.push({ entry, count: 1, key: entry.id });
  }
  return rows;
}

const JournalLine = memo(function JournalLine({ entry, count, onInspect }: { entry: Entry; count: number; onInspect: () => void }) {
  const t = entry.traffic;
  const EventIcon = entry.level === "warn" ? TriangleAlert : entry.level === "error" ? CircleAlert : Info;
  const time = <time>{entry.time}</time>;
  if (!t) return (
    <section className={"journal-grid journal-service " + entry.level}>
      {time}
      <span className="journal-category">
        <EventIcon aria-label={categories[entry.level]} size={13} />
        <span className="journal-message">{entry.text}</span>
      </span>
    </section>
  );
  const summary = entry.route === "block" ? t.outcome : t.outcome.startsWith("Истекло время") ? "Истекло время" :
    t.state === "closed" ? "Закрыто до ответа" : t.outcome;
  return (
    <details onToggle={(e) => {
      const row = e.currentTarget;
      const list = row.closest(".log-lines");
      if (!row.open || !list) return;
      const bounds = list.getBoundingClientRect();
      const header = list.querySelector("header")?.getBoundingClientRect().height ?? 0;
      const item = row.getBoundingClientRect();
      if (item.height > bounds.height - header || item.top < bounds.top + header) {
        list.scrollTop += item.top - bounds.top - header;
      } else if (item.bottom > bounds.bottom) {
        list.scrollTop += item.bottom - bounds.bottom;
      }
      onInspect();
    }} className={"journal-request " + entry.level} data-route={entry.route} data-state={t.state}>
      <summary className="journal-grid" onClick={event => {
        // Selecting a host for copying should not collapse the line under the pointer.
        const selection = document.getSelection();
        if (event.detail && selection && !selection.isCollapsed &&
            selection.containsNode(event.currentTarget, true)) event.preventDefault();
      }}>
        {time}
        <span className="journal-address">
          <ChevronRight size={11} aria-hidden="true" />
          <FlowAddress endpoint={t.endpoint} />
          {count > 1 && <small aria-label={"Соединений: " + count}><Layers size={11} aria-hidden="true" />{count}</small>}
        </span>
        <span className="journal-path">{entry.route === "unknown" ? "Неизвестен" : t.label}</span>
        <span className="journal-target">{t.server || t.policy}</span>
        <span className="journal-outcome">{summary === t.outcome ? summary : <>
          <span className="journal-brief">{summary}</span>
          <span className="journal-complete">{t.outcome}</span>
        </>}</span>
      </summary>
      <div className="journal-grid">
        <dl className="journal-meta">
          {t.transport && <div><dt>Протокол</dt><dd>{t.transport}</dd></div>}
          {t.server && <div className="journal-extra-target"><dt>Сервер</dt><dd>{t.server}</dd></div>}
          {t.policy && <div className={t.server ? undefined : "journal-extra-target"}><dt>Правило</dt><dd>{t.policy}</dd></div>}
          <div className="journal-extra-outcome"><dt>Результат</dt><dd>{t.outcome}</dd></div>
        </dl>
      </div>
    </details>
  );
});

export function JournalRows({ entries, onInspect, children }: {
  entries: Entry[];
  onInspect: () => void;
  children?: ReactNode;
}) {
  const resize = useColumnResize("journal");
  return (
    <section className="journal-rows">
      <header className="journal-grid" ref={resize.ref}>
        {columns.map((column, i) => (
          <span key={column}>
            {column === eventColumn ? <>
              <span className="journal-full-label">{column}</span>
              <span className="journal-short-label">Событие</span>
            </> : column}
            {i < columns.length - 1 && resize.handle(i, column)}
          </span>
        ))}
      </header>
      {entries.length === 0 ? (
        <div className="journal-grid journal-empty">{children}</div>
      ) : groups(entries).map(({ entry, key, count }) => (
        <JournalLine key={key} entry={entry} count={count} onInspect={onInspect} />
      ))}
    </section>
  );
}
