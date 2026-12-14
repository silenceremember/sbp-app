import type { NetworkSettings } from "./api";

type Exclusions = Pick<NetworkSettings, "proxy_bypass" | "proxy_bypass_local">;

export function mergeProxyExclusions(draft: Exclusions, windows: string) {
  const entries = new Map<string, string>();
  let local = draft.proxy_bypass_local;
  const append = (text: string) => {
    for (const part of text.split(/[;\r\n]/)) {
      const entry = part.trim();
      const key = entry.toLowerCase();
      if (key === "<local>") local = true;
      else if (entry && !entries.has(key)) entries.set(key, entry);
    }
  };
  append(draft.proxy_bypass);
  const existing = entries.size;
  append(windows);
  const joined = [...entries.values()].join(";");
  if (new TextEncoder().encode(joined).length > 16384) {
    throw new Error("Список превышает 16 384 байта. Сократите исключения и попробуйте снова.");
  }
  if (/\p{Cc}/u.test(joined)) throw new Error("В списке есть недопустимые управляющие символы.");
  return {
    patch: { proxy_bypass: joined, proxy_bypass_local: local },
    added: entries.size - existing,
    localAdded: local && !draft.proxy_bypass_local,
  };
}
