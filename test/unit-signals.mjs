import { newWindow, accumulate, flush } from '../src/offscreen/signals.js';
import { eyeFeaturesForWindow } from '../src/shared/eye-features.js';
const assert = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok', m); };
const cat = (o) => ({ faceBlendshapes: [{ categories: Object.entries(o).map(([categoryName, score]) => ({ categoryName, score })) }], facialTransformationMatrixes: [{ data: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] }] });
const w = newWindow();
const open = cat({ eyeBlinkLeft: 0.05, eyeBlinkRight: 0.05, browDownLeft: 0.2, browDownRight: 0.4 });
const closed = cat({ eyeBlinkLeft: 0.9, eyeBlinkRight: 0.8 });
for (const r of [open, open, closed, closed, open, open, closed, open, { faceBlendshapes: [] }]) accumulate(w, r);
const out = flush(w);
assert(out.samples === 9 && out.faceSamples === 8, `samples ${out.samples}/${out.faceSamples}`);
assert(out.blinks === 2, `blinks counted with hysteresis: ${out.blinks}`);
assert(Math.abs(out.browDown - (0.3 * 5) / 8) < 1e-9, `browDown mean ${out.browDown}`);
assert(out.facePresence === 8 / 9, 'face presence');
assert(out.blinkRate > 0 && out.lookAway === 0, `blinkRate ${out.blinkRate.toFixed(1)}/min lookAway ${out.lookAway}`);

const near = (actual, expected, label) => assert(actual != null && Math.abs(actual - expected) < 1e-8, `${label}: ${actual}`);
const sample = ({ blink = 0, jawOpen = 0, x = 0, y = 0, roll = 0 } = {}) => {
  const result = cat({ eyeBlinkLeft: blink, eyeBlinkRight: blink, jawOpen, _neutral: 1 });
  const landmarks = Array(478).fill({ x: 0.5, y: 0.5 });
  const c = Math.cos(roll), s = Math.sin(roll);
  const point = (px, py) => ({ x: 0.5 + px * c - py * s, y: 0.5 + px * s + py * c });
  for (const [a, b, iris, center] of [[33, 133, 468, -0.17], [362, 263, 473, 0.17]]) {
    landmarks[a] = point(center - 0.05, 0);
    landmarks[b] = point(center + 0.05, 0);
    landmarks[iris] = point(center + 0.1 * x, 0.1 * y);
  }
  result.faceLandmarks = [landmarks];
  result.facialTransformationMatrixes[0].data = [c,s,0,0, -s,c,0,0, 0,0,1,0, 0,0,0,1];
  return result;
};
const blank = { faceBlendshapes: [] };
const first = newWindow(1000);
const second = newWindow(1250, first.tracking);
for (const [i, res] of [sample(), sample({ x: 0.2, y: 0.2 }), sample({ x: 0.2, y: 0.2, roll: Math.PI / 180 }),
  sample({ blink: 0.9, jawOpen: 0.8 }), sample({ blink: 0.9, jawOpen: 0.7 })].entries()) {
  accumulate(first, res, 1000 + i * 50);
}
const a = flush(first, 1250);
near(a.samplingFps, 20, 'achieved sampling FPS');
near(a.perclos, 0.25, 'PERCLOS is measured in tracked milliseconds');
assert(a.meanBlinkDurationMs === null, 'ongoing blink has no duration yet');
near(a.gazeDispersionX, Math.sqrt(2) / 15, 'iris x dispersion');
near(a.gazeDispersionY, Math.sqrt(2) / 15, 'iris y dispersion including rotated landmarks');
near(a.gazeShiftRate, 600, 'one gaze shift per 100 ms of gaze tracking');
near(a.headMotionEnergy, Math.sqrt(200), 'head motion RMS angular speed');
near(a.interocularRatio, 0.34, 'interocular span / frame width');
near(a.expressivity, 5.1 / 15, 'mean non-neutral blendshape activity');
assert(a.yawns === 1, 'sustained jaw opening counts as one yawn proxy');
for (const [i, res] of [sample({ jawOpen: 0.8 }), blank, blank, sample({ x: -0.2 }), sample({ x: -0.2 })].entries()) {
  accumulate(second, res, 1250 + i * 50);
}
const b = flush(second, 1500);
near(b.meanBlinkDurationMs, 100, 'completed blink spanning windows is measured once');
assert(b.blinks === 0 && b.yawns === 0, 'blink and yawn onset counts do not repeat across windows');
assert(b.eyeStats.gazeTrackedMs === 50 && b.eyeStats.facePresentMs === 50, 'missing face breaks time and motion links');

const slow = newWindow(1500);
for (const [i, res] of [sample(), sample({ blink: 0.9 }), sample()].entries()) accumulate(slow, res, 1500 + i * 100);
const c = flush(slow, 1800);
assert(c.samplingFps === 10 && c.perclos === null && c.meanBlinkDurationMs === null, 'slow windows withhold fatigue timing');
assert(c.eyeStats.completedBlinks === 1 && c.eyeStats.eyesClosedMs === 100, 'slow windows still store additive observations');

const frame = (ts, signals, sessionId = 'session') => ({ ts, sessionId, signals });
const rows = [frame(1250, a), frame(1500, b), frame(1800, c), frame(1500, b, 'other'), frame(1100, { blinkRate: out.blinkRate })];
const joined = eyeFeaturesForWindow(rows, 'session', 1000, 1801);
assert(joined.windows === 3 && joined.yawns === 1, 'join skips older records and other sessions');
near(joined.meanBlinkDurationMs, 100, 'join combines valid blink timing');
near(joined.perclos, 0.2, 'join pools eye timing and ignores low-FPS bucket');
near(joined.gazeDispersionX, Math.sqrt(0.16 / 8), 'join reconstructs dispersion across buckets');
assert(eyeFeaturesForWindow(rows, 'session', 1001, 1500).windows === 0, 'join excludes overlapping left bucket and the right boundary');
assert(eyeFeaturesForWindow(rows, 'absent', 1000, 1801).samplingFps === null, 'empty join has no measurements');
