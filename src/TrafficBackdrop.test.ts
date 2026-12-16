import { describe, expect, it } from "vitest";
import { trafficRate } from "./TrafficBackdrop";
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
