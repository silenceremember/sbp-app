export type Phase = "off" | "connecting" | "active";
type Sample = { at: number; down: number; up: number };

// A logarithmic response leaves small transfers visible without clipping broadband peaks.
export function signalLevel(bytes: number) {
  return Math.min(1, Math.log1p(Math.max(0, bytes) / 1024) / Math.log1p(100 * 1024));
}

const mix = (a: number, b: number, f: number) => a + (b - a) * f;
function ease(elapsed: number) {
  const t = Math.max(0, Math.min(1, elapsed));
  return t * t * (3 - 2 * t);
}

export function createRingMotion(large: boolean) {
  const count = large ? 56 : 20;
  const bars = Array.from({ length: count * 2 }, (_, i) => {
    const side = i < count ? -1 : 1;
    const t = (i % count + .5) / count;
    const angle = side * Math.PI * t;
    return {
      angle, side, t, x: Math.sin(angle), y: -Math.cos(angle), weight: Math.sin(Math.PI * t) ** .66,
      gain: 0, tint: 0, alpha: 0, fromGain: 0, fromTint: 0, fromAlpha: 0,
    };
  });
  let previous: Phase | undefined;
  let origin = 0, changedAt = -Infinity;
  let sample: Sample | undefined;
  let rateAt = -Infinity, down = 0, up = 0, fromDown = 0, fromUp = 0;
  let targetDown = 0, targetUp = 0;
  const duration = 380;

  function step(now: number, phase: Phase, point: Sample | undefined, still: boolean) {
    if (!previous) origin = now;
    if (phase !== previous) {
      // Capture the last visible frame, including partially completed transitions.
      changedAt = previous && !still ? now : -Infinity;
      if (phase === "connecting") origin = now;
      previous = phase;
      for (const bar of bars) {
        bar.fromGain = bar.gain;
        bar.fromTint = bar.tint;
        bar.fromAlpha = bar.alpha;
      }
    }
    const live = phase === "active" && point && now - point.at < 4000 ? point : undefined;
    if (live !== sample) {
      sample = live;
      fromDown = down;
      fromUp = up;
      targetDown = signalLevel(live?.down ?? 0);
      targetUp = signalLevel(live?.up ?? 0);
      rateAt = now;
    }
    if (still) changedAt = rateAt = -Infinity;
    const progress = ease((now - changedAt) / duration);
    const rate = ease((now - rateAt) / 340);
    down = mix(fromDown, targetDown, rate);
    up = mix(fromUp, targetUp, rate);
    const time = still ? 0 : (now - origin) / 1000;
    const running = phase === "active" && (down > 0 || up > 0);
    for (const bar of bars) {
      const { side, t, weight } = bar;
      let gain = 0;
      let tint = phase === "active" ? 1 : 0;
      if (phase === "connecting") {
        const crest = (.5 + .5 * Math.cos(bar.angle - time * 3.85)) ** 9;
        gain = crest * .62;
        tint = Math.sqrt(crest);
      } else if (running) {
        const wave = .60 + .21 * Math.sin(t * 18 - time * 4)
          + .13 * Math.cos(t * 42 - time * 5 + side) + .06 * Math.sin(t * 94 + time * 3);
        gain = (side < 0 ? down : up) * weight * wave;
      }
      const alpha = Math.min(1, mix(.55, large ? .36 : .52, tint) + gain * 1.8);
      bar.gain = mix(bar.fromGain, gain, progress);
      bar.tint = mix(bar.fromTint, tint, progress);
      bar.alpha = mix(bar.fromAlpha, alpha, progress);
    }
    const settling = progress < 1 || (rate < 1 && (fromDown !== targetDown || fromUp !== targetUp));
    return {
      animate: !still && (settling || phase === "connecting" || running),
      smooth: settling || phase === "connecting",
    };
  }
  return { bars, step };
}
