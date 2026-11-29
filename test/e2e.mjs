// Loads the extension in headless Chrome with a fake webcam, visits a tracked site,
// and checks that a session + frames land in IndexedDB and the dashboard renders.
import puppeteer from 'puppeteer';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mockTrackedPage } from './tracked-page.mjs';
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(EXT, 'test', 'out');
import fs from 'node:fs'; fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({
  headless: true,
  args: [
    `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    ...(process.env.FACE_Y4M ? [`--use-file-for-fake-video-capture=${process.env.FACE_Y4M}`] : []),
    '--no-sandbox', '--window-size=1200,900',
  ],
});
try {
  const sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('background.js'), { timeout: 20000 });
  const worker = await sw.worker();
  const extId = new URL(sw.url()).host;
  console.log('extension id', extId);
  worker.on('console', (m) => console.log('[sw]', m.text()));

  // Grant camera by touching getUserMedia from an extension page (fake UI auto-accepts).
  const dash = await browser.newPage();
  dash.on('console', (m) => console.log('[dash]', m.text()));
  dash.on('pageerror', (e) => console.log('[dash ERROR]', e.message));
  await dash.goto(`chrome-extension://${extId}/src/dashboard/dashboard.html`, { waitUntil: 'load' });
  // chrome.idle reflects real OS input, which a headless test cannot produce: raise the threshold.
  await dash.evaluate(async () => { const { settings } = await chrome.storage.local.get('settings'); await chrome.storage.local.set({ settings: { ...(settings || {}), idleSeconds: 86400, minSessionMs: 5000, checkinsEnabled: true, doomMin: 0 } }); });
  await dash.evaluate(async () => { const s = await navigator.mediaDevices.getUserMedia({ video: true }); s.getTracks().forEach((t) => t.stop()); });
  console.log('camera permission', await dash.evaluate(async () => (await navigator.permissions.query({ name: 'camera' })).state));

  // Visit a tracked site in a new active tab.
  const yt = await browser.newPage();
  await mockTrackedPage(yt);
  await yt.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => console.log('yt nav', e.message));
  await yt.bringToFront();
  await sleep(1500);
  const ytTab = await worker.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
  console.log('cs injected (isolated world)', JSON.stringify(await worker.evaluate(async (tabId) => { try { const r = await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func: () => !!window.__dhmActivity }); return r.map((x) => x.result); } catch (e) { return 'ERR ' + e.message; } }, ytTab)));
  await yt.evaluate(() => { document.body.click(); document.body.click(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true })); });
  const prompt = '[data-dhm-checkin]';
  await yt.waitForSelector(prompt, { visible: true, timeout: 25000 });
  await yt.focus('#feed-anchor');
  for (let i = 0; i < 3; i++) await yt.keyboard.press('Tab');
  await yt.keyboard.press('Enter');
  await yt.keyboard.press('Enter');
  await yt.keyboard.press('Escape');
  await yt.waitForSelector(prompt, { hidden: true });
  const runScroll = () => yt.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    scrollTo(0, 400); await wait(55);
    scrollTo(0, 220); await wait(275);
    scrollTo(0, 320);
  });
  await runScroll();
  await sleep(18000);

  console.log('worker view', JSON.stringify(await worker.evaluate(async () => {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch((e) => ({ err: String(e) }));
    const tabs = await chrome.tabs.query({ active: true });
    const idle = await chrome.idle.queryState(60);
    return { winFocused: win?.focused, winId: win?.id, idle, active: tabs.map((t) => ({ w: t.windowId, url: (t.url || '').slice(0, 40) })) };
  })));
  await worker.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'evaluate' }).catch(() => {}));
  await sleep(3000);
  const status = await worker.evaluate(async () => {
    const st = await chrome.storage.session.get(['state', 'lastFrame']);
    const local = await chrome.storage.local.get(['cameraError', 'modelInfo']);
    const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return { ...st, ...local, offscreen: ctx.length };
  });
  console.log('status', JSON.stringify(status, null, 1));

  // Attach to the offscreen document to read its console.
  const offTarget = browser.targets().find((t) => t.url().includes('offscreen.html'));
  console.log('offscreen target', !!offTarget);

  // Leave the site so the session closes, then inspect the DB from the dashboard.
  await dash.bringToFront();
  await sleep(1500);
  const experiment = await dash.evaluate(async () => {
    const m = await import(chrome.runtime.getURL('src/shared/db.js'));
    return { activity: await m.getAll('activity'), checkins: await m.getAll('checkins') };
  });
  assert.equal(experiment.checkins.length, 1);
  const [label] = experiment.checkins;
  assert.equal(label.attention, 'drifting');
  assert.equal(label.trigger, 'long-sitting');
  assert.equal(label.wantStop, true);
  assert.equal(label.dismissed, false);
  assert.ok(label.ts >= label.promptedAt && label.ts < label.promptedAt + 20000);
  assert.ok(experiment.activity.some((a) => a.focused && a.visibility === 'visible' && a.scrollPx === 0 && a.clicks === 0 && a.keys === 0));
  assert.ok(experiment.activity.some((a) => a.scrollDownPx > 0 && a.scrollUpPx < 0 && a.reversals > 0 && a.viewportDistance > 0));
  assert.ok(experiment.activity.some((a) => a.burstCount > 0 && a.maxPauseMs >= 180));
  const latest = experiment.activity.at(-1).id;
  await yt.evaluate(() => { scrollBy(0, 100); document.body.click(); });
  await sleep(5500);
  assert.equal(await dash.evaluate(async () => (await (await import(chrome.runtime.getURL('src/shared/db.js'))).getAll('activity')).at(-1).id), latest);
  console.log('PASS Chrome check-in answer, optional stop toggle, scroll bursts, idle heartbeats, and background gating');
  const db = await dash.evaluate(async () => {
    const m = await import(chrome.runtime.getURL('src/shared/db.js'));
    const sessions = await m.getAll('sessions');
    const frames = await m.getAll('frames');
    const activity = await m.getAll('activity');
    const last = frames[frames.length - 1];
    const withHse = frames.find((f) => f.hse);
    return { sessions: sessions.map(({ id, domain, startedAt, endedAt, open }) => ({ domain, dur: (endedAt || Date.now()) - startedAt, open: !!open })), frames: frames.length, hse: frames.map((f) => f.hse ? 'y' : (f.hse === null ? 'null' : 'undef')).join(''), hseSample: withHse ? { valence: +withHse.hse.valence.toFixed(2), arousal: +withHse.hse.arousal.toFixed(2), dominant: withHse.hse.dominant, ms: withHse.hse.ms, mood: +withHse.mood.toFixed(2) } : null, signalsFull: last?.signals ? Object.fromEntries(Object.entries(last.signals).map(([k, v]) => [k, typeof v === 'number' ? +v.toFixed(2) : v])) : null, signals: last?.signals ? { samples: last.signals.samples, faceSamples: last.signals.faceSamples, windowMs: last.signals.windowMs, blinkRate: last.signals.blinkRate } : last?.signals, faceFrames: frames.filter((f) => f.faceFound).length, thumbs: frames.filter((f) => f.thumb).length, screens: frames.filter((f) => f.screen).length, screenKB: frames.filter((f) => f.screen).map((f) => Math.round(f.screen.size / 1024)), pageTitle: frames.find((f) => f.pageTitle)?.pageTitle, inferMs: frames.map((f) => f.inferMs), backend: frames[0]?.backend, activity: activity.length, scroll: activity.reduce((a, x) => a + x.scrollPx, 0) };
  });
  console.log('db', JSON.stringify(db));
  assert.ok(db.signalsFull?.eyeStats?.samples > 0 && db.signalsFull.samplingFps > 0, 'stored eye aggregates have measured samples');
  console.log('PASS stored eye aggregates');
  console.log('screenError', JSON.stringify(await worker.evaluate(() => chrome.storage.local.get('screenError'))));
  console.log('modelInfo', JSON.stringify(await worker.evaluate(() => chrome.storage.local.get('modelInfo'))));
  console.log('offscreen isolated', JSON.stringify(await worker.evaluate(async () => { try { return await chrome.runtime.sendMessage({ target: 'offscreen', type: 'ping' }); } catch (e) { return String(e); } })));

  // Timelapse export in all three modes (rendered in-page with MediaRecorder).
  for (const mode of ['both', 'screen', 'face']) {
    const tl = await dash.evaluate(async (mode) => {
      const m = await import(chrome.runtime.getURL('src/shared/db.js'));
      const { renderTimelapse, pickMime } = await import(chrome.runtime.getURL('src/dashboard/timelapse.js'));
      const [session] = await m.getAll('sessions');
      const frames = await m.framesForSession(session.id);
      const t0 = performance.now();
      try {
        const out = await renderTimelapse({ frames, session, mode, fps: 15 });
        const b64 = btoa(String.fromCharCode(...new Uint8Array(await out.blob.arrayBuffer())));
        return { mode, mime: out.mime, size: out.blob.size, frames: out.frames, w: out.width, h: out.height, ms: Math.round(performance.now() - t0), supported: pickMime(), b64 };
      } catch (e) { return { mode, error: e.message }; }
    }, mode);
    if (tl.b64) { fs.writeFileSync(path.join(OUT, `timelapse-${mode}.${tl.mime.startsWith('video/mp4') ? 'mp4' : 'webm'}`), Buffer.from(tl.b64, 'base64')); delete tl.b64; }
    console.log('timelapse', JSON.stringify(tl));
  }

  await dash.reload({ waitUntil: 'load' });
  await sleep(1500);
  assert.match(await dash.$eval('.checkinMarker title', (title) => title.textContent), /drifting · wanted to stop/);
  console.log('PASS dashboard check-in marker');
  const ui = await dash.evaluate(() => ({ tiles: document.querySelector('#tiles').innerText.replace(/\n+/g, ' | '), sessions: document.querySelector('#sessions').innerText.replace(/\n+/g, ' | ').slice(0, 300), detailHidden: document.querySelector('#detail').hidden, chartPaths: document.querySelectorAll('#moodChart svg *').length, banner: document.querySelector('#cameraBanner').hidden }));
  console.log('ui', JSON.stringify(ui));
  // player: viewer, scrub, hover tooltip without images, play
  const pl = async () => dash.evaluate(() => ({ pos: document.querySelector('#pPos').textContent, imgs: document.querySelectorAll('#viewerImgs img').length, cap: document.querySelector('#viewerCap').textContent.slice(0, 60), playhead: document.querySelector('#moodChart .playhead')?.getAttribute('visibility'), playBtn: document.querySelector('#pPlay').textContent }));
  console.log('player initial', JSON.stringify(await pl()));
  await dash.click('#pNext'); await sleep(100);
  console.log('player next', JSON.stringify(await pl()));
  const ov = await dash.$('#moodChart rect[fill=transparent]');
  await ov.scrollIntoView(); await sleep(100);
  const bb = await ov.boundingBox();
  await dash.mouse.move(bb.x + bb.width * 0.5, bb.y + bb.height * 0.5); await sleep(150);
  console.log('hover tooltip', JSON.stringify(await dash.evaluate(() => ({ hidden: document.querySelector('#tooltip').hidden, hasImg: !!document.querySelector('#tooltip img'), text: document.querySelector('#tooltip').textContent.slice(0, 60) }))));
  await dash.mouse.down(); await dash.mouse.up(); await sleep(100);
  console.log('after scrub click (expect ~middle)', JSON.stringify(await pl()));
  await dash.mouse.down(); await dash.mouse.move(bb.x + bb.width * 0.95, bb.y + bb.height * 0.5, { steps: 5 }); await dash.mouse.up(); await sleep(100);
  console.log('after drag to end', (await pl()).pos);
  await dash.mouse.move(0, 0);
  await dash.select('#pFps', '24');
  await dash.click('#pPlay'); await sleep(80);
  console.log('playing', JSON.stringify(await pl()));
  await sleep(700);
  console.log('after play', JSON.stringify(await pl()));
  await dash.keyboard.press('ArrowLeft'); await sleep(50);
  console.log('key left', (await pl()).pos);

  // signals + mood source toggle
  console.log('signals cards', JSON.stringify(await dash.evaluate(() => [...document.querySelectorAll('#signals .signal')].map((c) => ({ label: c.querySelector('b').textContent, hasSvg: !!c.querySelector('svg'), empty: !!c.querySelector('.empty') })))));
  await dash.click('#moodSourceTabs .tab[data-source=faceapi]'); await sleep(300);
  console.log('mood source faceapi', JSON.stringify(await dash.evaluate(() => ({ active: document.querySelector('#moodSourceTabs .tab.active')?.dataset.source, legend: document.querySelector('#dLegend').textContent }))));
  await dash.click('#moodSourceTabs .tab[data-source=valence]'); await sleep(300);

  // gallery tabs + lightbox + export panel
  const gal = async () => dash.evaluate(() => ({ active: document.querySelector('#galleryTabs .tab.active')?.dataset.view, figs: document.querySelectorAll('#thumbs figure').length, imgsPerFig: document.querySelector('#thumbs figure .pic')?.querySelectorAll('img').length, note: document.querySelector('#thumbsNote').textContent }));
  console.log('gallery both', JSON.stringify(await gal()));
  await dash.click('#galleryTabs .tab[data-view=screen]'); await sleep(200);
  console.log('gallery screen', JSON.stringify(await gal()));
  await dash.click('#galleryTabs .tab[data-view=face]'); await sleep(200);
  console.log('gallery face', JSON.stringify(await gal()));
  await dash.click('#galleryTabs .tab[data-view=both]'); await sleep(200);
  await dash.click('#thumbs figure .pic'); await sleep(200);
  console.log('gallery click -> player', (await pl()).pos);
  await dash.click('#pEnlarge'); await sleep(200);
  console.log('lightbox', JSON.stringify(await dash.evaluate(() => ({ open: !document.querySelector('#lightbox').hidden, cap: document.querySelector('#lbCap').textContent, screenShown: !document.querySelector('#lbScreen').hidden, faceShown: !document.querySelector('#lbFace').hidden }))));
  await dash.keyboard.press('ArrowRight'); await sleep(100);
  console.log('lightbox next', await dash.$eval('#lbCap', (e) => e.textContent.slice(-4)));
  await dash.keyboard.press('Escape'); await sleep(100);
  console.log('lightbox closed', await dash.$eval('#lightbox', (e) => e.hidden));
  await dash.click('#tlToggle'); await sleep(100);
  console.log('export panel', JSON.stringify(await dash.evaluate(() => ({ visible: !document.querySelector('#tlPanel').hidden, mode: document.querySelector('input[name=tlMode]:checked').value, inGallery: !!document.querySelector('.galleryHead + .tlPanel') }))));
  await dash.click('#sessions .rowbtn'); await sleep(300);
  console.log('row timelapse button opens panel', await dash.$eval('#tlPanel', (e) => !e.hidden));
  await dash.screenshot({ path: path.join(OUT, 'dashboard.png'), fullPage: true });
  const popup = await browser.newPage();
  popup.on('pageerror', (e) => console.log('[popup ERROR]', e.message));
  await popup.goto(`chrome-extension://${extId}/src/popup/popup.html`, { waitUntil: 'load' });
  await sleep(800);
  console.log('popup', await popup.evaluate(() => document.body.innerText.replace(/\n+/g, ' | ')));
  await popup.screenshot({ path: path.join(OUT, 'popup.png') });

  await dash.bringToFront();
  const fixtureDay = await dash.evaluate(async () => {
    const db = await import(chrome.runtime.getURL('src/shared/db.js'));
    const { dayKey } = await import(chrome.runtime.getURL('src/shared/format.js'));
    const { activityBatch } = await import(chrome.runtime.getURL('src/shared/scroll.js'));
    const date = new Date();
    date.setDate(date.getDate() - 1);
    date.setHours(14, 0, 0, 0);
    const start = date.getTime(), minute = 60000;
    const sessions = [
      { id: 'scroll-a', domain: 'reddit.com', from: 0, to: 5 },
      { id: 'scroll-b', domain: 'youtube.com', from: 6, to: 9 },
      { id: 'scroll-legacy', domain: 'bsky.app', from: -45, to: -42 },
    ];
    const tx = (await db.openDB()).transaction(['sessions', 'activity', 'checkins'], 'readwrite');
    const activity = tx.objectStore('activity');
    for (const { id, domain, from, to } of sessions) {
      tx.objectStore('sessions').put({ id, domain, startedAt: start + from * minute, endedAt: start + to * minute });
    }
    activity.add({ sessionId: 'scroll-legacy', ts: start - 44 * minute, scrollPx: 450, clicks: 1, keys: 0 });
    const patterns = [
      [0, 4, 650, -95, 2, 2300], [1, 8, 870, -130, 3, 380],
      [3, 2, 280, -80, 2, 3300], [4, 3, 520, -50, 2, 1200],
      [6, 7, 760, -80, 3, 520], [7, 5, 530, -190, 2, 1800], [8, 2, 240, -105, 2, 3100],
    ];
    for (const [offset, active, down, up, bursts, pause] of patterns) {
      const sessionId = offset < 5 ? 'scroll-a' : 'scroll-b';
      for (let batch = 0; batch < 12; batch++) {
        const batchStartedAt = start + offset * minute + batch * 5000;
        const scrolled = (batch * 5) % 12 < active;
        activity.add(activityBatch({
          ts: batchStartedAt + 5000, batchStartedAt, visibility: 'visible',
          scrollDownPx: scrolled ? down : 0, scrollUpPx: scrolled ? up : 0,
          viewportDistance: scrolled ? (down - up) / 750 : 0, reversals: scrolled ? 1 : 0,
          burstDurationsMs: scrolled ? [145, 210, 125].slice(0, bursts) : [],
          interBurstPausesMs: scrolled ? [pause + (batch % 4) * 110, 620].slice(0, bursts - 1) : [],
          clicks: 0, keys: 0,
        }, sessionId));
      }
    }
    for (const [offset, attention, wantStop] of [[2, 'drifting', true], [4, 'engaged', null], [8, 'autopilot', true]]) {
      const session = sessions[offset < 5 ? 0 : 1], promptedAt = start + offset * minute;
      tx.objectStore('checkins').add({ sessionId: session.id, domain: session.domain, promptedAt,
        ts: promptedAt + 2000, attention, wantStop, trigger: 'random', dismissed: false });
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    return dayKey(date);
  });
  await dash.goto(`chrome-extension://${extId}/src/dashboard/dashboard.html?day=${fixtureDay}&session=scroll-a`);
  await dash.waitForSelector('#scrollPatternsData:not([hidden])');
  assert.match(await dash.$eval('#scrollStats', (e) => e.innerText), /1m 25s · 2m 35s · 1m/);
  assert.match(await dash.$eval('#scrollCheckinRows .scrollCheckin', (e) => e.innerText), /drifting.*14\.6 screens.*12 reversals.*32 bursts/s);

  await dash.click('#listModeTabs [data-mode=groups]');
  await dash.waitForFunction(() => document.querySelectorAll('#scrollTrend .checkinMarker').length === 3);
  const patterns = await dash.evaluate(() => ({
    summary: document.querySelector('#scrollStats').innerText,
    trend: [...document.querySelectorAll('#scrollTrend .line')].map((line) => line.getAttribute('d')),
    rows: [...document.querySelectorAll('#scrollCheckinRows .scrollCheckin')].map((e) => e.innerText),
  }));
  assert.match(patterns.summary, /Direction[\s\S]*% down \/ \d+% up/);
  assert.match(patterns.summary, /2m 35s · 4m 25s · 2m/);
  assert.ok(patterns.trend.every((line) => /L.*M/.test(line)), 'both series are broken at the missing minutes');
  assert.equal(patterns.rows.length, 3);
  assert.match(patterns.rows[2], /autopilot.*2m recorded/s);
  await (await dash.$('#scrollPatterns')).screenshot({ path: path.join(OUT, 'scroll-patterns.png') });

  await dash.goto(`chrome-extension://${extId}/src/dashboard/dashboard.html?day=${fixtureDay}&session=scroll-legacy`);
  await dash.waitForFunction(() => document.querySelector('#activitySummary').textContent.includes('450 px scrolled'));
  assert.match(await dash.$eval('#scrollPatternsEmpty', (e) => e.innerText), /No detailed scroll data/);
  assert.equal(await dash.$eval('#scrollPatternsData', (e) => e.hidden), true);
  console.log('PASS dashboard scroll patterns for sessions and grouped sittings, check-in windows, trend gaps, and legacy fallback');
} finally {
  await browser.close();
}
