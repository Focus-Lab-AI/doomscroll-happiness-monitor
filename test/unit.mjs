import { computeMood, sessionStats, dominantExpression, trendLabel } from '../src/shared/mood.js';
import { matchTracked, hostnameFromUrl, normalizeDomain } from '../src/shared/settings.js';
import { CHECKIN_ATTENTION, checkinDelayMs, checkinFeatureWindow, precedingSitting } from '../src/shared/checkins.js';
import { activityBatch, scrollFeaturesForWindow } from '../src/shared/scroll.js';
const assert = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok', m); };
assert(computeMood({ happy: 1 }) === 1, 'happy=1 -> +1');
assert(computeMood({ sad: 0.5, angry: 0.5 }) === -1, 'sad+angry -> -1');
assert(computeMood({ neutral: 1 }) === 0, 'neutral -> 0');
assert(dominantExpression({ neutral: 0.2, happy: 0.7, sad: 0.1 }) === 'happy', 'dominant');
const t0 = 1e12;
const frames = [];
for (let i = 0; i < 30; i++) frames.push({ ts: t0 + i * 3000, faceFound: true, mood: -0.5 + i / 30, expressions: { happy: i / 30 } });
frames.push({ ts: t0 + 99000, faceFound: false, mood: null });
const st = sessionStats(frames);
assert(st.n === 30 && st.total === 31, 'counts');
assert(st.label === 'improving' && st.delta > 0.5, 'trend improving ' + st.delta.toFixed(2));
assert(Math.abs(st.slopePerMin - (1 / 30) / 0.05) < 1e-6, 'slope per minute ' + st.slopePerMin);
assert(sessionStats([]).label === 'no data', 'empty');
assert(trendLabel(-0.2) === 'declining', 'declining');
const doms = ['youtube.com', 'x.com', 'Reddit.com'];
assert(matchTracked(hostnameFromUrl('https://www.youtube.com/watch?v=1'), doms) === 'youtube.com', 'youtube www');
assert(matchTracked(hostnameFromUrl('https://m.youtube.com/'), doms) === 'youtube.com', 'youtube subdomain');
assert(matchTracked(hostnameFromUrl('https://notx.com/'), doms) === null, 'no suffix false positive');
assert(matchTracked(hostnameFromUrl('https://old.reddit.com/r/a'), doms) === 'reddit.com', 'case-insensitive');
assert(matchTracked(hostnameFromUrl('chrome://extensions'), doms) === null, 'chrome url');
assert(normalizeDomain(' https://www.TikTok.com/foo ') === 'tiktok.com', 'normalize');

const checkin = { sessionId: 's1', promptedAt: 150000, ts: 155000 };
assert(JSON.stringify(CHECKIN_ATTENTION) === '["engaged","drifting","autopilot"]', 'shared attention codes');
assert(String(checkinFeatureWindow(checkin)) === '30000,150000', 'feature window is 2 minutes before the prompt, not the answer');
assert(checkinDelayMs(15, () => 0) === 720000 && checkinDelayMs(15, () => 1) === 1080000, 'random delay has ±20% jitter');
const previous = precedingSitting([{ startedAt: 0, endedAt: 80 }, { startedAt: 110, endedAt: 130 }, { startedAt: 150, endedAt: 160 }], 180, 25);
assert(previous.start === 110 && previous.activeMs === 30, 'sitting includes joined session time, not intervening gaps');
const batch = (batchStartedAt, extra = {}) => activityBatch({
  batchStartedAt, ts: batchStartedAt + 5000, visibility: 'visible', scrollDownPx: 0, scrollUpPx: 0,
  viewportDistance: 0, reversals: 0, clicks: 0, keys: 0, ...extra,
}, 's1');
const scroll = batch(30000, { scrollDownPx: 500, scrollUpPx: -100, viewportDistance: 1.2, reversals: 1, burstDurationsMs: [80, 20], interBurstPausesMs: [240, 400] });
const idle = batch(145000);
const overlap = batch(146000, { scrollDownPx: 900 });
const legacy = { sessionId: 's1', ts: 80000, scrollPx: 100, clicks: 1, keys: 2 };
const features = (rows) => scrollFeaturesForWindow(rows, checkin.sessionId, ...checkinFeatureWindow(checkin));
const summary = features([scroll, idle, overlap, legacy, { ...scroll, sessionId: 'other' }]);
assert(scroll.scrollPx === 600 && scroll.burstCount === 2 && scroll.medianPauseMs === 320 && scroll.maxPauseMs === 400, 'batch keeps signed and chart-compatible distances plus burst and pause stats');
assert(summary.coveredBatches === 2 && summary.legacyBatches === 1 && summary.foregroundMs === 10000 && summary.scrollPx === 700 && summary.totalBurstMs === 100 && summary.clicks === 1, 'window includes zero heartbeats and legacy totals while dropping overlaps and other sessions');
assert(features([idle]).burstCount === 0 && features([legacy]).burstCount === null, 'recorded zero is distinct from missing burst metrics');
assert(!batch(35000, { visibility: 'hidden' }), 'hidden activity is rejected');
