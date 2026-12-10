import { runVisualAnalysis } from './sceneDetector.js';

export async function detectMotion(videoPath, options = {}) {
  const visual = options.precomputedVisual || (await runVisualAnalysis(videoPath, options));
  const bins = visual.bins || [];

  // Compute local motion surge relative to a 5-second rolling baseline
  const WINDOW = 10;
  const motionBins = bins.map((b, i) => {
    const startW = Math.max(0, i - Math.floor(WINDOW / 2));
    const endW = Math.min(bins.length, i + Math.ceil(WINDOW / 2));
    let sum = 0;
    for (let j = startW; j < endW; j++) sum += bins[j].motion;
    const baseline = sum / Math.max(1, endW - startW);
    const surge = Math.max(0, b.motion - baseline);
    const combined = Math.min(1, b.motion * 0.72 + surge * 1.4);

    return {
      t: b.t,
      rawMotion: b.motion,
      motionSurge: Number(surge.toFixed(4)),
      motionIntensity: Number(combined.toFixed(4)),
      cx: b.cx,
      cy: b.cy
    };
  });

  return {
    sampledFrames: visual.sampledFrames || 0,
    motionBins
  };
}
