import { eyeFeatures, newEyeStats } from '../shared/eye-features.js';

let landmarkerPromise = null;
let sampler = null, timer = null;
const BLINK_ON = 0.5, BLINK_OFF = 0.3;
const MAX_SAMPLE_GAP_MS = 100;
const SAMPLE_INTERVAL_MS = 50;
let win = null;
let lastFace = null; // { box: {x,y,width,height} normalized, ts }

// Most recent face box seen by the landmarker (normalized to the video frame), if fresh enough.
export function latestFaceBox(maxAgeMs = 2000) {
  return lastFace && Date.now() - lastFace.ts <= maxAgeMs ? lastFace.box : null;
}

export function newWindow(startedAt = Date.now(), tracking = {}) {
  return { startedAt, tracking, eye: newEyeStats(), sum: { browDown: 0, browInnerUp: 0, mouthPress: 0, jawOpen: 0, eyeSquint: 0, smile: 0, eyeLookDown: 0, lookAway: 0, yaw: 0, pitch: 0, roll: 0 } };
}

export function signalsLoad(delegate = 'GPU') {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      const t0 = performance.now();
      const mp = await import(chrome.runtime.getURL('lib/mediapipe/vision_bundle.mjs'));
      const files = await mp.FilesetResolver.forVisionTasks(chrome.runtime.getURL('lib/mediapipe'));
      const make = (d) => mp.FaceLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: chrome.runtime.getURL('models/face_landmarker.task'), delegate: d },
        runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true,
      });
      let lm, used = delegate;
      try { lm = await make(delegate); } catch (e) { console.warn('[dhm] landmarker', delegate, 'failed, using CPU', e); lm = await make('CPU'); used = 'CPU'; }
      return { lm, delegate: used, loadMs: Math.round(performance.now() - t0) };
    })().catch((e) => { landmarkerPromise = null; throw e; });
  }
  return landmarkerPromise;
}

function bs(cats, name) { const c = cats.find((x) => x.categoryName === name); return c ? c.score : 0; }
function headPose(matrix) {
  // column-major 4x4; R[r][c] = m[c*4+r]
  const m = matrix.data;
  const yaw = Math.atan2(m[8], m[10]) * 180 / Math.PI;
  const pitch = Math.atan2(-m[9], Math.hypot(m[8], m[10])) * 180 / Math.PI;
  const roll = Math.atan2(m[1], m[5]) * 180 / Math.PI;
  return { yaw, pitch, roll };
}

// Eye-local coordinates normalize translation, eye size, and in-plane rotation.
function eyeGeometry(lms, aspect) {
  const eye = (a, b, iris) => {
    const start = lms?.[a], end = lms?.[b], center = lms?.[iris];
    if (!start || !end) return null;
    const dx = end.x - start.x, dy = (end.y - start.y) * aspect;
    const widthSquared = dx * dx + dy * dy;
    if (widthSquared <= 0) return null;
    const x = (start.x + end.x) / 2, y = (start.y + end.y) / 2;
    const ix = center ? center.x - x : 0, iy = center ? (center.y - y) * aspect : 0;
    const gaze = center ? { x: (ix * dx + iy * dy) / widthSquared, y: (iy * dx - ix * dy) / widthSquared } : null;
    return { x, y, gaze };
  };
  const a = eye(33, 133, 468), b = eye(362, 263, 473);
  if (!a || !b) return {};
  return {
    interocularRatio: Math.hypot(a.x - b.x, (a.y - b.y) * aspect),
    gaze: a.gaze && b.gaze ? { x: (a.gaze.x + b.gaze.x) / 2, y: (a.gaze.y + b.gaze.y) / 2 } : null,
  };
}

function trackEyes(w, cats, lms, pose, ts, aspect) {
  const stats = w.eye, track = w.tracking, prev = track.prev;
  const elapsed = prev ? ts - prev.ts : 0;
  const consecutive = elapsed > 0 && elapsed <= MAX_SAMPLE_GAP_MS;
  const dt = consecutive ? ts - Math.max(prev.ts, w.startedAt) : 0;
  const left = cats.find((c) => c.categoryName === 'eyeBlinkLeft')?.score;
  const right = cats.find((c) => c.categoryName === 'eyeBlinkRight')?.score;
  const hasEyes = left !== undefined && right !== undefined;
  const blink = ((left ?? 0) + (right ?? 0)) / 2;
  const closed = hasEyes && left >= 0.8 && right >= 0.8;
  if (dt && prev.hasEyes && hasEyes) {
    stats.facePresentMs += dt;
    if (prev.closed) stats.eyesClosedMs += dt;
  }
  if (!consecutive || !hasEyes || !prev?.hasEyes) track.blinkStarted = null;
  if (!track.eyeClosed && blink > BLINK_ON) {
    track.eyeClosed = true;
    stats.blinks++;
    if (consecutive && hasEyes && prev.hasEyes) track.blinkStarted = ts;
  } else if (track.eyeClosed && blink < BLINK_OFF) {
    track.eyeClosed = false;
    if (track.blinkStarted != null) {
      stats.blinkDurationMs += ts - track.blinkStarted;
      stats.completedBlinks++;
    }
    track.blinkStarted = null;
  }

  const { interocularRatio, gaze: rawGaze } = eyeGeometry(lms, aspect);
  if (interocularRatio !== undefined) {
    stats.interocularSum += interocularRatio;
    stats.interocularSamples++;
  }
  const gaze = blink < BLINK_ON && (!pose || (Math.abs(pose.yaw) <= 25 && Math.abs(pose.pitch) <= 20)) ? rawGaze : null;
  let shift = false;
  if (gaze) {
    stats.gazeSamples++;
    stats.gazeX += gaze.x; stats.gazeXX += gaze.x ** 2;
    stats.gazeY += gaze.y; stats.gazeYY += gaze.y ** 2;
    if (consecutive && prev.gaze) {
      const delta = Math.hypot(gaze.x - prev.gaze.x, gaze.y - prev.gaze.y);
      shift = delta >= 0.12 && delta * 1000 / elapsed >= 1.8;
      if (shift && !prev.shift) stats.gazeShifts++;
      stats.gazeTrackedMs += dt;
    }
  }
  if (dt && prev.pose && pose) {
    const squared = ['yaw', 'pitch', 'roll'].reduce((sum, axis) => {
      const delta = ((pose[axis] - prev.pose[axis] + 540) % 360) - 180;
      return sum + (delta * 1000 / elapsed) ** 2;
    }, 0);
    stats.headMotionSquared += squared * dt;
    stats.headTrackedMs += dt;
  }
  let total = 0, count = 0;
  for (const { categoryName, score } of cats) {
    if (categoryName === '_neutral') continue;
    total += score;
    count++;
  }
  if (count) {
    stats.expressivitySum += total / count;
    stats.expressivitySamples++;
  }
  const jaw = cats.find((c) => c.categoryName === 'jawOpen')?.score;
  if (jaw !== undefined) {
    stats.jawSamples++;
    if (!track.jawOpen && jaw >= 0.65) { track.jawOpen = true; stats.yawns++; }
    else if (jaw < 0.35) track.jawOpen = false;
  }
  track.prev = { ts, closed, hasEyes, gaze, shift, pose };
}

export function accumulate(w, res, ts = Date.now(), aspect = 1) {
  w.eye.samples++;
  const cats = res?.faceBlendshapes?.[0]?.categories;
  if (!cats) {
    Object.assign(w.tracking, { prev: null, eyeClosed: false, blinkStarted: null, jawOpen: false });
    return;
  }
  w.eye.faceSamples++;
  const lms = res.faceLandmarks?.[0];
  if (lms?.length) {
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
    for (const p of lms) { if (p.x < x0) x0 = p.x; if (p.y < y0) y0 = p.y; if (p.x > x1) x1 = p.x; if (p.y > y1) y1 = p.y; }
    lastFace = { box: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, ts: Date.now() };
  }
  const s = w.sum;
  s.browDown += (bs(cats, 'browDownLeft') + bs(cats, 'browDownRight')) / 2;
  s.browInnerUp += bs(cats, 'browInnerUp');
  s.mouthPress += (bs(cats, 'mouthPressLeft') + bs(cats, 'mouthPressRight')) / 2;
  s.jawOpen += bs(cats, 'jawOpen');
  s.eyeSquint += (bs(cats, 'eyeSquintLeft') + bs(cats, 'eyeSquintRight')) / 2;
  s.smile += (bs(cats, 'mouthSmileLeft') + bs(cats, 'mouthSmileRight')) / 2;
  const lookDown = (bs(cats, 'eyeLookDownLeft') + bs(cats, 'eyeLookDownRight')) / 2;
  s.eyeLookDown += lookDown;
  const mat = res.facialTransformationMatrixes?.[0];
  const pose = mat ? headPose(mat) : null;
  s.yaw += pose?.yaw ?? 0; s.pitch += pose?.pitch ?? 0; s.roll += pose?.roll ?? 0;
  if (Math.abs(pose?.yaw ?? 0) > 25 || Math.abs(pose?.pitch ?? 0) > 20 || lookDown > 0.6) s.lookAway++;
  trackEyes(w, cats, lms, pose, ts, aspect);
}

// Close the window and return per-interval aggregates (means over face samples, rates per minute).
export function flush(w, endedAt = Date.now()) {
  const eyeStats = { ...w.eye, windowMs: Math.max(1, endedAt - w.startedAt) };
  const { samples, faceSamples, blinks, windowMs } = eyeStats;
  const out = {
    samples, faceSamples, blinks, windowMs, ...eyeFeatures(eyeStats), eyeStats,
    facePresence: samples ? faceSamples / samples : null,
    lookAway: faceSamples ? w.sum.lookAway / faceSamples : null,
  };
  for (const k of ['browDown', 'browInnerUp', 'mouthPress', 'jawOpen', 'eyeSquint', 'smile', 'eyeLookDown', 'yaw', 'pitch', 'roll']) out[k] = faceSamples ? w.sum[k] / faceSamples : null;
  return out;
}

export async function startSignals(video) {
  if (sampler) return;
  const run = {};
  sampler = run;
  let lm;
  try { ({ lm } = await signalsLoad()); }
  catch (e) { if (sampler === run) sampler = null; throw e; }
  if (sampler !== run) return;
  win = newWindow();
  let lastTime = -1;
  const step = () => {
    if (sampler !== run) return;
    const started = performance.now();
    try {
      if (video.readyState >= 2 && video.videoWidth && video.currentTime !== lastTime) {
        lastTime = video.currentTime;
        const ts = Date.now();
        accumulate(win, lm.detectForVideo(video, started), ts, video.videoHeight / video.videoWidth);
      }
    } catch (e) { console.warn('[dhm] signals sample failed', e); }
    timer = setTimeout(step, Math.max(4, SAMPLE_INTERVAL_MS - (performance.now() - started)));
  };
  step();
}
export function takeSignals(ts) {
  if (!win) return null;
  const out = flush(win, ts);
  win = newWindow(ts, win.tracking);
  return out;
}
export function stopSignals() {
  sampler = null;
  lastFace = null;
  if (timer) { clearTimeout(timer); timer = null; }
  win = null;
}
