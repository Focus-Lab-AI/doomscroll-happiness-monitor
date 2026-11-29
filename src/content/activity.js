(() => {
  if (window.__dhmActivity) return;
  window.__dhmActivity = true;

  const api = globalThis.browser ?? globalThis.chrome;
  const visible = () => document.visibilityState === 'visible';
  const send = (type, data) => api.runtime.sendMessage({ target: 'background', type, ...data });
  let prompt;

  function closePrompt(notify = true) {
    if (!prompt) return;
    const { host, timer, token, deadline } = prompt;
    prompt = null;
    clearTimeout(timer);
    host.remove();
    if (notify) send('checkin-close', { token, ts: Math.min(Date.now(), deadline) }).catch(() => {});
  }

  async function showPrompt({ token, attention, timeoutMs }) {
    if (prompt || !visible()) return;

    const host = document.createElement('div');
    host.dataset.dhmCheckin = '';
    const shadow = host.attachShadow({ mode: 'closed' });
    const styles = document.createElement('style');
    styles.textContent = `
      :host { all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; max-width: calc(100vw - 32px); }
      section { color: #111827; background: #fff; border: 1px solid #cbd5e1; border-radius: 12px;
        box-shadow: 0 4px 18px #0003; padding: 10px 12px; font: 14px system-ui, sans-serif; }
      header, footer { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      header { justify-content: space-between; margin-bottom: 6px; }
      button { font: inherit; cursor: pointer; color: inherit; background: #f1f5f9; border: 1px solid #94a3b8;
        border-radius: 6px; padding: 4px 8px; }
      button[aria-pressed=true] { color: #fff; background: #1d4ed8; }
      button:disabled { opacity: .7; cursor: default; }
    `;
    const section = document.createElement('section');
    section.setAttribute('role', 'group');
    section.setAttribute('aria-label', 'Browsing check-in');
    const header = document.createElement('header');
    const question = document.createElement('span');
    question.setAttribute('aria-live', 'polite');
    question.textContent = 'How were you browsing just now?';
    const footer = document.createElement('footer');
    const button = (label, action) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', (event) => { if (event.isTrusted) action(); });
      return b;
    };
    const dismiss = button('×', () => closePrompt());
    dismiss.setAttribute('aria-label', 'Dismiss check-in');
    let wantStop = false;
    const stop = button('I want to stop', () => {
      wantStop = !wantStop;
      stop.setAttribute('aria-pressed', String(wantStop));
      send('checkin-stop', { token, ts: Date.now(), wantStop }).catch(() => {});
    });
    stop.hidden = true;
    stop.setAttribute('aria-pressed', 'false');
    const choices = attention.map((value) => {
      const choice = button(value[0].toUpperCase() + value.slice(1), () => {
        const focused = shadow.activeElement === choice;
        for (const b of choices) b.disabled = true;
        choice.setAttribute('aria-pressed', 'true');
        question.textContent = 'Check-in saved.';
        stop.hidden = false;
        if (focused) stop.focus({ preventScroll: true });
        send('checkin-answer', { token, ts: Date.now(), attention: value }).catch(() => {});
      });
      choice.setAttribute('aria-pressed', 'false');
      return choice;
    });
    header.append(question, dismiss);
    footer.append(...choices, stop);
    section.append(header, footer);
    shadow.append(styles, section);
    shadow.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePrompt(); });
    const ts = Date.now();
    prompt = { host, token, deadline: ts + timeoutMs, timer: setTimeout(closePrompt, timeoutMs) };
    document.documentElement.append(host);
    const response = await send('checkin-shown', { token, ts }).catch(() => null);
    if (!response?.shown && prompt?.token === token) closePrompt(false);
  }
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings && (!changes.settings.newValue?.checkinsEnabled || !changes.settings.newValue?.enabled)) closePrompt();
  });

  const BATCH_MS = 5000;
  const BURST_GAP_MS = 180;
  const scrollTopOf = (t) => t === document ? window.scrollY : t.scrollTop;
  const emptyBatch = () => ({
    scrollDownPx: 0, scrollUpPx: 0, viewportDistance: 0, reversals: 0,
    burstDurationsMs: [], interBurstPausesMs: [], clicks: 0, keys: 0,
  });
  let batch = emptyBatch(), batchStartedAt = null;
  let lastTop, burst, lastScrollAt;

  function stopForeground() {
    closePrompt();
    batchStartedAt = null;
  }
  function syncVisibility() {
    if (!visible()) { stopForeground(); return false; }
    if (batchStartedAt == null) {
      batchStartedAt = Date.now();
      batch = emptyBatch();
      lastTop = new WeakMap([[document, scrollTopOf(document)]]);
      burst = null;
      lastScrollAt = null;
    }
    return true;
  }
  syncVisibility();
  document.addEventListener('visibilitychange', syncVisibility);
  window.addEventListener('pagehide', stopForeground);

  function finishBurst(now) {
    if (!burst || now - lastScrollAt < BURST_GAP_MS) return;
    batch.burstDurationsMs.push(lastScrollAt - burst.start);
    burst = null;
  }
  document.addEventListener('scroll', (e) => {
    if (!syncVisibility()) return;
    const top = scrollTopOf(e.target);
    if (!Number.isFinite(top)) return;
    const delta = top - (lastTop.get(e.target) ?? top);
    lastTop.set(e.target, top);
    if (!delta) return;
    const now = performance.now();
    const direction = Math.sign(delta);
    finishBurst(now);
    if (!burst) {
      if (lastScrollAt != null) batch.interBurstPausesMs.push(now - lastScrollAt);
      burst = { start: now, direction };
    } else if (burst.direction !== direction) {
      batch.reversals++;
      burst.direction = direction;
    }
    lastScrollAt = now;
    if (delta > 0) batch.scrollDownPx += delta;
    else batch.scrollUpPx += delta;
    const height = e.target === document ? window.innerHeight : e.target.clientHeight;
    if (height > 0) batch.viewportDistance += Math.abs(delta) / height;
  }, { capture: true, passive: true });
  document.addEventListener('click', (e) => { if (syncVisibility() && e.target !== prompt?.host) batch.clicks++; }, { capture: true, passive: true });
  document.addEventListener('keydown', (e) => { if (syncVisibility() && e.target !== prompt?.host) batch.keys++; }, { capture: true, passive: true });

  setInterval(() => {
    if (!syncVisibility()) return;
    const ts = Date.now();
    if (ts <= batchStartedAt) { batchStartedAt = ts; return; }
    finishBurst(performance.now());
    const payload = { ...batch, ts, batchStartedAt, visibility: document.visibilityState };
    batchStartedAt = ts;
    batch = emptyBatch();
    try { send('activity', payload).then((r) => r?.checkin && showPrompt(r.checkin)).catch(() => {}); } catch { /* extension reloaded */ }
  }, BATCH_MS);
})();
