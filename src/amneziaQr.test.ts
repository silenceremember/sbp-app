import { expect, test } from "vitest";
import { AmneziaQr, QrError } from "./amneziaQr";
import { isAmneziaInput } from "./subscriptionLink";

function frame(total: number, index: number, payload: string, length = payload.length) {
  const header = new Uint8Array([0x07, 0xc0, total, index, 0, 0, 0, 0]);
  new DataView(header.buffer).setUint32(4, length);
  return btoa(String.fromCharCode(...header) + payload).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const first = "a".repeat(850);
const last = "z".repeat(14);

test("ordinary single and grouped imports keep the expected source", () => {
  const qr = new AmneziaQr();
  expect(qr.read(["<vpn://synthetic>"])).toEqual({ text: "vpn://synthetic" });
  expect(qr.read(["https://example.test/manifest.json"])).toEqual({ text: "https://example.test/manifest.json" });
  expect(qr.read(["vless://a", "trojan://b"])).toEqual({ text: "vless://a\ntrojan://b" });
  expect(qr.read([first])).toEqual({ text: first });
  expect(isAmneziaInput(" <vpn://example> ")).toBe(true);
  expect(isAmneziaInput(first)).toBe(true);
  expect(isAmneziaInput("https://example.test/" + first)).toBe(false);
  expect(isAmneziaInput("vless://a\nvpn://b")).toBe(false);
});

test("reads Qt frames containing Base64URL, full links, JSON or Qt-compressed bytes", () => {
  const qr = new AmneziaQr();
  expect(qr.read([frame(1, 0, "abcd-_")])).toEqual({ text: "vpn://abcd-_" });
  expect(qr.read([frame(1, 0, "vpn://abcd-_")])).toEqual({ text: "vpn://abcd-_" });
  expect(qr.read([frame(1, 0, "{}")])).toEqual({ text: "vpn://e30" });
  expect(qr.read([frame(1, 0, "\0\0\0\xff")])).toEqual({ text: "vpn://AAAA_w" });
  expect(() => qr.read([frame(1, 0, "https://example.test")])).toThrow(QrError);
});

test("supports repeated, unordered and batched frames, forgetting data after use", () => {
  const qr = new AmneziaQr();
  const a = frame(2, 0, first), b = frame(2, 1, last);
  const want = { text: "vpn://" + first + last };
  expect(qr.read([b])).toEqual({ received: 1, total: 2, next: 1 });
  expect(qr.read([b, b])).toEqual({ received: 1, total: 2, next: 1 });
  expect(qr.read([a])).toEqual(want);
  expect(qr.read([b, a])).toEqual(want);
  expect(qr.read([a])).toEqual({ received: 1, total: 2, next: 2 });
  qr.reset();
  expect(qr.read([b])).toEqual({ received: 1, total: 2, next: 1 });
});

test("fails closed on conflicting frames, missing bytes or mixed content", () => {
  const qr = new AmneziaQr();
  for (const bad of [
    frame(0, 0, last), frame(2, 2, last), frame(2, 1, last, 42), frame(2, 0, last),
    frame(2, 0, "b".repeat(850)), frame(3, 1, first), frame(2, 1, first + "x"),
    "https://example.test", "vpn://single", "B8A",
  ]) {
    qr.read([frame(2, 0, first)]);
    expect(() => qr.read([bad])).toThrow(QrError);
    expect(qr.read(["vless://example"])).toEqual({ text: "vless://example" });
  }
  expect(() => qr.read(["vpn://single", "vless://a"])).toThrow(QrError);
  expect(() => qr.read(["vpn://single\nvless://a"])).toThrow(QrError);
  expect(() => qr.read([frame(1, 0, "sample"), "foo"])).toThrow(QrError);
});
