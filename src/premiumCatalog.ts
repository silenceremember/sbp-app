import type { Library, Profile, Subscription } from "./api";
import type { PremiumAction, PremiumCountry, PremiumStatus } from "./PremiumDialog";

export const premiumSection = "amnezia:premium";
export const premiumLabel = "Amnezia Premium";
const prefix = premiumSection + ":";
export const pendingLocation = (id: string) => id.startsWith(prefix);
export const locationKey = (code: string) => prefix + code;

// A catalogue can come from the key even when the account endpoint is offline.
// In that case the empty array carries no information about occupied slots.
export function premiumDeviceCount(status: PremiumStatus): number | undefined {
  if (!status.native || status.issue) return undefined;
  if (status.active == null && !status.devices.length) return undefined;
  return Math.max(status.active ?? 0, status.devices.length);
}

export type PremiumActions = {
  status: PremiumStatus;
  locations: ReadonlyMap<string, PremiumCountry>;
  refresh: () => void;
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

export function supportsAwg(country: PremiumCountry) {
  return !country.protocols.length || country.protocols.some(p => p.toLowerCase() === "awg");
}

// Country rows belong to the picker and the table only. Never pass them to
// the library store, automatic tests, routing rules, exports or profile edits.
export function premiumCatalog(library: Library | null, status: PremiumStatus | null) {
  const locations = new Map<string, PremiumCountry>();
  if (!library || !status?.saved) return { view: library, locations };
  const managed = library.profiles.find(p => p.id === status.profile_id);
  const countries = status.countries.filter(supportsAwg);
  const names = new Map<string, number>();
  for (const country of countries) {
    const name = countryLabel(country);
    names.set(name, (names.get(name) || 0) + 1);
  }
  const profiles: Profile[] = countries.map(country => {
    const real = country.code === status.country ? managed : undefined;
    const id = real?.id ?? locationKey(country.code);
    const name = countryLabel(country);
    const label = names.get(name)! > 1 ? name + " (" + country.code.toUpperCase() + ")" : name;
    locations.set(id, { ...country, name: label });
    return {
      id, source: premiumSection, group: premiumLabel, server_label: label,
      name: premiumLabel + " " + label, protocol: "amneziawg", transport: "udp",
      server: real?.server ?? "", port: real?.port ?? 0, engine: real?.engine ?? "awg",
      warnings: real?.warnings ?? [],
    };
  });
  const subscription: Subscription = {
    id: premiumSection, kind: "premium", name: premiumLabel, server: "",
    expires_at: status.expires ?? "", active: status.native, error: status.issue ?? null,
    revision: 0, refreshed_at: 0,
  };
  // Keep the installed AWG profile available offline even without a catalogue.
  const hidden = managed && (!status.country || locations.has(managed.id)) ? managed.id : null;
  const view: Library = {
    ...library,
    subscriptions: [...library.subscriptions, subscription],
    profiles: [...library.profiles.filter(p => p.id !== hidden), ...profiles],
  };
  return { view, locations };
}
