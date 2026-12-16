import { describe, expect, it } from "vitest";
import { moveDivider, restoreWidths } from "./ColumnResize";

describe("column geometry", () => {
  const initial = [140, 180, 90, 150];
  const limits = [100, 100, 80, 110];
  it("uses the nearest available space without growing the table", () => {
    expect(moveDivider(initial, limits, 1, 25)).toEqual([140, 205, 80, 135]);
    expect(moveDivider(initial, limits, 1, -999)).toEqual([100, 100, 210, 150]);
    expect(moveDivider(initial, limits, 1, 999)).toEqual([140, 230, 80, 110]);
    expect(moveDivider(initial, limits, 1, 0)).toEqual(initial);
    expect(initial).toEqual([140, 180, 90, 150]);
  });
  it("distributes only the space remaining above minimum widths", () => {
    expect(restoreWidths([.1, .2, .3, .4], limits, 490)).toEqual([110, 120, 110, 150]);
    expect(restoreWidths([.1, .2, .3, .4], limits, 380)).toBeNull();
  });
  it("rejects malformed or obsolete layouts", () => {
    for (const saved of [[1], [1, 1, 1, 1], [1, 0, -.2, .2], [NaN, 0, 0, 1]]) {
      expect(restoreWidths(saved, limits, 500)).toBeNull();
    }
  });
});
