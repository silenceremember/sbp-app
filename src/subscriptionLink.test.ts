import { expect, test } from "vitest";
import { happDefault, happRequest, isSubscriptionLink, subscriptionTarget } from "./subscriptionLink";
import { errorText } from "./api";

test("Discord brackets are removed without dropping the mirror list or either certificate", () => {
  const url = "https://a.test:9443/linker/s/" + "x".repeat(43) + "/manifest.json#sha256="
    + "a".repeat(64) + "&mirror=b.test:9443," + "b".repeat(64);
  expect(subscriptionTarget("<" + url + ">")).toBe(url);
  expect(subscriptionTarget("sbp://import?url=" + encodeURIComponent(url))).toBe(url);
});

test("direct links, Windows activation and Telegram use the same intact HTTPS URL", () => {
  const url = "https://example.test:9443/linker/s/a%2Fb/manifest.json?key=a+b&k=%25#sha256=" + "a".repeat(64);
  for (const prefix of ["sbp://import?url=", "sbp://import/?url=", "https://silenceremember.github.io/sbp-app/#url="]) {
    expect(subscriptionTarget(prefix + encodeURIComponent(url))).toBe(url);
  }
  expect(subscriptionTarget(url)).toBe(url);
});

test("subscription shortcuts reject malformed data and other schemes", () => {
  const prefix = "sbp://import?url=";
  for (const unsafe of ["http://example.test", "file:///test", "https://example.test:0", "https://user@example.test", "https://exam\nple.test", "https://example.test/%xz", "sbp://import?url=x"]) {
    expect(() => subscriptionTarget(prefix + encodeURIComponent(unsafe))).toThrow("invalid_import_link");
  }
  expect(() => subscriptionTarget(prefix + "%xxxx")).toThrow("invalid_import_link");
  expect(() => subscriptionTarget(prefix + "https://example.test&url=two")).toThrow("invalid_import_link");
});

test("Happ add links preserve the exact signed HTTPS address", () => {
  const url = "https://provider.test/a%2Fb/t?x=%2520&key=a+b&y=%2B";
  for (const text of ["happ://add/" + url, "HAPP://ADD/" + encodeURIComponent(url), "<happ://add/" + url + ">"]) {
    expect(isSubscriptionLink(text)).toBe(true);
    expect(subscriptionTarget(text)).toBe(url);
    expect(happDefault(text)).toBe(true);
  }
  expect(happDefault(url)).toBe(false);
  expect(happDefault(url, true)).toBe(true);
});

test("plain URLs leave format negotiation to the first import regardless of hostname", () => {
  for (const url of ["<https://HAPP.EXAMPLE/sub>", "https://other.test/?mode=happ://add/"]) {
    const mode = happDefault(url);
    expect(mode).toBe(false);
    expect(happRequest(mode, undefined, false)).toBeUndefined();
    expect(happRequest(mode, true, false)).toBe(true);
    expect(happRequest(mode, false, false)).toBe(false);
    expect(happRequest(mode, undefined, true)).toBe(false);
    expect(happRequest(happDefault(url, true), undefined, true)).toBe(true);
  }
});

test("Happ wrappers request Happ unless explicitly disabled, unrelated imports ignore the switch", () => {
  const wrapped = happDefault("happ://add/https://other.test/sub");
  expect(happRequest(wrapped, undefined, false)).toBe(true);
  expect(happRequest(wrapped, false, false)).toBe(false);
  expect(happRequest(undefined, true, false)).toBeUndefined();
});

test("ordinary profiles, SBP and Amnezia have no Happ switch", () => {
  const url = "https://panel.test/linker/s/" + "a".repeat(43) + "/manifest.json#sha256=" + "a".repeat(64);
  for (const text of [url, "sbp://import?url=" + encodeURIComponent(url), "happ://add/" + url, "vpn://example", "vless://example", "https://", "https://one.test\nhttps://two.test"]) {
    expect(happDefault(text, true)).toBeUndefined();
  }
});

test("Happ only unwraps HTTPS subscription links, with a specific error for encrypted keys", () => {
  for (const url of ["http://example.test", "file:///test", "https://example.test:0", "https://u@provider.test", "https://example.test/%xz", "happ://add/https://example.test", "https://exam\nple.test", "%xxxx", ""]) {
    expect(() => subscriptionTarget("happ://add/" + url)).toThrow("invalid_import_link");
    expect(() => subscriptionTarget("happ://add/" + encodeURIComponent(url))).toThrow("invalid_import_link");
  }
  for (const text of ["happ://crypt/qa", "HAPP://crypto3/qa"]) {
    expect(isSubscriptionLink(text)).toBe(true);
    expect(happDefault(text)).toBeUndefined();
    expect(() => subscriptionTarget(text)).toThrow("unsupported_happ_subscription");
  }
  expect(errorText("unsupported_happ_subscription")).toMatch(/Happ.*HTTPS/);
});
