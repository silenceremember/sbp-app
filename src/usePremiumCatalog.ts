import { useEffect, useMemo, useRef, useState } from "react";
import { call, type Library } from "./api";
import type { PremiumStatus } from "./PremiumDialog";
import { premiumCatalog } from "./premiumCatalog";
import { useJournal } from "./journal";

export function usePremiumCatalog(library: Library | null, enabled: boolean) {
  const journal = useJournal();
  const [status, set] = useState<PremiumStatus | null>(null);
  const revision = useRef(0);
  function update(value: PremiumStatus) {
    revision.current++;
    set(value.saved ? value : null);
    if (value.issue) journal.error(value.issue);
  }
  async function load(refresh = false) {
    const current = ++revision.current;
    try {
      const value = await call<PremiumStatus>(refresh ? "premium_refresh" : "premium_status");
      if (current === revision.current) update(value);
    } catch (error) {
      if (current === revision.current) journal.error(error);
    }
  }
  const ready = enabled && !!library;
  useEffect(() => {
    if (ready) void load();
    return () => { revision.current++; };
  }, [ready]);
  const catalog = useMemo(() => premiumCatalog(library, status), [library, status]);
  return { ...catalog, status, update, load };
}
