/* Elevix – offscreen audio engine.
   tab audio -> preamp -> 10-band EQ -> boost gain -> limiter -> makeup -> analyser -> speakers */

const sessions = new Map(); // tabId -> session
const SPEC_BINS = 64;
const F_MIN = 22;
const F_MAX = 22627;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const dbToGain = (db) => Math.pow(10, db / 20);

function normalize(s) {
  const d = LS.DEFAULT_AUDIO;
  const bands = Array.isArray(s && s.bands) && s.bands.length === 10 ? s.bands.map(Number) : d.bands.slice();
  return {
    boost: clamp(Number(s && s.boost != null ? s.boost : d.boost), 0, 200),
    eqOn: s && s.eqOn != null ? !!s.eqOn : d.eqOn,
    bands,
    preamp: clamp(Number(s && s.preamp != null ? s.preamp : d.preamp), -12, 12),
    limiter: s && s.limiter != null ? !!s.limiter : d.limiter
  };
}

function apply(sess, settings) {
  sess.settings = normalize(settings);
  const s = sess.settings;
  const ctx = sess.ctx;
  const t = ctx.currentTime;
  const tc = 0.025;

  sess.boost.gain.setTargetAtTime(s.boost / 100, t, tc);
  sess.pre.gain.setTargetAtTime(dbToGain(s.eqOn ? s.preamp : 0), t, tc);
  sess.filters.forEach((f, i) => f.gain.setTargetAtTime(s.eqOn ? clamp(s.bands[i], LS.MIN_DB, LS.MAX_DB) : 0, t, tc));

  // Limiter: hard-ish brick wall just under 0 dBFS so a 200% boost saturates cleanly instead of crackling.
  const thr = s.limiter ? -3 : 0;
  const ratio = s.limiter ? 20 : 1;
  sess.limiter.threshold.setTargetAtTime(thr, t, 0.01);
  sess.limiter.ratio.setValueAtTime(ratio, t);
  // Chrome's compressor adds automatic make-up gain; take it back out so 100% stays "original".
  const full = dbToGain(thr + (0 - thr) / ratio);
  sess.makeup.gain.setTargetAtTime(s.limiter ? Math.pow(full, 0.6) : 1, t, tc);
}

async function startSession(tabId, streamId, settings) {
  const existing = sessions.get(tabId);
  if (existing) {
    apply(existing, settings);
    return existing;
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false
  });

  const ctx = new AudioContext({ latencyHint: 'interactive' });
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});

  const source = ctx.createMediaStreamSource(stream);
  const pre = ctx.createGain();
  const filters = LS.FREQS.map((f, i) => {
    const b = ctx.createBiquadFilter();
    b.type = LS.bandType(i);
    b.frequency.value = f;
    b.Q.value = LS.Q;
    b.gain.value = 0;
    return b;
  });
  const boost = ctx.createGain();
  const limiter = ctx.createDynamicsCompressor();
  limiter.knee.value = 0;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.12;
  const makeup = ctx.createGain();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 4096;
  analyser.smoothingTimeConstant = 0.7;
  analyser.minDecibels = -90;
  analyser.maxDecibels = -15;

  let node = source;
  [pre, ...filters, boost, limiter, makeup, analyser].forEach((n) => { node.connect(n); node = n; });
  analyser.connect(ctx.destination);

  const sess = {
    tabId, stream, ctx, pre, filters, boost, limiter, makeup, analyser,
    freq: new Uint8Array(analyser.frequencyBinCount),
    time: new Float32Array(analyser.fftSize),
    settings: normalize(settings)
  };
  apply(sess, settings);
  sessions.set(tabId, sess);

  stream.getAudioTracks().forEach((tr) => tr.addEventListener('ended', () => {
    if (sessions.get(tabId) === sess) {
      stopSession(tabId);
      chrome.runtime.sendMessage({ target: 'background', type: 'audio:ended', tabId, count: sessions.size }).catch(() => {});
    }
  }));
  return sess;
}

function stopSession(tabId) {
  const sess = sessions.get(tabId);
  if (!sess) return;
  sessions.delete(tabId);
  try { sess.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
  try { sess.ctx.close(); } catch (e) { /* ignore */ }
}

/* --------------------------------------------------------------- messages */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  (async () => {
    try {
      const { tabId } = msg;
      switch (msg.type) {
        case 'start': {
          const sess = await startSession(tabId, msg.streamId, msg.settings);
          sendResponse({ ok: true, active: true, settings: sess.settings, count: sessions.size });
          break;
        }
        case 'update': {
          const sess = sessions.get(tabId);
          if (!sess) { sendResponse({ ok: false, active: false, count: sessions.size }); break; }
          apply(sess, msg.settings);
          sendResponse({ ok: true, active: true, settings: sess.settings, count: sessions.size });
          break;
        }
        case 'status': {
          const sess = sessions.get(tabId);
          sendResponse(sess
            ? { ok: true, active: true, settings: sess.settings, count: sessions.size }
            : { ok: true, active: false, count: sessions.size });
          break;
        }
        case 'stop': {
          stopSession(tabId);
          sendResponse({ ok: true, active: false, count: sessions.size });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown message' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e), count: sessions.size });
    }
  })();
  return true;
});

/* ------------------------------------------------- live spectrum streaming */

function spectrumFor(sess) {
  const { analyser, freq, time, ctx } = sess;
  analyser.getByteFrequencyData(freq);
  analyser.getFloatTimeDomainData(time);

  const nyq = ctx.sampleRate / 2;
  const n = freq.length;
  const bins = new Array(SPEC_BINS);
  for (let j = 0; j < SPEC_BINS; j++) {
    const f0 = F_MIN * Math.pow(F_MAX / F_MIN, j / SPEC_BINS);
    const f1 = Math.min(nyq, F_MIN * Math.pow(F_MAX / F_MIN, (j + 1) / SPEC_BINS));
    const i0 = (f0 / nyq) * n;
    const i1 = (f1 / nyq) * n;
    let v;
    if (i1 - i0 < 1) {
      const c = (i0 + i1) / 2;
      const lo = Math.min(n - 1, Math.floor(c));
      const fr = c - lo;
      v = freq[lo] * (1 - fr) + freq[Math.min(n - 1, lo + 1)] * fr;
    } else {
      v = 0;
      for (let k = Math.floor(i0); k <= Math.min(n - 1, Math.ceil(i1)); k++) if (freq[k] > v) v = freq[k];
    }
    bins[j] = Math.round(v);
  }
  let peak = 0;
  for (let i = 0; i < time.length; i++) { const a = Math.abs(time[i]); if (a > peak) peak = a; }
  return { active: true, bins, peak };
}

chrome.runtime.onConnect.addListener((port) => {
  if (!port.name || !port.name.startsWith('viz:')) return;
  const tabId = Number(port.name.slice(4));
  const timer = setInterval(() => {
    const sess = sessions.get(tabId);
    try {
      port.postMessage(sess ? spectrumFor(sess) : { active: false });
    } catch (e) { clearInterval(timer); }
  }, 33);
  port.onDisconnect.addListener(() => clearInterval(timer));
});
