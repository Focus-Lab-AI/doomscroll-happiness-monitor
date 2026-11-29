export const CHECKIN_ATTENTION = Object.freeze(['engaged', 'drifting', 'autopilot']);
export const CHECKIN_WINDOW_MS = 120000;
export const CHECKIN_TIMEOUT_MS = 20000;

export function checkinFeatureWindow({ promptedAt }) {
  return [promptedAt - CHECKIN_WINDOW_MS, promptedAt];
}

export function checkinDelayMs(minutes, random = Math.random) {
  return Math.round(minutes * 60000 * (0.8 + 0.4 * random()));
}

export function precedingSitting(sessions, startedAt, gapMs) {
  const sorted = sessions.filter((s) => s.endedAt != null && s.endedAt <= startedAt)
    .sort((a, b) => b.startedAt - a.startedAt);
  let start = startedAt, activeMs = 0;
  for (const s of sorted) {
    if (start - s.endedAt > gapMs) break;
    start = s.startedAt;
    activeMs += s.endedAt - s.startedAt;
  }
  return { start, activeMs };
}
