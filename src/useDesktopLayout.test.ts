import { describe, expect, it } from "vitest";
import { fitFrame, layoutFrame } from "./useDesktopLayout";

describe("desktop window geometry", () => {
  const normal = { x: 100, y: 80, width: 1220, height: 780, scale: 1, maximized: false };
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };

  it("centres a phone-sized window and restores the original rectangle", () => {
    expect(layoutFrame(workArea, 1, normal, true)).toEqual({
      x: 500, y: 70, width: 420, height: 800,
    });
    expect(layoutFrame(workArea, 1, normal, false)).toEqual({
      x: 100, y: 80, width: 1220, height: 780,
    });
  });

  it("keeps the taskbar clear and rounds physical coordinates at fractional DPI", () => {
    expect(layoutFrame({ x: 0, y: 0, width: 1536, height: 915 }, 1.25, normal, true)).toEqual({
      x: 448, y: 0, width: 525, height: 915,
    });
  });

  it("fits a different monitor to the left of the primary screen", () => {
    const area = { x: -2560, y: -70, width: 2560, height: 1390 };
    expect(layoutFrame(area, 1.5, normal, false)).toEqual({
      x: -1830, y: -70, width: 1830, height: 1170,
    });
    expect(fitFrame(area, { x: 0, y: 0, width: 3200, height: 1440 })).toEqual(area);
  });
});
