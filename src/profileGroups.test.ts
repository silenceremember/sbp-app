import { expect, test } from "vitest";
import { newDraft, protocols, type Library, type ProfileDraft } from "./api";
import { connectionSections } from "./connections";
import { DemoBackend } from "./demo";
import { defaultImportGroup, groupSuggestions } from "./profileGroups";

test.each([
  ["chain", "Chains"],
  ["policy", "Policy Groups"],
  ["custom", "Configs"],
])("%s gets a suggested group only on creation", (protocol, group) => {
  expect(newDraft(protocol).group).toBe(group);
  expect(newDraft(protocol, "Без группы").group).toBe("Без группы");
  expect(newDraft(protocol, "Проекты").group).toBe("Проекты");
  expect(groupSuggestions([], group)).toEqual(["Без группы", group]);
});

test("regular profiles and links are ungrouped", () => {
  for (const [protocol] of protocols)
    expect(newDraft(protocol).group).toBe("Без группы");
  for (const source of [
    "",
    "socks://example.invalid:1080",
    "[Interface]\nAddress=10.0.0.2",
    '{"outbounds":[{"type":"socks","tag":"One","server":"example.invalid"}]}',
    '{"proxies":[]}',
    "{invalid}",
  ])
    expect(defaultImportGroup(source)).toBe("Без группы");
});

test("custom JSON gets Configs, but imported archives keep their groups", () => {
  expect(defaultImportGroup('{"outbounds":[{"protocol":"socks"}]}')).toBe(
    "Configs",
  );
  expect(defaultImportGroup('{"schema":"sbp.profiles.v1","profiles":[]}')).toBe(
    "",
  );
  expect(defaultImportGroup("sbp-profile://abc")).toBe("");
  expect(
    defaultImportGroup("socks://example.invalid:1080\n sbp-profile://abc"),
  ).toBe("");
});

test("a moved chain keeps its group on edit and subscriptions stay separate", async () => {
  const demo = new DemoBackend();
  const seed = (await demo.call("initialize")) as Library;
  const managed = seed.profiles.filter((p) => p.source);
  expect(managed.length).toBeGreaterThan(0);
  expect(groupSuggestions(managed)).toEqual(["Без группы"]);
  const draft = {
    ...newDraft("chain"),
    name: "Test",
    members: managed.slice(0, 2).map((p) => p.id),
  };
  const saved = (await demo.call("save_profile", { draft })) as Library;
  const id = saved.selected;
  expect(
    connectionSections(saved, saved.profiles).find((s) => s.label === "Chains")
      ?.servers[0].profiles[0].id,
  ).toBe(id);
  for (const group of ["Проекты", "Без группы"]) {
    await demo.call("profile_action", {
      ids: [id],
      action: "group",
      value: group,
    });
    const edited = (await demo.call("get_profile", { id })) as ProfileDraft;
    expect(edited.group).toBe(group);
    expect(edited.members).toEqual(draft.members);
    const updated = (await demo.call("save_profile", {
      draft: edited,
    })) as Library;
    expect(updated.profiles.find((p) => p.id === id)?.group).toBe(group);
    expect(updated.profiles.filter((p) => p.source)).toEqual(managed);
    expect(
      connectionSections(updated, updated.profiles).some(
        (s) => s.label === "Chains",
      ),
    ).toBe(false);
  }
});
