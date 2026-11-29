import * as db from './shared/db.js';
import { CHECKIN_ATTENTION, CHECKIN_TIMEOUT_MS, checkinDelayMs, precedingSitting } from './shared/checkins.js';
import { DEFAULT_SITTING } from './shared/settings.js';

const load = async () => (await chrome.storage.session.get('checkinSchedule')).checkinSchedule || {};
const save = (schedule) => chrome.storage.session.set({ checkinSchedule: schedule });

export async function nextCheckin(current, settings, batchMs, now = Date.now()) {
  if (!settings.checkinsEnabled) return;
  const schedule = await load();
  const gapMs = (settings.gapMin ?? DEFAULT_SITTING.gapMin) * 60000;
  const minutes = settings.checkinIntervalMin;
  let { sitting, pending } = schedule;
  if (!sitting || sitting.sessionId !== current.sessionId || sitting.gapMs !== gapMs) {
    sitting = { ...precedingSitting(await db.getAll('sessions'), current.startedAt, gapMs), sessionId: current.sessionId, gapMs };
    if (sitting.start !== schedule.sitting?.start) {
      schedule.remainingMs = checkinDelayMs(minutes);
      schedule.longShown = false;
    }
    schedule.sitting = sitting;
  }
  if (schedule.minutes !== minutes) {
    schedule.minutes = minutes;
    schedule.remainingMs = checkinDelayMs(minutes);
  }
  schedule.remainingMs -= batchMs;
  if (pending && now > pending.expiresAt) schedule.pending = pending = null;
  const longDue = !schedule.longShown &&
    sitting.activeMs + now - current.startedAt >= (settings.doomMin ?? DEFAULT_SITTING.doomMin) * 60000;
  const trigger = longDue ? 'long-sitting' : schedule.remainingMs <= 0 ? 'random' : null;
  let offer;
  if (!pending && trigger) {
    const token = crypto.randomUUID();
    schedule.pending = { token, tabId: current.tabId, sessionId: current.sessionId, domain: current.domain, trigger, expiresAt: now + 5000 };
    offer = { token, timeoutMs: CHECKIN_TIMEOUT_MS, attention: CHECKIN_ATTENTION };
  }
  await save(schedule);
  return offer;
}

export async function resetCheckinTimer() {
  const schedule = await load();
  delete schedule.minutes;
  if (schedule.pending?.id == null) delete schedule.pending;
  await save(schedule);
}

export async function handleCheckin(msg, sender, focusedSessionId, now = Date.now()) {
  const schedule = await load();
  const p = schedule.pending;
  if (!p || p.token !== msg.token || p.tabId !== sender.tab?.id || sender.frameId !== 0) return;

  if (msg.type === 'checkin-shown') {
    if (p.id != null || now > p.expiresAt || p.sessionId !== focusedSessionId) return;
    const promptedAt = Math.min(now, Math.max(p.expiresAt - 5000, msg.ts || now));
    p.promptedAt = promptedAt;
    p.expiresAt = promptedAt + CHECKIN_TIMEOUT_MS;
    p.id = await db.add('checkins', {
      ts: p.expiresAt, promptedAt, sessionId: p.sessionId, domain: p.domain,
      attention: null, wantStop: null, trigger: p.trigger, dismissed: true,
    });
    if (p.trigger === 'random' || schedule.remainingMs <= 0) schedule.remainingMs = checkinDelayMs(schedule.minutes);
    if (p.trigger === 'long-sitting') schedule.longShown = true;
  } else if (p.id != null && Number.isFinite(msg.ts) && msg.ts >= p.promptedAt && msg.ts <= p.expiresAt) {
    if (msg.type === 'checkin-answer' && !p.answered && CHECKIN_ATTENTION.includes(msg.attention)) {
      p.answered = await db.update('checkins', p.id, { ts: Math.min(now, msg.ts), attention: msg.attention, dismissed: false });
    } else if (msg.type === 'checkin-stop' && p.answered && typeof msg.wantStop === 'boolean') {
      await db.update('checkins', p.id, { wantStop: msg.wantStop });
    } else if (msg.type === 'checkin-close') {
      if (!p.answered) await db.update('checkins', p.id, { ts: Math.min(now, msg.ts) });
      schedule.pending = null;
    }
  }
  await save(schedule);
  return { shown: msg.type === 'checkin-shown' };
}
