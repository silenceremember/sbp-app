import { expect, test } from "vitest";
import { checkMembers, isEntryOnly } from "./chainMembers";

const entry = { id: "b", name: "Entry", engine: "bypass", protocol: "bypass-telemost" };
const custom = { id: "c", name: "Custom", engine: "xray", protocol: "custom" };
const awg = { id: "a", name: "AWG", engine: "amnezia_wg", protocol: "amneziawg" };
const exit = { id: "x", name: "Exit", engine: "xray", protocol: "vless" };
const profiles = [entry, custom, awg, exit];

test("the chain suggests an explicit repair without changing any other hops", () => {
  const ids = ["a","x","b"];
  const result = checkMembers("chain",ids,profiles);
  expect(result?.reordered).toEqual(["b","a","x"]);
  expect(ids).toEqual(["a","x","b"]);
  expect(checkMembers("chain",result!.reordered!,profiles)).toBeNull();
  expect(checkMembers("chain",["x","c","a"],profiles)?.reordered).toEqual(["c","x","a"]);
});

test("chain validation matches the runtime: AWG can have an upstream, custom and bypass cannot", () => {
  expect(isEntryOnly(awg)).toBe(false);
  expect(checkMembers("chain",["x","a"],profiles)).toBeNull();
  const both = checkMembers("chain",["b","a","c"],profiles);
  expect(both?.message).toContain("только один");
  expect(both?.reordered).toBeUndefined();
  expect(checkMembers("policy",["x","c","b"],profiles)).toBeNull();
});

test("empty, repeated, missing or excessive members are flagged before submitting", () => {
  for(const protocol of ["chain","policy"]) {
    for(const ids of [[],["a","a"],["x","missing"],Array.from({length:33},(_,i)=>String(i))]){
      expect(checkMembers(protocol,ids,profiles)?.message).toBeTruthy();
    }
  }
});
