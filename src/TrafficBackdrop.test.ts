import { describe, expect, it } from "vitest";
import { trafficCurve, trafficRate, type TrafficPoint } from "./TrafficBackdrop";
describe("traffic sampling", () => {
  it("resets the speed on profile switch even if both counters increased", () => {
    const first = { profile: "a", at: 1000, sent: 120, received: 850, active: true };
    const next = { profile: "b", at: 2000, sent: 300, received: 2000, active: true };
    expect(trafficRate(first, next)).toEqual({ at: 2000, down: 0, up: 0 });
    expect(trafficRate(next, { ...next, at: 2500, received: 2512 }))
      .toEqual({ at: 2500, down: 1024, up: 0 });
  });
  it("uses elapsed time for delayed polls and suppresses reconnect/reset spikes", () => {
    const start = { at: 1000, sent: 100, received: 500, active: true };
    expect(
      trafficRate(start, { at: 3000, sent: 300, received: 2500, active: true }),
    ).toEqual({ at: 3000, up: 100, down: 1000 });
    expect(
      trafficRate(start, { at: 4000, sent: 0, received: 0, active: true }).down,
    ).toBe(0);
    expect(
      trafficRate(
        { ...start, active: false },
        { at: 4000, sent: 9000, received: 9000, active: true },
      ).up,
    ).toBe(0);
    expect(trafficRate(start, { ...start, at: 1000 }).down).toBe(0);
  });
});

describe("traffic history", () => {
  const reading = (at: number, down: number): TrafficPoint => ({ at, down, up: 0 });

  it("does not paint an idle series and never rescales past traffic for a new peak", () => {
    const points = [reading(0, 0), reading(1000, 1000), reading(2210, 8192), reading(3600, 0)];
    expect(trafficCurve(points, "up")).toEqual([]);
    const before = trafficCurve(points, "down");
    const after = trafficCurve([...points, reading(4500, 1024 ** 3)], "down");
    expect(after.filter((k) => k.at < 4500)).toEqual(before.filter((k) => k.at < 4500));
    expect(after.at(-1)?.level).toBe(1);
    expect(after[0]).toEqual({ at: 1000, level: 0, slope: 0 });
  });

  it("blends short bursts with a continuous tangent and settles back to silence", () => {
    const burst = trafficCurve([reading(0, 65536), reading(1000, 0)], "down");
    expect(burst[1].level).toBeGreaterThan(0);
    expect(burst[1].slope).toBeGreaterThan(0);
    expect(burst[2].slope).toBeLessThan(0);
    expect(burst.at(-1)).toMatchObject({ level: 0, slope: 0 });
    expect(trafficCurve([reading(0, 65536), reading(1000, 65536)], "down"))
      .toEqual(trafficCurve([reading(0, 65536)], "down"));
  });
});
