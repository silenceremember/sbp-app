import type { Library, Profile, Subscription } from "./api";
import type { PremiumAction, PremiumCountry, PremiumProtocol, PremiumStatus } from "./PremiumDialog";

export const premiumSection = "amnezia:premium";
export const premiumLabel = "Amnezia Premium";
const prefix = premiumSection + ":";
export const pendingLocation = (id: string) => id.startsWith(prefix);
type PremiumLocation = PremiumCountry & { protocol: PremiumProtocol };

// Keep AWG identifiers and measurements compatible with earlier versions.
// Only the command target is encoded. Never change the provider's country ID.
export const premiumTarget = ({ code, protocol }: Pick<PremiumLocation, "code" | "protocol">) =>
  protocol === "vless" ? code + ":vless" : code;
export const locationKey = (target: string) => prefix + target;
export const profileProtocol = (protocol: PremiumProtocol) => protocol === "vless" ? "vless" : "amneziawg";

export const premiumPreparationErrors = new Map([
  ["premium_local_endpoint", "Amnezia не выдала удалённый адрес. Проверка не запускалась. Выберите другую локацию или обновите конфигурацию."],
  ["invalid_premium_profile", "SBP не смог прочитать профиль Amnezia. Проверка соединения не запускалась."],
  ["premium_not_found", "Профиль больше недоступен. Обновите подписку Amnezia."],
  ["premium_location", "Протокол недоступен в этой локации. Обновите список или выберите другой протокол."],
]);

// A catalogue can come from the key even when the account endpoint is offline.
// In that case the empty array carries no information about occupied slots.
export function premiumDeviceCount(status: PremiumStatus): number | undefined {
  if (!status.native || status.issue) return undefined;
  if (status.active == null && !status.devices.length) return undefined;
  return Math.max(status.active ?? 0, status.devices.length);
}

export type PremiumActions = {
  status: PremiumStatus;
  locations: ReadonlyMap<string, PremiumLocation>;
  refresh: () => void;
  renew: () => void;
  reload: () => Promise<void>;
  open: (action: PremiumAction) => void;
  connect: (id: string) => void;
  active: boolean;
};

const regions = ["ru", "en"].map(locale => new Intl.DisplayNames(locale, { type: "region" }));
const regionCode = (code: string) => code.toUpperCase().split("-")[0];
export function countryAliases(country: PremiumCountry) {
  const code = regionCode(country.code);
  return [country.code, ...(/^[A-Z]{2}$/.test(code) ? regions.map(r => r.of(code)) : [])].join(" ");
}

function countryLabel(country: PremiumCountry) {
  const code = regionCode(country.code);
  const local = /^[A-Z]{2}$/.test(code) && regions[0].of(code);
  return local && (!country.name || country.name === country.code || country.name === regions[1].of(code))
    ? local : country.name || country.code;
}

function availableProtocols(country: PremiumCountry): PremiumProtocol[] {
  const available = new Set(country.protocols.map(p => p.toLowerCase()));
  if (!available.size) return ["awg"];
  return (["awg", "vless"] as const).filter(protocol => available.has(protocol));
}

// Country rows belong to the picker and the table only. Never pass them to
// the library store, automatic tests, routing rules, exports or profile edits.
export function premiumCatalog(library: Library | null, status: PremiumStatus | null) {
  const locations = new Map<string, PremiumLocation>();
  if (!library || !status?.saved) return { view: library, locations };
  const managed = library.profiles.find(p => p.id === status.profile_id);
  const countries = status.countries.map(country => ({ country, protocols: availableProtocols(country) }))
    .filter(({ protocols }) => protocols.length);
  const names = new Map<string, number>();
  for (const { country } of countries) {
    const name = countryLabel(country);
    names.set(name, (names.get(name) || 0) + 1);
  }
  const profiles: Profile[] = [];
  for (const { country, protocols } of countries) {
    const name = countryLabel(country);
    const label = names.get(name)! > 1 ? name + " (" + country.code.toUpperCase() + ")" : name;
    for (const protocol of protocols) {
      const current = country.code === status.country && protocol === (status.protocol ?? "awg");
      const real = current && managed?.protocol === profileProtocol(protocol) ? managed : undefined;
      const location = { ...country, name: label, protocol };
      const id = real?.id ?? locationKey(premiumTarget(location));
      locations.set(id, location);
      profiles.push({
        id, source: premiumSection, group: premiumLabel, server_label: label, premium_country: country.code,
        name: premiumLabel + " " + label + " " + protocol.toUpperCase(), protocol: profileProtocol(protocol),
        transport: protocol === "awg" ? "udp" : real?.transport, tls: real?.tls,
        server: real?.server ?? "", port: real?.port ?? 0, engine: real?.engine ?? (protocol === "awg" ? "awg" : "xray"),
        warnings: real?.warnings ?? [],
      });
    }
  }
  const subscription: Subscription = {
    id: premiumSection, kind: "premium", name: premiumLabel, server: "",
    expires_at: status.expires ?? "", active: status.native, error: status.issue ?? null,
    revision: 0, refreshed_at: 0,
  };
  // Keep the installed profile available offline even without a catalogue.
  const hidden = managed && (!status.country || locations.has(managed.id)) ? managed.id : null;
  const view: Library = {
    ...library,
    subscriptions: [...library.subscriptions, subscription],
    profiles: [...library.profiles.filter(p => p.id !== hidden), ...profiles],
  };
  return { view, locations };
}
