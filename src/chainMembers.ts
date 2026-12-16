import type { Profile } from "./api";

type Member = Pick<Profile, "id" | "name" | "engine" | "protocol">;
export const memberLimit = 32;

export function checkMembers(protocol: string, ids: string[], profiles: Member[]) {
  if (!ids.length) return { message: "Выберите хотя бы один профиль" };
  if (ids.length > memberLimit) return { message: "Можно добавить до 32 профилей" };
  if (new Set(ids).size !== ids.length) return { message: "Уберите повторяющиеся профили" };
  const index = new Map(profiles.map(profile => [profile.id, profile]));
  const missing = ids.findIndex(id => !index.has(id));
  if (missing >= 0) return { message: `Профиль №${missing + 1} удалён. Уберите его из списка` };
  if (protocol !== "chain") return null;
  const entryOnly = ids.filter(id => isEntryOnly(index.get(id)!));
  if (entryOnly.length > 1) return { message: "В цепочке может быть только один профиль с пометкой «Только вход»" };
  if (entryOnly.length && entryOnly[0] !== ids[0]) {
    const entry = entryOnly[0];
    return {
      message: `Узел №${ids.indexOf(entry) + 1} может быть только первым`,
      reordered: [entry, ...ids.filter(id => id !== entry)],
    };
  }
  return null;
}

export function isEntryOnly(profile: Member) {
  return profile.protocol === "custom" || profile.engine === "bypass" || profile.protocol.startsWith("bypass-");
}
