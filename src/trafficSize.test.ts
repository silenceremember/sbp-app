import { describe, expect, it } from "vitest";
import { formatBytes } from "./trafficSize";

describe("traffic counters", () => {
  it("uses short units and Russian decimals across rates and totals", () => {
    expect(formatBytes(0)).toBe("0 Б");
    expect(formatBytes(1023)).toBe("1\u00a0023 Б");
    expect(formatBytes(1024)).toBe("1 КБ");
    expect(formatBytes(1.5 * 1024 ** 2)).toBe("1,5 МБ");
    expect(formatBytes(160.9 * 1024 ** 3)).toBe("161 ГБ");
    expect(formatBytes(2.26 * 1024 ** 4)).toBe("2,3 ТБ");
  });
  it("keeps rounded counters short near powers of 1024", () => {
    expect(formatBytes(1024 ** 2 - 1)).toBe("1 МБ");
    expect(formatBytes(1024 ** 4 - 1)).toBe("1 ТБ");
    expect(formatBytes(2 ** 64)).toBe("16 ЭБ");
  });
  it("never displays invalid or negative readings", () => {
    for (const value of [-1, NaN, Infinity]) expect(formatBytes(value)).toBe("0 Б");
  });
});
