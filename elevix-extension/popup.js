/* Elevix – popup controller */
(async () => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const PAD_T = 16, PAD_B = 16;

  /* ------------------------------------------------------------------ state */

  const DEF_APPEARANCE = {
    mode: 'off',
    skipDark: true,
    disabledSites: [],
    params: { dark: { b: 100, c: 82 }, xdark: { b: 92, c: 100 }, warm: { w: 55, dim: 0 } }
  };
  const PARAM_DEFAULTS = clone(DEF_APPEARANCE.params);
  const MODES = ['off', 'dark', 'xdark', 'warm'];

  let tab = null, host = '', supported = false;
  let appearance = clone(DEF_APPEARANCE);
  let audio = { ...clone(LS.DEFAULT_AUDIO), active: false };
  let customPresets = [];
  let advOpen = false;

  /* -------------------------------------------------------------- bootstrap */

  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const u = new URL(tab.url);
    supported = /^(https?|file):$/.test(u.protocol);
    host = u.hostname || u.protocol;
  } catch (e) { supported = false; }

  const store = await chrome.storage.local.get(['appearance', 'audioPrefs', 'customPresets', 'advOpen', 'clipPrefs', 'dlPrefs']);
  if (store.appearance) {
    appearance = { ...clone(DEF_APPEARANCE), ...store.appearance };
    for (const m of Object.keys(PARAM_DEFAULTS)) appearance.params[m] = { ...PARAM_DEFAULTS[m], ...((store.appearance.params || {})[m] || {}) };
  }
  if (store.audioPrefs) audio = { ...audio, ...store.audioPrefs, bands: (store.audioPrefs.bands || audio.bands).slice() };
  customPresets = Array.isArray(store.customPresets) ? store.customPresets : [];
  advOpen = !!store.advOpen;

  const bg = (type, extra = {}) => chrome.runtime.sendMessage({ target: 'background', type, ...extra });
  // Ask the page. One that doesn't answer (busy loading, or frozen in the background) mustn't leave the
  // popup on "Loading" for good: after a while it counts as no answer, and the popup asks once more later.
  const ask = (msg, ms = 2500) => Promise.race([
    chrome.tabs.sendMessage(tab.id, msg),
    new Promise((_, no) => setTimeout(() => no(new Error('no answer')), ms))
  ]);
  const silent = (e) => !!e && e.message === 'no answer';

  if (supported) {
    try {
      const st = await bg('audio:status', { tabId: tab.id });
      if (st && st.active && st.settings) audio = { ...audio, ...st.settings, bands: st.settings.bands.slice(), active: true };
    } catch (e) { /* engine not running */ }
  }

  /* ------------------------------------------------------------------ toast */

  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 4200);
  }

  /* =============================================================== APPEARANCE */

  const seg = $('#modeSeg');
  const tune = $('#tune');

  function saveAppearance() { return chrome.storage.local.set({ appearance }); }

  function modeLabel(m) { return { off: 'Off', dark: 'Dark', xdark: 'Extra Dark', warm: 'Warm' }[m]; }

  function setPill(cls, text) {
    const p = $('#statusPill');
    p.className = 'pill ' + cls;
    p.querySelector('span').textContent = text;
  }

  async function refreshStatus(again = true) {
    if (!supported) return setPill('', 'Unavailable');
    try {
      const st = await ask({ type: 'elevix:theme-status' });
      if (!st) throw new Error('no response');
      if (st.disabled) return setPill('', 'Paused here');
      if (st.state === 'skipped') return setPill('warn', 'Already dark');
      if (st.state === 'off') return setPill('', 'Off');
      return setPill('on', modeLabel(st.state));
    } catch (e) {
      if (again && silent(e)) { setPill('', 'Waiting…'); setTimeout(() => refreshStatus(false), 1500); return; }
      setPill('warn', 'Reload page');
    }
  }

  function renderTheme() {
    $('#siteLabel').textContent = supported ? host : 'This page can’t be themed';
    const idx = MODES.indexOf(appearance.mode);
    seg.style.setProperty('--i', idx);
    seg.querySelectorAll('.seg-btn').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === appearance.mode)));
    $('#siteToggle').checked = !appearance.disabledSites.includes(host);
    $('#skipDark').checked = appearance.skipDark;
    $('#tuneWrap').classList.toggle('open', appearance.mode !== 'off');
    $('#themeCard').classList.toggle('disabled', !supported);
    renderTune();
  }

  let tuneMode = null;
  function renderTune() {
    const m = appearance.mode;
    if (m === 'off') return; // keep last content while it collapses
    const defs = m === 'warm'
      ? [
          { key: 'w', label: 'Warmth', min: 0, max: 100, fmt: (v) => Math.round(6500 - (v / 100) * 4700) + 'K', grad: 'linear-gradient(90deg,#ffe2b0,#ff8a3d)' },
          { key: 'dim', label: 'Dimming', min: 0, max: 60, fmt: (v) => v + '%', grad: 'linear-gradient(90deg,#8d92ab,#ffd9a0)' }
        ]
      : [
          { key: 'b', label: 'Brightness', min: 60, max: 120, fmt: (v) => v + '%', grad: 'linear-gradient(90deg,#22d3ee,#8b5cf6)' },
          { key: 'c', label: 'Contrast', min: 70, max: 130, fmt: (v) => v + '%', grad: 'linear-gradient(90deg,#22d3ee,#8b5cf6)' }
        ];

    if (tuneMode !== m) {
      tuneMode = m;
      tune.innerHTML = '';
      defs.forEach((d) => {
        const row = document.createElement('div');
        row.className = 'tune-row';
        row.innerHTML = `<label>${d.label}</label><input type="range" class="rng" min="${d.min}" max="${d.max}" step="1"><output></output>`;
        const inp = row.querySelector('input');
        const out = row.querySelector('output');
        inp.style.setProperty('--grad-fill', d.grad);
        const paint = () => {
          out.textContent = d.fmt(+inp.value);
          inp.style.setProperty('--r', (inp.value - d.min) / (d.max - d.min));
        };
        inp.value = appearance.params[m][d.key];
        paint();
        inp.addEventListener('input', () => {
          appearance.params[m][d.key] = +inp.value;
          paint();
          saveAppearance();
          refreshStatusSoon();
        });
        tune.appendChild(row);
      });
      const foot = document.createElement('div');
      foot.className = 'tune-foot';
      foot.innerHTML = `<span>${m === 'warm' ? 'Blue-light filter for evening reading' : m === 'xdark' ? 'True-black, OLED friendly' : 'Soft charcoal, easy on the eyes'}</span><button type="button">Reset</button>`;
      foot.querySelector('button').addEventListener('click', () => {
        appearance.params[m] = clone(PARAM_DEFAULTS[m]);
        tuneMode = null;
        saveAppearance();
        renderTune();
        refreshStatusSoon();
      });
      tune.appendChild(foot);
    }
  }

  let statusTimer;
  function refreshStatusSoon() { clearTimeout(statusTimer); statusTimer = setTimeout(refreshStatus, 220); }

  seg.addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (!b) return;
    appearance.mode = b.dataset.mode;
    if (appearance.mode !== 'off') {
      appearance.lastMode = appearance.mode;
      appearance.disabledSites = appearance.disabledSites.filter((h) => h !== host); // picking a mode re-enables this site
    }
    saveAppearance();
    renderTheme();
    refreshStatusSoon();
  });

  $('#siteToggle').addEventListener('change', (e) => {
    const set = new Set(appearance.disabledSites);
    if (e.target.checked) set.delete(host); else set.add(host);
    appearance.disabledSites = [...set];
    saveAppearance();
    refreshStatusSoon();
  });

  $('#skipDark').addEventListener('change', (e) => {
    appearance.skipDark = e.target.checked;
    saveAppearance();
    refreshStatusSoon();
  });

  /* ================================================================== SOUND */

  const boostEl = $('#boost');
  const savePrefs = (() => {
    let t;
    return () => {
      clearTimeout(t);
      t = setTimeout(() => {
        const { active, ...prefs } = audio;
        chrome.storage.local.set({ audioPrefs: prefs });
      }, 250);
    };
  })();

  const settingsOut = () => ({ boost: audio.boost, eqOn: audio.eqOn, bands: audio.bands.slice(), preamp: audio.preamp, limiter: audio.limiter });

  function friendly(msg = '') {
    if (/active stream/i.test(msg)) return 'This tab is already being captured by another tool.';
    if (/not been invoked|activeTab/i.test(msg)) return 'Click the Elevix icon on this tab, then try again.';
    if (/Chrome pages|cannot be captured/i.test(msg)) return 'Chrome can’t capture audio from this page.';
    return msg || 'Could not start the audio engine.';
  }

  let starting = null;
  async function startEngine() {
    if (audio.active) return true;
    if (!supported) { toast('Audio isn’t available on this page.'); renderSound(); return false; }
    if (starting) return starting;
    starting = (async () => {
      try {
        const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
        const res = await bg('audio:start', { tabId: tab.id, streamId, settings: settingsOut() });
        if (!res || !res.ok) throw new Error(res && res.error);
        audio.active = true;
        connectViz();
        pushUpdate(); // catch anything moved while starting
        return true;
      } catch (e) {
        audio.active = false;
        toast(friendly(e && e.message));
        $('#engineChip').className = 'chip err';
        $('#engineChip').textContent = 'Error';
        return false;
      } finally {
        starting = null;
        renderSound();
      }
    })();
    return starting;
  }

  async function stopEngine() {
    audio.active = false;
    disconnectViz();
    try { await bg('audio:stop', { tabId: tab.id }); } catch (e) { /* ignore */ }
    renderSound();
  }

  let sendQueued = false;
  function pushUpdate() {
    if (sendQueued) return;
    sendQueued = true;
    requestAnimationFrame(async () => {
      sendQueued = false;
      savePrefs();
      if (!audio.active) return;
      try { await bg('audio:update', { tabId: tab.id, settings: settingsOut() }); } catch (e) { /* ignore */ }
    });
  }

  async function audioChanged() {
    savePrefs();
    if (!audio.active) {
      const ok = await startEngine();
      if (!ok) return;
    }
    pushUpdate();
  }

  function renderSound() {
    const b = audio.boost;
    boostEl.value = b;
    boostEl.style.setProperty('--r', b / 200);
    boostEl.style.setProperty('--grad-fill',
      b <= 100 ? 'linear-gradient(90deg,#22d3ee,#8b5cf6)'
        : b <= 150 ? 'linear-gradient(90deg,#22d3ee,#a855f7,#f59e0b)'
          : 'linear-gradient(90deg,#22d3ee,#a855f7,#f59e0b,#ef4444)');
    $('#boostVal').textContent = b;
    $('.num').classList.toggle('hot', b > 150);
    const tag = $('#boostTag');
    tag.textContent = b === 0 ? 'Muted' : b < 100 ? 'Reduced' : b === 100 ? 'Original' : b <= 150 ? 'Boosted' : 'Max power';
    tag.classList.toggle('hot', b > 150);
    document.querySelectorAll('#boostChips button').forEach((c) => c.classList.toggle('active', +c.dataset.v === b));

    $('#engineToggle').checked = audio.active;
    const chip = $('#engineChip');
    chip.className = 'chip' + (audio.active ? ' live' : '');
    chip.textContent = audio.active ? 'Live' : 'Off';
    $('#limiter').checked = audio.limiter;
    $('#soundCard').classList.toggle('disabled', !supported);
    $('#eqIdle').classList.toggle('hide', audio.active);
    renderEQ();
  }

  boostEl.addEventListener('input', () => {
    audio.boost = +boostEl.value;
    renderSound();
    audioChanged();
  });
  $('#boostChips').addEventListener('click', (e) => {
    const c = e.target.closest('button');
    if (!c) return;
    audio.boost = +c.dataset.v;
    renderSound();
    audioChanged();
  });
  $('#engineToggle').addEventListener('change', (e) => (e.target.checked ? startEngine() : stopEngine()));
  $('#limiter').addEventListener('change', (e) => {
    audio.limiter = e.target.checked;
    audioChanged();
  });

  /* ---- live data port (spectrum + peak level) ---- */

  let port = null;
  let target = new Array(64).fill(0);
  const spec = new Float32Array(64);
  let peak = 0, peakShown = 0;

  function connectViz() {
    if (port || !audio.active || !tab) return;
    port = chrome.runtime.connect({ name: 'viz:' + tab.id });
    port.onMessage.addListener((m) => {
      if (m.active === false) {
        if (audio.active) { audio.active = false; renderSound(); }
        return;
      }
      target = m.bins;
      peak = m.peak;
    });
    port.onDisconnect.addListener(() => { port = null; });
  }
  function disconnectViz() {
    if (port) { try { port.disconnect(); } catch (e) { /* ignore */ } port = null; }
    target = new Array(64).fill(0);
    peak = 0;
  }

  /* ============================================================== EQUALIZER */

  const cv = $('#eqCanvas');
  const cx = cv.getContext('2d');
  const cols = $('#eqCols');
  const labels = $('#eqLabels');
  const stage = $('#eqStage');
  const octx = new OfflineAudioContext(1, 1, 48000);
  const biq = LS.FREQS.map((f, i) => {
    const n = octx.createBiquadFilter();
    n.type = LS.bandType(i);
    n.frequency.value = f;
    n.Q.value = LS.Q;
    return n;
  });
  const CURVE_N = 140;
  const curveFreqs = new Float32Array(CURVE_N);
  for (let i = 0; i < CURVE_N; i++) curveFreqs[i] = 22 * Math.pow(22627 / 22, i / (CURVE_N - 1));
  const mag = new Float32Array(CURVE_N), phase = new Float32Array(CURVE_N);
  let curve = new Float32Array(CURVE_N);

  function computeCurve() {
    const acc = new Float32Array(CURVE_N).fill(1);
    biq.forEach((n, i) => {
      n.gain.value = audio.bands[i];
      n.getFrequencyResponse(curveFreqs, mag, phase);
      for (let k = 0; k < CURVE_N; k++) acc[k] *= mag[k];
    });
    curve = acc.map((m) => 20 * Math.log10(m || 1e-6));
  }

  const fmtDb = (v) => (v > 0 ? '+' : '') + (Math.round(v * 10) / 10).toString();
  const sliders = [];
  const gLabels = [];

  function buildEQ() {
    LS.FREQS.forEach((_, i) => {
      const el = document.createElement('div');
      el.className = 'vs';
      el.tabIndex = 0;
      el.setAttribute('role', 'slider');
      el.setAttribute('aria-label', LS.LABELS[i] + ' Hz');
      el.setAttribute('aria-valuemin', LS.MIN_DB);
      el.setAttribute('aria-valuemax', LS.MAX_DB);
      el.innerHTML = '<span class="vs-rail"></span><span class="vs-fill"></span><span class="vs-thumb"></span><span class="vs-tip"></span>';
      cols.appendChild(el);
      sliders.push(el);

      const setFromY = (clientY) => {
        const r = el.getBoundingClientRect();
        const f = clamp((clientY - r.top - PAD_T) / (r.height - PAD_T - PAD_B), 0, 1);
        let db = LS.MAX_DB - f * (LS.MAX_DB - LS.MIN_DB);
        db = Math.round(db * 2) / 2;
        if (Math.abs(db) < 0.5) db = 0;
        setBand(i, db);
      };
      el.addEventListener('pointerdown', (e) => {
        el.setPointerCapture(e.pointerId);
        el.classList.add('drag');
        setFromY(e.clientY);
      });
      el.addEventListener('pointermove', (e) => { if (el.classList.contains('drag')) setFromY(e.clientY); });
      const end = () => el.classList.remove('drag');
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
      el.addEventListener('dblclick', () => setBand(i, 0));
      el.addEventListener('keydown', (e) => {
        const step = { ArrowUp: 0.5, ArrowRight: 0.5, ArrowDown: -0.5, ArrowLeft: -0.5, PageUp: 3, PageDown: -3 }[e.key];
        if (step !== undefined) { e.preventDefault(); setBand(i, clamp(audio.bands[i] + step, LS.MIN_DB, LS.MAX_DB)); }
        else if (e.key === 'Home' || e.key === 'Delete') { e.preventDefault(); setBand(i, 0); }
      });

      const lab = document.createElement('div');
      lab.innerHTML = `<span class="f">${LS.LABELS[i]}</span><span class="g">0</span>`;
      labels.appendChild(lab);
      gLabels.push(lab.querySelector('.g'));
    });
  }

  function setBand(i, db) {
    audio.bands[i] = db;
    if (!audio.eqOn) audio.eqOn = true;
    renderEQ();
    audioChanged();
  }

  function sameBands(a, b) { return a.every((v, i) => Math.abs(v - b[i]) < 0.01); }

  function activePresetName() {
    for (const p of LS.PRESETS) if (sameBands(p.bands, audio.bands) && audio.preamp === 0) return p.name;
    for (const p of customPresets) if (sameBands(p.bands, audio.bands) && (p.preamp || 0) === audio.preamp) return p.name;
    return null;
  }

  let lastActivePreset;
  let lastScroll = 0;
  function renderPresets() {
    const el = $('#presets');
    const active = activePresetName();
    lastScroll = el.scrollLeft;
    el.innerHTML = '';
    const mk = (name, cls, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.setAttribute('role', 'option');
      b.textContent = name;
      if (onClick) b.addEventListener('click', onClick);
      el.appendChild(b);
      return b;
    };
    if (!active) mk('Custom', 'active custom-tag');
    LS.PRESETS.forEach((p) => mk(p.name, p.name === active ? 'active' : '', () => applyPreset(p)));
    customPresets.forEach((p, idx) => {
      const b = mk(p.name, 'mine' + (p.name === active ? ' active' : ''), () => applyPreset(p));
      const x = document.createElement('span');
      x.className = 'x';
      x.textContent = '×';
      x.title = 'Delete preset';
      x.addEventListener('click', (e) => {
        e.stopPropagation();
        customPresets.splice(idx, 1);
        chrome.storage.local.set({ customPresets });
        renderPresets();
      });
      b.appendChild(x);
    });
    const a = el.querySelector('.active');
    if (a && lastActivePreset !== active) el.scrollTo({ left: Math.max(0, a.offsetLeft - 80), behavior: 'smooth' });
    else if (lastScroll) el.scrollLeft = lastScroll;
    lastActivePreset = active;
  }

  function applyPreset(p) {
    audio.bands = p.bands.slice();
    audio.preamp = p.preamp || 0;
    audio.eqOn = true;
    renderEQ();
    audioChanged();
  }

  function renderEQ() {
    computeCurve();
    sliders.forEach((el, i) => {
      const db = audio.bands[i];
      const f = (LS.MAX_DB - db) / (LS.MAX_DB - LS.MIN_DB);
      el.style.setProperty('--f', f);
      el.style.setProperty('--ft', Math.min(f, 0.5));
      el.style.setProperty('--fh', Math.abs(f - 0.5));
      el.setAttribute('aria-valuenow', db);
      el.querySelector('.vs-tip').textContent = fmtDb(db) + ' dB';
      gLabels[i].textContent = db === 0 ? '0' : fmtDb(db);
      gLabels[i].classList.toggle('nz', db !== 0);
    });
    $('#eqToggle').checked = audio.eqOn;
    $('#eqCard').classList.toggle('off', !audio.eqOn);
    stage.classList.toggle('off', !audio.eqOn);
    const pa = $('#preamp');
    pa.value = audio.preamp;
    pa.style.setProperty('--r', (audio.preamp + 12) / 24);
    $('#preampVal').textContent = fmtDb(audio.preamp) + ' dB';
    renderPresets();
  }

  $('#eqToggle').addEventListener('change', (e) => { audio.eqOn = e.target.checked; renderEQ(); audioChanged(); });
  $('#preamp').addEventListener('input', (e) => { audio.preamp = +e.target.value; renderEQ(); audioChanged(); });
  $('#eqReset').addEventListener('click', () => { audio.bands = LS.DEFAULT_AUDIO.bands.slice(); audio.preamp = 0; audio.eqOn = true; renderEQ(); audioChanged(); });

  const saveRow = $('#saveRow');
  $('#eqSave').addEventListener('click', () => {
    saveRow.classList.toggle('show');
    if (saveRow.classList.contains('show')) $('#saveName').focus();
  });
  saveRow.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('#saveName').value.trim();
    if (!name) return;
    customPresets = customPresets.filter((p) => p.name.toLowerCase() !== name.toLowerCase());
    customPresets.push({ name, bands: audio.bands.slice(), preamp: audio.preamp });
    chrome.storage.local.set({ customPresets });
    $('#saveName').value = '';
    saveRow.classList.remove('show');
    renderPresets();
  });

  const presetsEl = $('#presets');
  presetsEl.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { presetsEl.scrollLeft += e.deltaY; e.preventDefault(); }
  }, { passive: false });

  /* ---- canvas drawing ---- */

  let dpr = window.devicePixelRatio || 1;
  function sizeCanvas() {
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h) return;
    dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }
  new ResizeObserver(sizeCanvas).observe(stage);

  function smoothPath(ctx, pts) {
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
      ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
    }
    ctx.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
  }

  function drawEQ() {
    const W = cv.width / dpr, H = cv.height / dpr;
    if (!W || !H) return;
    cx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cx.clearRect(0, 0, W, H);
    const h = H - PAD_T - PAD_B;
    const yOf = (db) => PAD_T + ((LS.MAX_DB - db) / (LS.MAX_DB - LS.MIN_DB)) * h;

    // grid
    cx.font = '9px "Segoe UI", system-ui, sans-serif';
    cx.textBaseline = 'middle';
    [12, 6, 0, -6, -12].forEach((db) => {
      const y = Math.round(yOf(db)) + 0.5;
      cx.strokeStyle = db === 0 ? 'rgba(255,255,255,.2)' : 'rgba(255,255,255,.06)';
      cx.setLineDash(db === 0 ? [] : [2, 5]);
      cx.beginPath(); cx.moveTo(0, y); cx.lineTo(W, y); cx.stroke();
      cx.fillStyle = 'rgba(255,255,255,.28)';
      cx.fillText((db > 0 ? '+' : '') + db, 5, y - 6);
    });
    cx.setLineDash([]);

    // live spectrum
    let energy = 0;
    for (let j = 0; j < 64; j++) {
      spec[j] += ((target[j] || 0) - spec[j]) * (target[j] > spec[j] ? 0.5 : 0.16);
      energy += spec[j];
    }
    if (energy > 8) {
      const base = H - 4;
      const pts = [];
      for (let j = 0; j < 64; j++) {
        const n = Math.pow(spec[j] / 255, 1.35);
        pts.push([(j / 63) * W, base - n * (H - 22)]);
      }
      const g = cx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, 'rgba(139,92,246,.55)');
      g.addColorStop(1, 'rgba(34,211,238,.03)');
      cx.beginPath();
      cx.moveTo(0, base);
      cx.lineTo(pts[0][0], pts[0][1]);
      smoothPath(cx, pts);
      cx.lineTo(W, base);
      cx.closePath();
      cx.fillStyle = g;
      cx.fill();
    }

    // EQ curve
    const pts = [];
    for (let k = 0; k < CURVE_N; k++) {
      const x = ((Math.log2(curveFreqs[k] / 31.25) + 0.5) / 10) * W;
      pts.push([x, yOf(clamp(curve[k], -14, 14))]);
    }
    const lg = cx.createLinearGradient(0, 0, W, 0);
    lg.addColorStop(0, '#22d3ee'); lg.addColorStop(0.5, '#8b5cf6'); lg.addColorStop(1, '#ec4899');

    const zero = yOf(0);
    const fillG = cx.createLinearGradient(0, 0, W, 0);
    fillG.addColorStop(0, 'rgba(34,211,238,.16)'); fillG.addColorStop(0.5, 'rgba(139,92,246,.16)'); fillG.addColorStop(1, 'rgba(236,72,153,.16)');
    cx.beginPath();
    cx.moveTo(pts[0][0], zero);
    cx.lineTo(pts[0][0], pts[0][1]);
    smoothPath(cx, pts);
    cx.lineTo(pts[pts.length - 1][0], zero);
    cx.closePath();
    cx.fillStyle = fillG;
    cx.fill();

    cx.save();
    cx.beginPath();
    smoothPath(cx, pts);
    cx.lineWidth = 2.6;
    cx.lineJoin = 'round';
    cx.strokeStyle = lg;
    cx.shadowColor = 'rgba(139,92,246,.85)';
    cx.shadowBlur = 12;
    cx.stroke();
    cx.restore();
  }

  /* ---- main animation loop (meter always, canvas when the EQ is open) ---- */

  let raf = 0;
  function frame() {
    raf = requestAnimationFrame(frame);
    peakShown = Math.max(peak, peakShown * 0.9);
    const p = audio.active ? clamp(peakShown, 0, 1) : 0;
    // soft visual scale so quiet audio still moves the bar
    const shown = p > 0 ? Math.pow(p, 0.6) : 0;
    $('#meterFill').style.clipPath = `inset(0 ${(1 - shown) * 100}% 0 0)`;
    if (advOpen) drawEQ();
  }

  /* ------------------------------------------------------------- advanced */

  function renderAdv() {
    $('#advWrap').classList.toggle('open', advOpen);
    $('#advBtn').setAttribute('aria-expanded', String(advOpen));
    if (advOpen) setTimeout(sizeCanvas, 30);
  }
  $('#advBtn').addEventListener('click', () => {
    advOpen = !advOpen;
    chrome.storage.local.set({ advOpen });
    renderAdv();
    if (advOpen) setTimeout(() => $('#advBtn').scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
  });

  /* ============================================================ CLIP STUDIO */

  let clipPrefs = { enabled: true, format: 'mp4', size: 'orig', bg: true, ...(store.clipPrefs || {}) };
  const saveClip = () => chrome.storage.local.set({ clipPrefs });

  let dlPrefs = { enabled: true, ...(store.dlPrefs || {}) };
  function renderClip() {
    $('#clipToggle').checked = clipPrefs.enabled;
    $('#dlToggle').checked = dlPrefs.enabled;
    $('#clipCard').classList.toggle('disabled', !supported);
  }

  async function refreshClip(again = true) {
    const chip = $('#clipChip');
    const open = $('#clipOpen');
    const dl = $('#dlOpen');
    chip.className = 'chip';
    chip.title = '';
    dl.disabled = true;
    if (!supported) { chip.textContent = 'N/A'; open.disabled = true; return; }
    try {
      const st = await ask({ type: 'clip:status' });
      if (!st) throw new Error('none');
      dl.disabled = !st.hasVideo;
      try {
        const ds = await ask({ type: 'dl:status' });
        if (ds && ds.busy) { dl.disabled = false; dl.lastChild.textContent = ds.phase === 'live' ? ' Show the live recording' : ' Show the download'; }
        else if (st.live) dl.lastChild.textContent = ' Record this live stream';
      } catch (e) { /* page from before the update */ }
      if (!st.hasVideo) { chip.textContent = 'No video'; open.disabled = true; }
      else if (st.live && st.fast) { chip.textContent = '⚡ Live clip'; chip.classList.add('live'); chip.title = 'Clip the last seconds or minutes of this stream instantly'; open.disabled = false; }
      else if (st.live && !st.reload) { chip.textContent = 'Live · record'; chip.classList.add('warn'); chip.title = 'This player only allows recording from now on'; open.disabled = false; }
      else if (st.reload) { chip.textContent = 'Refresh page'; chip.classList.add('warn'); chip.title = 'Elevix was added after this page opened — refresh it once'; open.disabled = false; }
      else { chip.textContent = st.fast ? '⚡ Fast cut' : 'Ready'; chip.classList.add('live'); open.disabled = false; }
    } catch (e) {
      open.disabled = true;
      if (again && silent(e)) { chip.textContent = 'Waiting…'; setTimeout(() => refreshClip(false), 1500); return; }
      chip.textContent = 'Reload page';
      chip.classList.add('warn');
    }
  }

  $('#clipToggle').addEventListener('change', (e) => { clipPrefs.enabled = e.target.checked; saveClip(); });
  $('#clipOpen').addEventListener('click', async () => {
    try { await chrome.tabs.sendMessage(tab.id, { type: 'clip:open' }); window.close(); }
    catch (e) { toast('Reload the page once, then try again.'); }
  });
  $('#dlToggle').addEventListener('change', (e) => { dlPrefs.enabled = e.target.checked; chrome.storage.local.set({ dlPrefs }); });
  $('#dlOpen').addEventListener('click', async () => {
    try { await chrome.tabs.sendMessage(tab.id, { type: 'dl:open' }); window.close(); }
    catch (e) { toast('Reload the page once, then try again.'); }
  });

  /* ------------------------------------------------------------------ init */

  buildEQ();
  renderClip();
  refreshClip();
  renderTheme();
  renderSound();
  renderAdv();
  sizeCanvas();
  if (audio.active) connectViz();
  refreshStatus();
  frame();

  /* ---- for Ask Elevix (ask.js): read the settings, and apply an answer that passed the schema check ---- */
  window.ElevixPopup = {
    state: () => ({ theme: appearance.mode, volume: audio.boost, eqPreset: activePresetName() || 'custom' }),
    // returns the list of what changed, in words
    apply(d) {
      const done = [];
      if (d.theme !== 'keep' && MODES.includes(d.theme) && supported) {
        appearance.mode = d.theme;
        if (appearance.mode !== 'off') { appearance.lastMode = appearance.mode; appearance.disabledSites = appearance.disabledSites.filter((h) => h !== host); }
        saveAppearance(); renderTheme(); refreshStatusSoon();
        done.push('theme: ' + modeLabel(d.theme));
      }
      if (d.volume != null && supported) {
        audio.boost = clamp(Math.round(d.volume), 0, 200);
        renderSound(); audioChanged();
        done.push('volume: ' + audio.boost + '%');
      }
      if (d.eqPreset !== 'keep' && supported) {
        const p = LS.PRESETS.find((x) => x.name === d.eqPreset);
        if (p) { applyPreset(p); done.push('equalizer: ' + p.name); }
      }
      if (d.open === 'clip' || d.open === 'download') {
        const b = $(d.open === 'clip' ? '#clipOpen' : '#dlOpen');
        if (b.disabled) done.push(d.open === 'clip' ? 'no video here to clip' : 'no video here to download');
        else { done.push(d.open === 'clip' ? 'opening the clip editor…' : 'opening the download panel…'); setTimeout(() => b.click(), 1400); }
      }
      return done;
    }
  };
  window.dispatchEvent(new Event('elevix-popup-ready'));
  window.addEventListener('unload', () => cancelAnimationFrame(raf));
})();
