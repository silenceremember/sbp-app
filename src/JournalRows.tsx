import { memo } from "react";
import { ChevronRight, CircleAlert, Info, Layers, TriangleAlert } from "lucide-react";
import type { Entry } from "./journal";
import "./journal.css";

const categories = { info: "Событие", warn: "Внимание", error: "Ошибка" };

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
    <section className={"journal-service " + entry.level}>
      {time}
      <span className="journal-category" title={categories[entry.level]}>
        <EventIcon aria-label={categories[entry.level]} size={13} />
      </span>
      <span className="journal-message">{entry.text}</span>
    </section>
  );
  const summary = entry.route === "block" ? t.outcome : t.outcome.startsWith("Истекло время") ? "Истекло время" :
    t.state === "closed" ? "Закрыто до ответа" : t.outcome;
  return (
    <details onToggle={(e) => {
      const row = e.currentTarget;
      const list = row.closest(".log-lines");
      if (!row.open || !list) return;
      onInspect();
      const bounds = list.getBoundingClientRect();
      const header = list.querySelector("header")?.getBoundingClientRect().height ?? 0;
      const item = row.getBoundingClientRect();
      if (item.height > bounds.height - header || item.top < bounds.top + header) {
        list.scrollTop += item.top - bounds.top - header;
      } else if (item.bottom > bounds.bottom) {
        list.scrollTop += item.bottom - bounds.bottom;
      }
    }} className={"journal-request " + entry.level} data-route={entry.route} data-state={t.state}>
      <summary className="journal-grid">
        {time}
        <span className="journal-address">
          <ChevronRight size={11} aria-hidden="true" />
          <span dir="ltr">{t.endpoint}</span>
          {count > 1 && <small aria-label={"Соединений: " + count} title={"Соединений: " + count}><Layers size={11} aria-hidden="true" />{count}</small>}
        </span>
        <span className="journal-path">{t.label}</span>
        <span className="journal-target">{t.server || t.policy}</span>
        <span className="journal-outcome">{summary}</span>
      </summary>
      <dl>
        <dt>Адрес</dt><dd dir="ltr">{t.endpoint}</dd>
        {t.transport && <><dt>Протокол</dt><dd>{t.transport}</dd></>}
        <dt>Маршрут</dt><dd>{t.label}</dd>
        {t.server && <><dt>Сервер</dt><dd>{t.server}</dd></>}
        {t.policy && <><dt>Правило</dt><dd>{t.policy}</dd></>}
        <dt>Результат</dt><dd>{t.outcome}</dd>
        {count > 1 && <><dt>Соединений</dt><dd>{count}</dd></>}
      </dl>
    </details>
  );
});

export function JournalRows({ entries, onInspect }: { entries: Entry[]; onInspect: () => void }) {
  if (!entries.length) return null;
  return (
    <section className="journal-rows">
      {entries.some((e) => e.traffic) && (
        <header className="journal-grid" aria-hidden="true">
          <span>Время</span><span>Адрес или событие</span><span>Маршрут</span>
          <span>Сервер или правило</span><span>Результат</span>
        </header>
      )}
      {groups(entries).map(({ entry, key, count }) => (
        <JournalLine key={key} entry={entry} count={count} onInspect={onInspect} />
      ))}
    </section>
  );
}
