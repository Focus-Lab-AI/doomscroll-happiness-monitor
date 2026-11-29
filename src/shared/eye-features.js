const MIN_EYE_FPS = 15;

export function newEyeStats() {
  return {
    samples: 0, faceSamples: 0, windowMs: 0, blinks: 0,
    facePresentMs: 0, eyesClosedMs: 0, blinkDurationMs: 0, completedBlinks: 0,
    gazeSamples: 0, gazeX: 0, gazeY: 0, gazeXX: 0, gazeYY: 0,
    gazeShifts: 0, gazeTrackedMs: 0,
    headMotionSquared: 0, headTrackedMs: 0,
    interocularSum: 0, interocularSamples: 0, expressivitySum: 0, expressivitySamples: 0,
    yawns: 0, jawSamples: 0,
  };
}

export function eyeFeatures(stats, timing = stats) {
  const fps = stats.windowMs > 0 ? stats.samples * 1000 / stats.windowMs : null;
  const eyeTiming = fps >= MIN_EYE_FPS;
  const sd = (sum, squares) => stats.gazeSamples >= 2
    ? Math.sqrt(Math.max(0, squares / stats.gazeSamples - (sum / stats.gazeSamples) ** 2))
    : null;
  return {
    samplingFps: fps,
    blinkRate: stats.faceSamples ? stats.blinks * 60000 / stats.windowMs : null,
    meanBlinkDurationMs: eyeTiming && timing.completedBlinks ? timing.blinkDurationMs / timing.completedBlinks : null,
    perclos: eyeTiming && timing.facePresentMs ? timing.eyesClosedMs / timing.facePresentMs : null,
    gazeDispersionX: sd(stats.gazeX, stats.gazeXX),
    gazeDispersionY: sd(stats.gazeY, stats.gazeYY),
    gazeShiftRate: stats.gazeTrackedMs ? stats.gazeShifts * 60000 / stats.gazeTrackedMs : null,
    headMotionEnergy: stats.headTrackedMs ? Math.sqrt(stats.headMotionSquared / stats.headTrackedMs) : null,
    interocularRatio: stats.interocularSamples ? stats.interocularSum / stats.interocularSamples : null,
    expressivity: stats.expressivitySamples ? stats.expressivitySum / stats.expressivitySamples : null,
    yawns: stats.jawSamples ? stats.yawns : null,
  };
}

export function eyeFeaturesForWindow(frames, sessionId, startMs, endMs) {
  const stats = newEyeStats();
  const timing = newEyeStats();
  let windows = 0;
  for (const frame of frames) {
    const row = frame.signals?.eyeStats;
    // Only whole buckets can be combined without counting observations outside the requested window.
    if (frame.sessionId !== sessionId || !row?.windowMs || frame.ts - row.windowMs < startMs || frame.ts >= endMs) continue;
    for (const key of Object.keys(stats)) stats[key] += row[key];
    if (row.samples * 1000 / row.windowMs >= MIN_EYE_FPS) {
      for (const key of ['facePresentMs', 'eyesClosedMs', 'blinkDurationMs', 'completedBlinks']) timing[key] += row[key];
    }
    windows++;
  }
  return { ...eyeFeatures(stats, timing), windows, eyeStats: stats };
}
