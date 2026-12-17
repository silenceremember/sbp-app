import { describe, expect, it } from "vitest";
import type { Library, Profile, Settings } from "./api";
import type { PremiumStatus } from "./PremiumDialog";
import { connectionSections } from "./connections";
import { countryAliases, pendingLocation, premiumCatalog, premiumDeviceCount, premiumSection } from "./premiumCatalog";

const local: Profile = {
  id: "local", name: "Личный", group: "Amnezia Premium", server: "personal.example.invalid",
  port: 1234, source: null, protocol: "amneziawg", engine: "awg", warnings: [],
};
const managed: Profile = { ...local, id: "installed", name: "Из подписки", server: "managed.example.invalid" };
const library: Library = {
  profiles: [local], selected: null, subscriptions: [], settings: {} as Settings,
};
const account: PremiumStatus = {
  saved: true, native: true, countries: [
    { code: "nl", name: "Netherlands", protocols: ["AWG"] },
    { code: "de", name: "Германия", protocols: [] },
    { code: "fr", name: "Франция", protocols: ["OpenVPN"] },
  ], devices: [], active: 0, limit: 7,
};

describe("Premium server directory", () => {
  it("only reports zero when Amnezia confirms the account has no devices", () => {
    expect(premiumDeviceCount(account)).toBe(0);
    expect(premiumDeviceCount({ ...account, active: undefined })).toBeUndefined();
    expect(premiumDeviceCount({ ...account, native: false })).toBeUndefined();
    expect(premiumDeviceCount({ ...account, issue: "premium_timeout" })).toBeUndefined();
    expect(premiumDeviceCount({ ...account, active: 3 })).toBe(3);
  });

  it("keeps all occupied slots including those not shown in a partial list", () => {
    const devices = [{ id: "local", name: "ПК", location: "DE", last_seen: "", current: true, file: false }];
    expect(premiumDeviceCount({ ...account, devices, active: undefined })).toBe(1);
    expect(premiumDeviceCount({ ...account, devices, active: 0 })).toBe(1);
    expect(premiumDeviceCount({ ...account, devices, active: 3 })).toBe(3);
  });

  it("keeps country rows out of the stored library and separates a group with the same name", () => {
    const { view, locations } = premiumCatalog(library, account);
    expect(library.profiles).toEqual([local]);
    expect(library.subscriptions).toEqual([]);
    expect(locations.size).toEqual(2);
    expect([...locations.keys()].every(pendingLocation)).toBe(true);
    const sections = connectionSections(view!, view!.profiles);
    expect(sections.find(s => s.key === premiumSection)?.servers.map(s => s.label))
      .toEqual(["Нидерланды", "Германия"]);
    expect(sections.find(s => s.key === "group:Amnezia Premium")?.servers[0].profiles).toEqual([local]);
    expect(countryAliases(account.countries[0])).toContain("Netherlands");
    expect(premiumCatalog(library, null).view).toBe(library);
  });

  it("collapses only the installed, managed profile into its selected country", () => {
    const lib = { ...library, selected: managed.id, profiles: [local, managed] };
    const saved = { ...account, country: "nl", profile_id: managed.id };
    const { view, locations } = premiumCatalog(lib, saved);
    expect(locations.get(managed.id)?.code).toBe("nl");
    expect(view?.profiles).toHaveLength(3);
    expect(view?.profiles.filter(p => p.id === managed.id)).toMatchObject([
      { server: managed.server, port: managed.port, source: premiumSection },
    ]);
    const switched = premiumCatalog(lib, { ...saved, country: "de" });
    expect(switched.locations.get(managed.id)?.code).toBe("de");
    expect(switched.view?.profiles.filter(p => p.server === managed.server)).toHaveLength(1);
    expect(premiumCatalog(lib, account).view?.profiles).toContain(managed);
    expect(premiumCatalog(lib, { ...saved, countries: [], issue: "premium_network" }).view?.profiles).toContain(managed);
    expect(premiumCatalog(lib, { ...saved, country: undefined }).view?.profiles).not.toContain(managed);
  });

  it("separates duplicate country names, search codes and routes", () => {
    const countries = ["nl-1", "nl-2"].map(code => ({...account.countries[0], code}));
    const { view } = premiumCatalog(library, { ...account, countries });
    const section = connectionSections(view!, view!.profiles).find(s => s.key === premiumSection);
    expect(section?.servers.map(s => s.label)).toEqual(["Нидерланды (NL-1)", "Нидерланды (NL-2)"]);
  });
});
