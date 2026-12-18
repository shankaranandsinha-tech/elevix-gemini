/* Elevix – fast-clip data tap. Runs in the page's own JavaScript world.
   Video players hand the browser their video in pieces through Media Source Extensions (MSE).
   This passes a copy of each piece the tab has already downloaded to Elevix's content script in the
   same tab, so Clip Studio can cut a section in seconds instead of re-playing it in real time.
   Some live players (Twitch, Kick – Amazon IVS) feed MSE from a Web Worker; for those the same tap is
   started inside the player's worker and its copies are relayed here.
   Nothing leaves the tab. Protected (DRM) streams stay encrypted and are refused by the clipper. */
(() => {
  'use strict';
  // The one frame it runs in: the hidden copy of a YouTube page that Elevix opens itself to download
  // in the background (its window name carries a one-time code; the page around it is YouTube too).
  const DLF = window.top !== window && /^lumidl:[\w-]{20,}$/.test(window.name || '') && location.origin === 'https://www.youtube.com' &&
    !!location.ancestorOrigins && location.ancestorOrigins.length === 1 && location.ancestorOrigins[0] === 'https://www.youtube.com';
  if (window.top !== window && !DLF) return;
  if (window.__lumiHook) return;
  Object.defineProperty(window, '__lumiHook', { value: true });

  if (DLF) {
    // Never heard: its video always plays muted. The player still sees the mute setting it chose, so it
    // doesn't save "muted" into YouTube's settings for your own player.
    const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
    if (d && d.get && d.set) {
      const want = new WeakMap();
      Object.defineProperty(HTMLMediaElement.prototype, 'muted', {
        configurable: true, enumerable: d.enumerable,
        get() { return want.has(this) ? want.get(this) : d.get.call(this); },
        set(x) { want.set(this, !!x); d.set.call(this, true); }
      });
      const hush = (e) => { if (e.target instanceof HTMLMediaElement) d.set.call(e.target, true); };
      for (const t of ['loadstart', 'play', 'playing', 'volumechange']) addEventListener(t, hush, true);
    }
  }

  const QUEUE_LIMIT = 96 * 1024 * 1024;
  const oURL = URL.createObjectURL;
  let port = null, queue = [], queued = 0;

  function post(msg, buf) {
    if (port) {
      try { port.postMessage(msg, buf ? [buf] : []); } catch (e) { /* ignore */ }
      return;
    }
    if (buf) {
      if (queued + buf.byteLength > QUEUE_LIMIT) return;
      queued += buf.byteLength;
    }
    queue.push([msg, buf]);
  }

  /* A few things only the page's own world can do, asked by the downloader over the same private channel:
     YouTube's quality menu lives on its player element as functions. */
  const ytPlayer = () => [document.getElementById('movie_player'), ...document.querySelectorAll('.html5-video-player')]
    .find((p) => p && typeof p.getAvailableQualityData === 'function' && p.querySelector('video')) || null;
  const CMDS = {
    'yt:info'() {
      const p = ytPlayer();
      if (!p) return null;
      const vd = (p.getVideoData && p.getVideoData()) || {};
      // each quality's real size (a video) or bitrate (live), from the formats the player was given
      let af = [], det = {};
      try {
        const pr = p.getPlayerResponse && p.getPlayerResponse();
        af = (pr && pr.streamingData && pr.streamingData.adaptiveFormats) || [];
        det = (pr && pr.videoDetails) || {};
      } catch (e) { af = []; }
      // a live stream's rewind (DVR): the streamer can turn it off, and the seek bar doesn't show that
      const dvr = det.videoId && det.videoId !== vd.video_id ? null : typeof det.isLiveDvrEnabled === 'boolean' ? det.isLiveDvrEnabled : null;
      const avg = (list, k) => { const v = list.map((f) => +f[k]).filter((n) => n > 0); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };
      const aud = af.filter((f) => /^audio\//.test(f.mimeType || '') && !(f.audioTrack && f.audioTrack.audioIsDefault === false));
      const std = aud.filter((f) => f.itag === 251 || f.itag === 140); // the stereo tracks players pick (not surround)
      const topAud = std.length ? std : aud.sort((a, b) => (+a.bitrate || 0) - (+b.bitrate || 0)).slice(0, 1);
      return {
        qualities: (p.getAvailableQualityData() || []).filter((x) => x && x.isPlayable !== false).map((x) => {
          const vf = af.filter((f) => f.quality === x.quality && /^video\//.test(f.mimeType || ''));
          return { q: String(x.quality), label: String(x.qualityLabel || x.quality), bytes: avg(vf, 'contentLength'), bps: avg(vf, 'averageBitrate') || avg(vf, 'bitrate') };
        }),
        abytes: avg(topAud, 'contentLength'), abps: avg(topAud, 'averageBitrate') || avg(topAud, 'bitrate'),
        current: p.getPlaybackQuality && p.getPlaybackQuality(),
        pref: (p.getPreferredQuality && p.getPreferredQuality()) || 'auto',
        id: vd.video_id || '', live: !!vd.isLive, dvr
      };
    },
    // a fixed quality (YouTube restarts its stream in it); 'auto' hands the choice back to the player
    'yt:setq'(a) {
      const p = ytPlayer();
      if (!p || typeof a.q !== 'string') return false;
      p.setPlaybackQualityRange(a.q, a.q);
      return true;
    },
    // a speed from the player's own speed menu: the fastest it offers that isn't above a.r (returns it)
    'yt:rate'(a) {
      const p = ytPlayer();
      if (!p || typeof p.setPlaybackRate !== 'function') return 0;
      const want = typeof a.r === 'number' && a.r > 0 ? a.r : 1;
      const offered = (typeof p.getAvailablePlaybackRates === 'function' ? p.getAvailablePlaybackRates() : [1]).filter((x) => x <= want);
      const r = offered.length ? Math.max(...offered) : 1;
      p.setPlaybackRate(r);
      return r;
    }
  };

  addEventListener('message', (e) => {
    if (port || e.source !== window || !e.data || e.data.__lumisonic !== 'tap-port' || !e.ports || !e.ports[0]) return;
    port = e.ports[0];
    port.onmessage = (ev) => {
      const m = ev.data;
      if (!m || typeof m.cmd !== 'string' || !Object.prototype.hasOwnProperty.call(CMDS, m.cmd)) return;
      let res = null;
      try { res = CMDS[m.cmd](m.args || {}); } catch (err) { res = null; }
      try { port.postMessage({ t: 'reply', id: m.id, res }); } catch (err) { /* ignore */ }
    };
    for (const [m, b] of queue) { try { port.postMessage(m, b ? [b] : []); } catch (err) { /* ignore */ } }
    queue = []; queued = 0;
  });
  // 'early' tells the clipper whether it saw the page from the start (manifest) or was added later.
  post({ t: 'boot', early: document.readyState === 'loading' });
  window.postMessage({ __lumisonic: 'tap-hello' }, '*');

  /* The MSE tap itself. Self-contained (it is also stringified into worker code), so it may only use
     its arguments: G = the global scope, send(msg, transferBuffer), href() = page address. */
  function tap(G, send, href) {
    const MS = G.MediaSource, SB = G.SourceBuffer;
    if (!MS || !SB || Object.prototype.hasOwnProperty.call(SB.prototype, '__lumiTap')) return false;
    Object.defineProperty(SB.prototype, '__lumiTap', { value: true });
    const MP = MS.prototype, P = SB.prototype;
    const oAdd = MP.addSourceBuffer, oAppend = P.appendBuffer, oAbort = P.abort, oChange = P.changeType;
    const msIds = new WeakMap(), sbMeta = new WeakMap();
    let seq = 0;
    const msId = (ms) => {
      let id = msIds.get(ms);
      if (!id) { id = ++seq; msIds.set(ms, id); send({ t: 'ms', ms: id, href: href() }); }
      return id;
    };
    MP.addSourceBuffer = function (type) {
      const sb = oAdd.apply(this, arguments);
      try {
        const id = ++seq;
        sbMeta.set(sb, { id, ms: this });
        send({ t: 'sb', sb: id, ms: msId(this), mime: String(type) });
      } catch (e) { /* ignore */ }
      return sb;
    };
    P.appendBuffer = function (data) {
      const r = oAppend.apply(this, arguments); // throws exactly as before; only accepted data is copied
      try {
        let m = sbMeta.get(this);
        if (!m) { m = { id: ++seq, ms: null }; sbMeta.set(this, m); send({ t: 'sb', sb: m.id, ms: 0, mime: '' }); }
        const u = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
        const copy = u.slice();
        let dur = NaN;
        try { dur = m.ms ? m.ms.duration : NaN; } catch (e) { /* ignore */ }
        send({
          t: 'data', sb: m.id, buf: copy.buffer, tso: this.timestampOffset, aws: this.appendWindowStart,
          awe: this.appendWindowEnd, dur, href: href()
        }, copy.buffer);
      } catch (e) { /* ignore */ }
      return r;
    };
    P.abort = function () {
      const r = oAbort.apply(this, arguments);
      try { const m = sbMeta.get(this); if (m) send({ t: 'abort', sb: m.id }); } catch (e) { /* ignore */ }
      return r;
    };
    if (oChange) {
      P.changeType = function (type) {
        const r = oChange.apply(this, arguments);
        try { const m = sbMeta.get(this); if (m) send({ t: 'ctype', sb: m.id, mime: String(type) }); } catch (e) { /* ignore */ }
        return r;
      };
    }
    if (G.URL && G.document) { // main thread: learn which blob: URL belongs to which MediaSource
      const oCreate = G.URL.createObjectURL;
      G.URL.createObjectURL = function (obj) {
        const u = oCreate.apply(this, arguments);
        try { if (obj instanceof MS) send({ t: 'url', ms: msId(obj), url: u }); } catch (e) { /* ignore */ }
        return u;
      };
    }
    return true;
  }

  tap(window, post, () => location.href);

  /* ---------------------------------------------------- worker-fed players */

  // Runs first inside a wrapped worker: waits for our port, then taps the worker's own MediaSource.
  const BOOT = (tapSrc) => `(() => {
  let port = null, q = [], qb = 0;
  const send = (m, b) => {
    if (port) { try { port.postMessage(m, b ? [b] : []); } catch (e) {} return; }
    if (b) { if (qb + b.byteLength > 64 * 1024 * 1024) return; qb += b.byteLength; }
    q.push([m, b]);
  };
  self.addEventListener('message', function grab(e) {
    if (!e.data || e.data.__lumisonic !== 'wport' || !e.ports || !e.ports[0]) return;
    e.stopImmediatePropagation();
    self.removeEventListener('message', grab);
    port = e.ports[0];
    for (const [m, b] of q) { try { port.postMessage(m, b ? [b] : []); } catch (err) {} }
    q = []; qb = 0;
  });
  try { (${tapSrc})(self, send, () => ''); } catch (e) {}
})();
`;

  // A worker started from a file now runs from our blob: — make its script still see its own address, so
  // the files it loads next to itself (a player's .wasm, say) resolve where they always did.
  const BASE = (abs) => `(() => {
  const base = ${JSON.stringify(abs)};
  const fix = (u) => { try { return typeof u === 'string' && !/^[a-z][a-z0-9+.-]*:/i.test(u) ? new URL(u, base).href : u; } catch (e) { return u; } };
  try { const L = new URL(base); Object.defineProperty(self, 'location', { configurable: true, get: () => L }); } catch (e) {}
  const oFetch = self.fetch;
  if (oFetch) self.fetch = function (i, o) { return oFetch.call(this, fix(i), o); };
  const oImp = self.importScripts;
  self.importScripts = function () { return oImp.apply(this, Array.prototype.map.call(arguments, fix)); };
  const X = self.XMLHttpRequest && self.XMLHttpRequest.prototype;
  if (X) { const oOpen = X.open; X.open = function (m, u) { const a = Array.prototype.slice.call(arguments); a[1] = fix(String(u)); return oOpen.apply(this, a); }; }
  const OW = self.Worker;
  if (OW) { const W = function Worker(u, o) { return new OW(fix(String(u)), o); }; W.prototype = OW.prototype; self.Worker = W; }
})();
`;

  const OW = window.Worker, MSG = window.MediaSource;
  const workersCanMSE = !!(OW && MSG && MSG.canConstructInDedicatedWorker);
  const PLAYERISH = /ivs|wasmworker|player|hls|dash|shaka|mse|media|video|stream|transmux|demux/i;
  let wk = 0, ttPolicy;

  // Same-origin blob: sources are read so only workers that drive a player get wrapped.
  function readBlob(url) {
    try {
      const x = new XMLHttpRequest();
      x.open('GET', url, false);
      x.send();
      return x.status === 200 || x.status === 0 ? x.responseText : null;
    } catch (e) { return null; }
  }

  function trusted(u) {
    if (!window.trustedTypes) return u;
    if (ttPolicy === undefined) {
      try { ttPolicy = window.trustedTypes.createPolicy('lumisonic-worker', { createScriptURL: (s) => s }); } catch (e) { ttPolicy = null; }
    }
    return ttPolicy ? ttPolicy.createScriptURL(u) : u;
  }

  function relay(m, k) {
    if (!m || typeof m !== 'object') return;
    const pre = 'w' + k + '.';
    if (m.sb != null) m.sb = pre + m.sb;
    if (m.ms) m.ms = pre + m.ms;
    if (m.t === 'ms') m.worker = true;
    if ('href' in m) m.href = location.href;
    post(m, m.buf || null);
  }

  function wrapped(url, opts) {
    if (opts && opts.type === 'module') return null; // players we know use classic workers
    const s = String(url);
    let src;
    if (s.startsWith('blob:')) {
      const text = readBlob(s);
      if (!text || !/MediaSource|amazon-ivs|wasmworker/i.test(text)) return null;
      src = BOOT(tap.toString()) + '\n' + text; // blob code already uses absolute URLs
    } else {
      if (!PLAYERISH.test(s)) return null;
      const abs = new URL(s, document.baseURI).href;
      if (new URL(abs).origin !== location.origin) return null; // a cross-origin worker script can't be wrapped
      src = BOOT(tap.toString()) + BASE(abs) + `\nimportScripts(${JSON.stringify(abs)});`;
    }
    const bu = oURL.call(URL, new Blob([src], { type: 'text/javascript' }));
    const w = new OW(trusted(bu), opts); // throws (and we fall back) if the page's CSP forbids it
    setTimeout(() => URL.revokeObjectURL(bu), 30000);
    const k = ++wk;
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => relay(e.data, k);
    w.postMessage({ __lumisonic: 'wport' }, [ch.port2]);
    post({ t: 'worker', k, url: s.slice(0, 120) });
    return w;
  }

  if (workersCanMSE) {
    const Wrapped = function Worker(url, opts) {
      if (!new.target) return OW(url, opts); // same TypeError as the real constructor
      let w = null;
      try { w = wrapped(url, opts); } catch (e) { w = null; }
      return w || new OW(url, opts);
    };
    Wrapped.prototype = OW.prototype;
    try { Object.defineProperty(Wrapped, 'toString', { value: () => OW.toString() }); } catch (e) { /* ignore */ }
    window.Worker = Wrapped;
  }
})();
