import { beforeEach, expect, test, vi } from "vitest";
import { call, type Library, type Profile } from "./api";
import { httpsTargets, profileCount, runProfileTests, toolbarTargets } from "./ProfileActions";

vi.mock("./api", async (original) => ({ ...(await original<typeof import("./api")>()), call: vi.fn() }));
vi.mock("./useDialogFocus", () => ({ useDialogFocus: vi.fn() }));

function profile(id: string, protocol: string, server_label = "Болгария"): Profile {
  return {
    id, protocol, server_label, transport: protocol === "vless" ? "xhttp" : "udp",
    server: "private.example.net", name: "vless://secret@private.example.net",
    group: "A", source: null, engine: "xray", port: 28443, warnings: [],
  };
}
const profiles = [
  profile("a", "amneziawg"),
  profile("b", "vless"),
  profile("c", "vless"),
  { ...profile("d", "amneziawg", "Ирландия"), group: "B" },
];
const library: Library = { profiles, subscriptions: [], selected: null, settings: {} as Library["settings"] };
const props = { library, visible: profiles, checked: new Set(["a"]), selected: "a", context: null };
beforeEach(() => vi.mocked(call).mockReset());

test("the confirmation describes the exact number of profiles to delete in Russian", () => {
  expect([1, 2, 5, 11, 12, 21, 24].map(profileCount)).toEqual([
    "1 профиль", "2 профиля", "5 профилей", "11 профилей", "12 профилей", "21 профиль", "24 профиля",
  ]);
});

test("toolbar limits actions to visible selections and distinguishes a list from a single result", () => {
  const visible = profiles.slice(1, 3);
  expect(toolbarTargets(visible, new Set(["a", "c"]))).toEqual({ ids: ["c"], list: false });
  expect(toolbarTargets(visible, new Set(["a"]))).toEqual({ ids: ["b", "c"], list: true });
  expect(toolbarTargets(visible.slice(0, 1), new Set())).toEqual({ ids: ["b"], list: false });
  expect(toolbarTargets([], new Set(["a"]))).toEqual({ ids: [], list: false });
});

test("HTTPS covers selected servers, all visible protocols or the focused group", () => {
  expect(httpsTargets(props)).toEqual(["b", "c", "a"]);
  expect(httpsTargets({ ...props, checked: new Set(["a", "d"]) })).toEqual(["b", "c", "a", "d"]);
  expect(httpsTargets({ ...props, visible: profiles.slice(1, 3), checked: new Set(["b", "c"]) })).toEqual(["b", "c"]);
  expect(httpsTargets({ ...props, checked: new Set() }, "group:B")).toEqual(["d"]);
  expect(httpsTargets({ ...props, context: { x: 1, y: 1, ids: ["b"] } })).toEqual(["b"]);
  expect(httpsTargets({ ...props, context: { x: 1, y: 1, ids: ["b", "d"], origin: "row" } })).toEqual(["b", "d"]);
  expect(httpsTargets({ ...props, context: { x: 1, y: 1, ids: [] } })).toEqual([]);
});

test("HTTPS logs every result, including duplicates, and skips busy profiles", async () => {
  const append = vi.fn(), result = vi.fn();
  vi.mocked(call)
    .mockRejectedValueOnce(new Error("profile_test_in_use"))
    .mockResolvedValueOnce({ ok: true, latency_ms: 37 })
    .mockResolvedValueOnce({ ok: false, error: "test_timeout" });
  await runProfileTests({ library, result }, httpsTargets(props), "delay", append, { current: false }, vi.fn());
  expect(append.mock.calls.map(([text, level]) => [text, level])).toEqual([
    [expect.stringContaining("HTTPS  Болгария (XHTTP)"), "warn"],
    ["HTTPS  Болгария (XHTTP 2)  37 мс", "info"],
    ["HTTPS  Болгария (AWG)  Истекло время проверки.", "error"],
  ]);
  expect(result.mock.calls.map(([id]) => id)).toEqual(["c", "a"]);
  expect(call).toHaveBeenLastCalledWith("test_profile", { id: "a", kind: "delay" });
});

test("no profile links, credentials, endpoints or raw backend messages in the journal", async () => {
  const append = vi.fn(), result = vi.fn();
  const unsafe = { ...library, profiles: [profile("x", "vless", "https://private.example.net/token")] };
  vi.mocked(call).mockRejectedValueOnce("failed https://private.example.net/token password=secret");
  await runProfileTests({ library: unsafe, result }, ["x"], "delay", append, { current: false }, vi.fn());
  expect(append).toHaveBeenCalledWith("HTTPS  Сервер 1 (XHTTP)  Проверка не удалась", "error");
});
