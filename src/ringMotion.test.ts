import { describe, expect, it } from "vitest";
import { createRingMotion, type Phase } from "./ringMotion";

const point = {at: 1000, down: 1 << 20, up: 0};
for (const large of [true, false]) {
  describe(large ? "compact ring" : "desktop ring", () => {
    it("keeps every tick continuous through fast starts, cancellations and retries", () => {
      const motion = createRingMotion(large);
      const visible = () => motion.bars.map(({ gain, tint, alpha }) => [gain, tint, alpha]);
      motion.step(0, "off", undefined, false);
      const idle = visible();
      for (const [at, next] of [[100, "connecting"], [205, "active"], [333, "off"],
        [449, "connecting"], [860, "active"], [1470, "off"]] as [number, Phase][]) {
        const before = visible();
        motion.step(at, next, next === "active" ? point : undefined, false);
        expect(visible()).toEqual(before);
        motion.step(at + 85, next, next === "active" ? point : undefined, false);
        expect(visible()).not.toEqual(before);
      }
      expect(motion.step(2010, "off", undefined, false).animate).toBe(false);
      expect(visible()).toEqual(idle);
    });
    it("eases data bursts independently, goes idle on stale data and honours reduced motion", () => {
      const motion = createRingMotion(large);
      const gain = (side: number) => motion.bars.filter(b => b.side === side).reduce((a,b) => a + b.gain, 0);
      motion.step(0, "active", undefined, false);
      motion.step(1000, "active", point, false);
      expect(gain(-1)).toBe(0);
      motion.step(1120, "active", point, false);
      const partial = gain(-1);
      expect(partial).toBeGreaterThan(0);
      motion.step(1500, "active", point, false);
      expect(gain(-1)).toBeGreaterThan(partial);
      expect(gain(1)).toBe(0);
      motion.step(5000, "active", point, false);
      expect(motion.step(5400, "active", point, false).animate).toBe(false);
      expect(gain(-1)).toBe(0);
      expect(motion.step(5500, "active", {at:5500, down:0, up:1<<20}, true).animate).toBe(false);
      expect(gain(1)).toBeGreaterThan(0);
      expect(motion.step(5501, "off", undefined, true).animate).toBe(false);
      expect(gain(1)).toBe(0);
    });
  });
}
