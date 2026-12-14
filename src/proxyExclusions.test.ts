import { expect, test } from "vitest";
import { mergeProxyExclusions } from "./proxyExclusions";

const draft = { proxy_bypass: "localhost;*.Test;127.*", proxy_bypass_local: false };

test("keeps local edits, merges Windows addresses once and moves local names to the switch", () => {
  const result = mergeProxyExclusions(draft, " LOCALHOST ; *.test;*.New;*.NEW; <LOCAL>;;");
  expect(result).toEqual({
    patch: { proxy_bypass: "localhost;*.Test;127.*;*.New", proxy_bypass_local: true },
    added: 1,
    localAdded: true,
  });
  expect(mergeProxyExclusions(result.patch, "*.new;<local>")).toEqual({
    patch: result.patch,
    added: 0,
    localAdded: false,
  });
});

test("applies the Rust UTF-8 byte limit before changing the draft", () => {
  const value = { ...draft, proxy_bypass: "я".repeat(8192) };
  expect(mergeProxyExclusions(value, "").patch).toEqual(value);
  expect(() => mergeProxyExclusions(value, "*.test")).toThrow("16 384");
  expect(value.proxy_bypass).toHaveLength(8192);
});
