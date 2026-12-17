import { expect, test } from "vitest";
import { zapretEvents, zapretIndicator } from "./ZapretStatus";
import {
  defaultAdvanced,
  defaultNetwork,
  defaultZapret,
  errorText,
  type Settings,
  type ZapretStatus,
} from "./api";
import {
  zapretAction,
  zapretHint,
  zapretNeedsRestart,
  zapretUpdate,
} from "./ZapretSettings";

const installed: ZapretStatus = {
  available: true,
  running: false,
  owned: false,
  version: "2.0.9",
  auto_update: true,
  auto_vpn: false,
  update_error: null,
  latest: null,
  strategies: ["ALT12", "ALT1"],
  active_strategy: null,
};
const selected = { ...defaultZapret, discord: true };

test("Zapret removal logs one state transition and translates failures", () => {
  const removed = { ...installed, available: false, version: "", strategies: [] };
  expect(zapretEvents(installed, removed)).toEqual(["Zapret удалён"]);
  expect(zapretEvents(removed, { ...removed })).toEqual([]);
  expect(zapretEvents(undefined, removed)).toEqual([]);
  expect(errorText("zapret_stop_required")).toContain("Остановите");
  expect(errorText("zapret_remove_failed")).toContain("Не удалось удалить Zapret");
  expect(errorText("zapret_busy")).toContain("Повторите попытку");
});

test("the footer describes only the running process, never draft or installed settings", () => {
  const active = {
    ...installed,
    running: true,
    owned: true,
    active_strategy: "ALT1",
    active_discord: true,
    active_youtube: false,
  };
  expect(zapretIndicator(active)).toMatchObject({ label: "ALT1", state: "on" });
  expect(zapretIndicator(active).hint).toContain("Discord вкл.");
  expect(zapretIndicator(active).hint).toContain("YouTube выкл.");
  expect(zapretIndicator({ ...active, owned: false }).label).toBe("Внешний");
  expect(zapretIndicator({ ...active, running: false }).state).toBe("off");
  expect(zapretIndicator({ ...installed, available: false }).state).toBe(
    "missing",
  );
  expect(zapretIndicator(null).state).toBe("error");
  expect(zapretIndicator(undefined).state).toBe("unknown");
});

test("Zapret hints identify inactive rules and unsaved changes", () => {
  const active = {
    connection_mode: "vpn",
    advanced: { ...defaultAdvanced, zapret: selected },
  } as Settings;
  const changed = (patch: Partial<typeof defaultAdvanced>) => ({
    ...active,
    advanced: { ...active.advanced!, ...patch },
  });
  const off = changed({ zapret: defaultZapret });
  expect(zapretHint(active, active)).toBe("");
  expect(zapretHint(off, off)).toContain("сервис");
  expect(zapretHint(active, off)).toContain("Сохраните");
  expect(zapretHint(changed({ routing_mode: "global" }), active)).toContain(
    "По правилам",
  );
  expect(zapretHint(changed({ default_route: "direct" }), active)).toContain(
    "по умолчанию",
  );
  expect(
    zapretHint(
      changed({ network: { ...defaultNetwork, sniff: false } }),
      active,
    ),
  ).toContain("TUN");
});

test("only known changes to the managed process need a restart", () => {
  const running = { ...installed, running: true, owned: true };
  expect(zapretNeedsRestart(running, selected)).toBe(false);
  expect(
    zapretNeedsRestart({ ...running, active_discord: false }, selected),
  ).toBe(true);
  expect(
    zapretNeedsRestart({ ...running, active_youtube: true }, selected),
  ).toBe(true);
  expect(
    zapretNeedsRestart({ ...running, active_strategy: "ALT1" }, selected),
  ).toBe(true);
  expect(
    zapretNeedsRestart(
      { ...running, active_strategy: "ALT1", owned: false },
      selected,
    ),
  ).toBe(false);
});

test("modified rules stay usable and announce changes once per state", () => {
  const files = ["Discord.txt", "general-ALT12.txt"];
  const modified = { ...installed, rules_changed: files };
  const running = { ...modified, running: true, owned: true };
  const outdated = { ...running, rules_restart: true };
  expect(zapretAction(modified, selected)).toEqual({ command: "start_zapret", disabled: false });
  expect(zapretNeedsRestart(running, selected)).toBe(false);
  expect(zapretNeedsRestart(outdated, selected)).toBe(true);
  expect(zapretNeedsRestart({ ...outdated, owned: false }, selected)).toBe(false);
  expect(zapretEvents(installed, modified)).toEqual([expect.stringContaining("Discord.txt")]);
  expect(zapretEvents(running, outdated)).toEqual([expect.stringContaining("Перезапустите Zapret")]);
  const invalid = { ...outdated, rules_error: "zapret_rules_invalid" };
  expect(zapretEvents(running, invalid)).toEqual([]);
  expect(zapretEvents(invalid, outdated)).toEqual([expect.stringContaining("Перезапустите Zapret")]);
  expect(zapretEvents(outdated, { ...outdated, rules_changed: files.slice().reverse() })).toEqual([]);
});

test("Zapret controls never manage an external or unknown process", () => {
  const external = { ...installed, running: true };
  for (const options of [defaultZapret, selected]) {
    expect(zapretAction(external, options)).toBeNull();
    expect(zapretAction(null, options)).toBeNull();
    expect(zapretAction(undefined, options)).toBeNull();
    expect(zapretAction({ ...external, owned: true }, options)).toEqual({
      command: "stop_zapret",
      disabled: false,
    });
  }
});

test("starting Zapret requires an installed package, an available strategy and at least one service", () => {
  expect(zapretAction({ ...installed, available: false }, selected)).toBeNull();
  for (const options of [defaultZapret, { ...selected, strategy: "gone" }]) {
    expect(zapretAction(installed, options)).toEqual({
      command: "start_zapret",
      disabled: true,
    });
  }
  expect(zapretAction(installed, selected)).toEqual({
    command: "start_zapret",
    disabled: false,
  });
});

test("updates must be newer than the installed release", () => {
  for (const latest of [null, "2.0.8", "2.0.9", "v2.0.9"]) {
    expect(zapretUpdate({ ...installed, latest })).toBeNull();
  }
  expect(zapretUpdate({ ...installed, latest: "2.0.10" })).toBe("2.0.10");
  expect(
    zapretUpdate({ ...installed, available: false, latest: "2.0.10" }),
  ).toBeNull();
});
