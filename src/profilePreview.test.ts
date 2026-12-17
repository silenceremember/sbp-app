import { expect, test } from "vitest";
import { errorText } from "./api";
import { profilePreview } from "./profilePreview";

test.each(["\n", "\r\n", "\r"])("removes account comments from a device file with %j endings", (eol) => {
  const clean = [
    "[Interface]",
    "Address = 10.1.0.2/32",
    "# Keep this comment",
    "",
    "[Peer]",
    "Endpoint = example.org:443",
    "",
  ].join(eol);
  const file = [
    "  # Account vpn://example",
    "[Interface]  # VPN://example",
    "Address = 10.1.0.2/32",
    "# Keep this comment",
    "  ; subscription VpN://example",
    "",
    "[Peer]",
    "# vpn://example",
    "Endpoint = example.org:443 # key vPN://example",
    "",
  ].join(eol);
  expect(profilePreview(file)).toEqual(clean);
  expect(profilePreview(clean)).toEqual(clean);
});

test("keeps ordinary comments, empty lines and a missing final newline", () => {
  const input = "\uFEFF# My profile\r\n\n; vpn://example\r\n[Interface]\n[Peer]\r\nEndpoint=example.org:443#VPN://example";
  expect(profilePreview(input)).toBe("\uFEFF# My profile\r\n\n[Interface]\n[Peer]\r\nEndpoint=example.org:443");
});

test.each([
  "vpn://example",
  "vpn://example#VPN://text",
  "https://example.org/link#vpn://text",
  "vless://example.org:443#vpn://text",
  '{"name":"[Interface] # vpn://example"}',
  "# vpn://example\nproxies: []",
  "[Interface]\nAddress=10.1.0.2/32 # local",
  "[Interface]\n[Peer]\nEndpoint=example.org:443",
])("leaves other import text intact: %s", (source) => {
  expect(profilePreview(source)).toBe(source);
});

test("the full subscription key error points to a per-connection file", () => {
  expect(errorText("amnezia_subscription_key")).toContain(".conf");
});
