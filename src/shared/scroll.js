export function pauseStats(pauses) {
  if (!pauses.length) return { medianPauseMs: null, maxPauseMs: null };
  const sorted = [...pauses].sort((a, b) => a - b);
  return {
    medianPauseMs: (sorted[sorted.length >> 1] + sorted[(sorted.length - 1) >> 1]) / 2,
    maxPauseMs: sorted[sorted.length - 1],
  };
}

export function activityBatch(msg, sessionId) {
  const { ts, batchStartedAt, visibility, scrollDownPx, scrollUpPx, viewportDistance, reversals, clicks, keys } = msg;
  if (visibility !== 'visible' || !Number.isFinite(batchStartedAt) || !Number.isFinite(ts) || ts <= batchStartedAt) return null;
  const durations = (values) => Array.isArray(values) ? values.filter((x) => Number.isFinite(x) && x >= 0).map(Math.round) : [];
  const burstDurationsMs = durations(msg.burstDurationsMs);
  const interBurstPausesMs = durations(msg.interBurstPausesMs);
  return {
    sessionId, ts, batchStartedAt, visibility, focused: true,
    scrollPx: Math.round(scrollDownPx - scrollUpPx), scrollDownPx, scrollUpPx, viewportDistance, reversals, clicks, keys,
    burstCount: burstDurationsMs.length, burstDurationsMs, interBurstPausesMs, ...pauseStats(interBurstPausesMs),
  };
}

export function scrollFeaturesForWindow(rows, sessionId, startMs, endMs) {
  const result = {
    windowMs: endMs - startMs, foregroundMs: 0, coveredBatches: 0, legacyBatches: 0,
    scrollPx: 0, clicks: 0, keys: 0, scrollDownPx: null, scrollUpPx: null,
    viewportDistance: null, reversals: null, burstCount: null, totalBurstMs: null,
  };
  const pauses = [];
  for (const row of rows) {
    if (row.sessionId !== sessionId) continue;
    const legacy = row.batchStartedAt == null;
    // Don't include partial batches: their events cannot be placed on either side of a window boundary.
    if (legacy ? row.ts < startMs || row.ts >= endMs
      : row.batchStartedAt < startMs || row.ts > endMs || row.visibility !== 'visible' || !row.focused) continue;
    result.scrollPx += row.scrollPx;
    result.clicks += row.clicks;
    result.keys += row.keys;
    if (legacy) { result.legacyBatches++; continue; }
    result.foregroundMs += row.ts - row.batchStartedAt;
    result.coveredBatches++;
    for (const field of ['scrollDownPx', 'scrollUpPx', 'viewportDistance', 'reversals', 'burstCount']) {
      result[field] = (result[field] ?? 0) + row[field];
    }
    result.totalBurstMs = (result.totalBurstMs ?? 0) + row.burstDurationsMs.reduce((sum, ms) => sum + ms, 0);
    pauses.push(...row.interBurstPausesMs);
  }
  return { ...result, ...pauseStats(pauses) };
}
