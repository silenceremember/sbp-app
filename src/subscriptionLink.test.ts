import { expect, test } from "vitest";
import { subscriptionTarget } from "./subscriptionLink";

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
