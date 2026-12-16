import { expect, test } from "vitest";
import { zapretIndicator } from "./ZapretStatus";
import {
  defaultAdvanced,
  defaultNetwork,
  defaultZapret,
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
