/* Elevix – Clip Studio.
   Adds a Clip button to videos and a timeline editor. The chosen section is cut straight from the video
   data the player already downloaded (fastcut.js), so a clip is ready in seconds without re-playing it.
   Real-time recording is kept only as a fallback for players that don't allow that.
   Live streams (YouTube, Twitch, Kick…) get a live timeline: everything watched since the page opened is
   kept as a rolling buffer (plus YouTube's own rewind window), with one-click "last 30 s" style clips. */
(() => {
  'use strict';
  if (window.top !== window) return;
  if (window.__elevixClip) return;
  window.__elevixClip = true;

  const MAX_CLIP = 1800; // seconds (30 minutes)
  const MIN_CLIP = 0.5;
  const isYT = /(^|\.)youtube\.com$/.test(location.hostname);
  // YouTube Studio: its video slides under the top bar, and the floating button would cover Save there.
  const isStudio = location.hostname === 'studio.youtube.com';
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // play() only settles once the video actually moves — a stalled stream would wait forever.
  const playSoon = (v) => Promise.race([v.play().catch(() => {}), sleep(3000)]);
  const enc = encodeURIComponent;

  let prefs = { enabled: true, format: 'mp4', size: 'orig', bg: true };

  // Sites like YouTube enforce Trusted Types; go through a policy when one is available.
  let tt = null;
  try { tt = window.trustedTypes && window.trustedTypes.createPolicy('elevix-ui', { createHTML: (s) => s }); } catch (e) { tt = null; }
  window.__elevixTT = tt; // the Download panel (dl.js) shares it
  const setHTML = (node, s) => { node.innerHTML = tt ? tt.createHTML(s) : s; };

  /* ------------------------------------------------------------ helpers */

  function fmt(t, ms = true) {
    t = Math.max(0, Math.round(t * 10) / 10);
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    const ss = ms ? s.toFixed(1).padStart(4, '0') : String(Math.floor(s)).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  function parseT(str) {
    str = String(str).trim();
    if (!str) return NaN;
    const parts = str.split(':').map(Number);
    if (parts.some(Number.isNaN)) return NaN;
    return parts.reduce((a, p) => a * 60 + p, 0);
  }

  function pageTitle() {
    return (document.title || location.hostname).replace(/^\(\d+\)\s*/, '').replace(/\s*[-–|]\s*YouTube$/, '').trim() || 'clip';
  }

  function shareLink(t) {
    try {
      const u = new URL(location.href);
      if (isYT) {
        const id = u.searchParams.get('v') || (u.hostname === 'youtu.be' ? u.pathname.slice(1) : '') || (u.pathname.match(/^\/live\/([\w-]{6,})/) || [])[1];
        if (id) return S.live ? `https://youtu.be/${id}` : `https://youtu.be/${id}?t=${Math.floor(t)}`;
      }
      u.hash = '';
      return u.toString();
    } catch (e) { return location.href; }
  }

  function isAd() {
    if (!isYT) return false;
    const p = document.querySelector('#movie_player');
    return !!(p && p.classList.contains('ad-showing'));
  }

  function videos() {
    return [...document.querySelectorAll('video')].filter((v) => {
      const r = v.getBoundingClientRect();
      return r.width >= 160 && r.height >= 90 && getComputedStyle(v).visibility !== 'hidden';
    });
  }

  function mainVideo() {
    let best = null, bestArea = 0;
    for (const v of videos()) {
      const r = v.getBoundingClientRect();
      const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
      const h = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      const a = w * h + (v.readyState > 0 ? 1 : 0);
      if (a > bestArea) { best = v; bestArea = a; }
    }
    return best;
  }

  function videoAt(x, y) {
    return document.elementsFromPoint(x, y).find((el) => {
      if (el.tagName !== 'VIDEO') return false;
      const r = el.getBoundingClientRect();
      return r.width >= 200 && r.height >= 110;
    }) || null;
  }

  function seek(v, t) {
    return new Promise((res) => {
      if (Math.abs(v.currentTime - t) < 0.02 && !v.seeking) return res();
      const done = () => { v.removeEventListener('seeked', done); clearTimeout(to); res(); };
      const to = setTimeout(done, 4000);
      v.addEventListener('seeked', done);
      v.currentTime = t;
    });
  }

  const MP4 = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4'];
  const WEBM = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  const firstSupported = (list) => (window.MediaRecorder ? list.find((m) => MediaRecorder.isTypeSupported(m)) : null) || null;
  const mimeFor = (f) => firstSupported(f === 'mp4' ? MP4 : WEBM);
  function pickFormat(pref) {
    if (pref === 'mp4' && mimeFor('mp4')) return 'mp4';
    if (mimeFor('webm')) return 'webm';
    return mimeFor('mp4') ? 'mp4' : 'webm';
  }

  /* ------------------------------------------------- size / compression plan */

  const SIZE_OPTS = [
    { id: 'orig', label: 'Original' },
    { id: '100', label: '100 MB', mb: 100 },
    { id: '25', label: '25 MB', mb: 25 },
    { id: '20', label: '20 MB', mb: 20 },
    { id: '10', label: '10 MB', mb: 10 }
  ];

  /* Works out the bitrate / resolution / frame rate needed to land under the chosen size.
     The H.264 encoder holds its bitrate closely, so size ≈ (video + audio bitrate) × length. */
  function planFor(len, w, h, choice, fps) {
    w = w || 1280; h = h || 720;
    fps = Math.min(60, Math.max(10, fps || 30));
    const even = (x) => Math.max(2, Math.round(x / 2) * 2);
    const opt = SIZE_OPTS.find((o) => o.id === choice) || SIZE_OPTS[0];
    const target = opt.mb ? opt.mb * 1e6 : 0;
    const vNative = Math.min(24e6, Math.max(0.8e6, w * h * fps * 0.085));
    const aNative = 160e3;
    const nativeBytes = ((vNative + aNative) * len) / 8;
    const base = { target, label: opt.label, srcW: w, srcH: h, srcFps: fps };

    if (!target || nativeBytes <= target * 0.95) {
      return { ...base, mode: 'native', vbps: vNative, abps: aNative, outW: even(w), outH: even(h), fps, bytes: nativeBytes, tooLong: false, quality: 'Original quality', qc: 'g', underTarget: !!target };
    }

    const outFps = fps > 31 ? 30 : fps;      // 60 fps → 30 fps buys a lot of sharpness at small sizes
    const abps = len <= 90 ? 128e3 : 96e3;   // AAC; some encoders don't go lower than 96 kbps
    let vbps = (target * 8 * 0.93) / len - abps;
    const tooLong = vbps < 120e3;
    vbps = Math.max(vbps, 120e3);
    const needPx = vbps / (0.08 * outFps);
    const scale = Math.min(1, Math.sqrt(needPx / (w * h)));
    const stds = [2160, 1440, 1080, 720, 540, 480, 360, 240, 180];
    let outH = scale >= 0.999 ? h : (stds.find((s) => s <= h && s <= h * scale * 1.15) || Math.min(180, h));
    const outW = even((outH * w) / h);
    outH = even(outH);
    const bpp = vbps / (outW * outH * outFps);
    const q = tooLong ? ['Too long for this size', 'r'] : bpp >= 0.1 ? ['Excellent', 'g'] : bpp >= 0.06 ? ['Good', 'g'] : bpp >= 0.035 ? ['Fair', 'o'] : ['Low', 'r'];
    return { ...base, mode: 'scaled', vbps, abps, outW, outH, fps: outFps, bytes: Math.min(target, ((vbps + abps) * len) / 8), tooLong, quality: q[0], qc: q[1], underTarget: false };
  }

  // Rough time a fast cut takes: decode + encode run several times faster than real time.
  function cutSeconds(len, plan, missingSec) {
    const load = missingSec > 0 ? missingSec / 12 + 1 : 0;
    const work = len * (0.08 + ((plan.srcW * plan.srcH * plan.srcFps) / (1920 * 1080 * 30)) * 0.2);
    return Math.max(1, Math.round(load + work + 0.5));
  }

  const fmtMB = (b) => { const mb = b / 1e6; return (mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)) + ' MB'; };

  /* -------------------------------------------------------------- icons */

  const I = {
    cut: '<svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12"/></svg>',
    x: '<svg viewBox="0 0 24 24" style="fill:currentColor;stroke:none"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>',
    facebook: '<svg viewBox="0 0 24 24" style="fill:currentColor;stroke:none"><path d="M14 9V7.2c0-.8.4-1.2 1.3-1.2H17V3h-2.7C11.6 3 10.5 4.7 10.5 6.9V9H8v3h2.5v9H14v-9h2.6l.4-3z"/></svg>',
    instagram: '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r=".7" fill="currentColor"/></svg>',
    tiktok: '<svg viewBox="0 0 24 24" style="fill:currentColor;stroke:none"><path d="M16.5 3h-3v11.3a2.6 2.6 0 1 1-2.6-2.6c.3 0 .5 0 .8.1V8.7a5.6 5.6 0 1 0 4.8 5.5V8.9c1 .8 2.2 1.2 3.5 1.2V7.1c-2 0-3.5-1.6-3.5-4.1z"/></svg>',
    whatsapp: '<svg viewBox="0 0 24 24"><path d="M3 21l1.6-4.6A9 9 0 1 1 8 19.6z"/><path d="M9 9.5c.3 2 2.5 4.4 5 5l1.3-1.3-2-1.2-.9.7c-.8-.4-1.6-1.2-2-2l.7-.9-1.2-2z"/></svg>',
    reddit: '<svg viewBox="0 0 24 24"><circle cx="12" cy="14" r="6"/><circle cx="9.5" cy="13.5" r="1" fill="currentColor"/><circle cx="14.5" cy="13.5" r="1" fill="currentColor"/><path d="M9.8 16.5c1.4 1 2.9 1 4.4 0"/><circle cx="18.5" cy="8" r="1.6"/><path d="M12 8l1-4 4.5 1"/></svg>',
    linkedin: '<svg viewBox="0 0 24 24"><text x="12" y="17.5" font-size="14" font-weight="800" text-anchor="middle" fill="currentColor" stroke="none" font-family="Arial,sans-serif">in</text></svg>',
    telegram: '<svg viewBox="0 0 24 24" style="fill:currentColor;stroke:none"><path d="M21.5 3.5 2.8 10.7c-.8.3-.8 1.4 0 1.7l4.7 1.5 1.8 5.6c.2.7 1.1.9 1.6.4l2.6-2.4 4.7 3.5c.6.4 1.4.1 1.6-.7L22.9 4.9c.2-.9-.6-1.7-1.4-1.4zM9.5 13.5l8.9-5.6-6.9 6.7-.3 3.1z"/></svg>'
  };

  const PLATFORMS = [
    { id: 'x', name: 'X', bg: '#000', url: (m) => `https://x.com/intent/post?text=${enc(m.title)}&url=${enc(m.link)}` },
    { id: 'facebook', name: 'Facebook', bg: '#1877f2', url: () => 'https://www.facebook.com/' },
    { id: 'instagram', name: 'Instagram', bg: 'linear-gradient(45deg,#f9a03f,#e1306c 55%,#833ab4)', url: () => 'https://www.instagram.com/' },
    { id: 'tiktok', name: 'TikTok', bg: '#111', url: () => 'https://www.tiktok.com/upload' },
    { id: 'whatsapp', name: 'WhatsApp', bg: '#25d366', url: () => 'https://web.whatsapp.com/' },
    { id: 'reddit', name: 'Reddit', bg: '#ff4500', url: (m) => `https://www.reddit.com/submit?title=${enc(m.title)}` },
    { id: 'linkedin', name: 'LinkedIn', bg: '#0a66c2', url: () => 'https://www.linkedin.com/feed/' },
    { id: 'telegram', name: 'Telegram', bg: '#27a7e7', url: () => 'https://web.telegram.org/' }
  ];

  /* ---------------------------------------------------------- shadow UI */

  const CSS = `
:host{all:initial}
*{box-sizing:border-box;font-family:"Segoe UI Variable Text","Segoe UI",Roboto,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer}
input{font:inherit}
svg{width:1em;height:1em;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;flex:none}
[hidden]{display:none!important}

.fab{position:fixed;display:inline-flex;align-items:center;gap:7px;padding:8px 15px 8px 11px;border-radius:99px;pointer-events:auto;color:#fff;font-size:13px;font-weight:650;
  background:linear-gradient(135deg,#22d3ee,#8b5cf6 58%,#ec4899);box-shadow:0 8px 26px rgba(139,92,246,.55),inset 0 1px 0 rgba(255,255,255,.4);
  visibility:hidden;opacity:0;transform:translateY(-5px) scale(.96);transition:opacity .2s,transform .2s,visibility .2s}
.fab.show{visibility:visible;opacity:1;transform:none}
.fab:hover{filter:brightness(1.1);transform:translateY(-1px)}
.fab svg{font-size:17px}

.dock{position:fixed;left:50%;bottom:22px;width:min(680px,calc(100vw - 24px));pointer-events:auto;color:#eef0fa;font-size:13px;line-height:1.4;
  transform:translate(calc(-50% + var(--dx,0px)),var(--dy,0px));
  background:linear-gradient(180deg,rgba(30,27,52,.97),rgba(13,12,24,.98));border:1px solid rgba(255,255,255,.11);border-radius:22px;
  box-shadow:0 30px 80px rgba(0,0,0,.65),0 0 0 1px rgba(139,92,246,.18),inset 0 1px 0 rgba(255,255,255,.07);animation:rise .4s cubic-bezier(.2,.8,.2,1);overflow:hidden}
@keyframes rise{from{opacity:0;margin-bottom:-24px}}
.dock::before{content:"";position:absolute;inset:0;pointer-events:none;background:radial-gradient(60% 80% at 0% 0%,rgba(139,92,246,.22),transparent 60%),radial-gradient(50% 70% at 100% 100%,rgba(34,211,238,.14),transparent 60%)}
.dock>*{position:relative}

.hd{display:flex;align-items:center;gap:11px;padding:13px 14px 0 16px;cursor:grab;user-select:none;touch-action:none}
.logo{width:32px;height:32px;border-radius:10px;display:grid;place-items:center;font-size:17px;color:#fff;background:linear-gradient(135deg,#22d3ee,#8b5cf6 60%,#ec4899);box-shadow:0 5px 16px rgba(139,92,246,.5)}
.ttl{flex:1;min-width:0;display:flex;flex-direction:column}
.ttl b{font-size:14px;font-weight:700}
.ttl span{color:#8d92ab;font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.x{width:30px;height:30px;border-radius:50%;display:grid;place-items:center;color:#9aa0bb;font-size:16px;transition:.2s}
.x:hover{background:rgba(255,255,255,.1);color:#fff}

.view{display:none;padding:6px 18px 16px}
.dock[data-mode=edit] .v-edit,.dock[data-mode=rec] .v-rec,.dock[data-mode=done] .v-done,.dock[data-mode=msg] .v-msg{display:block}

.times{display:grid;grid-template-columns:1fr auto 1fr;align-items:end;gap:10px;margin-top:8px}
.tbox label{display:block;font-size:10.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#8d92ab;margin-bottom:5px}
.tbox.r{text-align:right}.tbox.r .tin{margin-left:auto}
.tin{display:inline-flex;align-items:center;border-radius:12px;background:rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.1);overflow:hidden}
.tin button{width:28px;height:34px;color:#9aa0bb;font-size:16px;transition:.15s}
.tin button:hover{background:rgba(255,255,255,.1);color:#fff}
.tin input{width:78px;height:34px;text-align:center;background:none;border:0;outline:0;color:#fff;font-weight:650;font-variant-numeric:tabular-nums;font-size:14px}
.tin:focus-within{border-color:#a78bfa;box-shadow:0 0 0 3px rgba(139,92,246,.25)}
.len{text-align:center;padding:0 6px}
.len b{display:block;font-size:24px;line-height:1;font-weight:750;letter-spacing:-.02em;font-variant-numeric:tabular-nums;background:linear-gradient(135deg,#22d3ee,#a78bfa,#ec4899);-webkit-background-clip:text;background-clip:text;color:transparent}
.len small{font-size:10.5px;color:#8d92ab}
.len.bad b{background:linear-gradient(135deg,#fbbf24,#ef4444);-webkit-background-clip:text;background-clip:text}

.track{position:relative;height:76px;margin:12px 0 6px;user-select:none;touch-action:none}
.inner{position:absolute;left:14px;right:14px;top:0;bottom:0;cursor:pointer}
.ticks{position:absolute;left:0;right:0;top:0;height:16px;pointer-events:none}
.tick{position:absolute;top:0;font-size:10px;color:#7d8299;transform:translateX(-50%);font-variant-numeric:tabular-nums}
.tick::after{content:"";position:absolute;left:50%;top:13px;width:1px;height:5px;background:rgba(255,255,255,.2)}
.bar{position:absolute;left:0;right:0;top:20px;height:40px;border-radius:11px;border:1px solid rgba(255,255,255,.09);
  background:repeating-linear-gradient(90deg,rgba(255,255,255,.07) 0 2px,transparent 2px 7px),rgba(255,255,255,.05)}
.sel{position:absolute;top:16px;height:48px;border-radius:11px;cursor:grab;border:2px solid #a78bfa;
  background:linear-gradient(180deg,rgba(139,92,246,.38),rgba(34,211,238,.2));box-shadow:0 0 26px rgba(139,92,246,.5)}
.sel:active{cursor:grabbing}
.h{position:absolute;top:-6px;bottom:-6px;width:14px;border-radius:8px;background:#fff;cursor:ew-resize;box-shadow:0 3px 12px rgba(0,0,0,.55),0 0 16px rgba(167,139,250,.95)}
.h::after{content:"";position:absolute;left:5px;right:5px;top:50%;height:16px;margin-top:-8px;border-left:2px solid rgba(90,60,200,.55);border-right:2px solid rgba(90,60,200,.55)}
.hs{left:-9px}.he{right:-9px}
.ph{position:absolute;top:12px;bottom:4px;width:2px;margin-left:-1px;background:#22d3ee;box-shadow:0 0 10px #22d3ee;pointer-events:none;z-index:3}
.ph::before{content:"";position:absolute;top:-4px;left:-4px;width:10px;height:10px;border-radius:50%;background:#22d3ee}

.ov{position:relative;display:none;height:8px;margin:0 14px 10px;border-radius:6px;background:rgba(255,255,255,.08);cursor:pointer}
.ov.show{display:block}
.ovw{position:absolute;top:0;bottom:0;min-width:10px;border-radius:6px;background:linear-gradient(90deg,#22d3ee,#8b5cf6);cursor:grab;box-shadow:0 0 10px rgba(139,92,246,.6)}
.ovs{position:absolute;top:-3px;bottom:-3px;min-width:2px;border-radius:3px;background:rgba(255,255,255,.75);pointer-events:none}

.tools{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:6px}
.tools .sp{flex:1}
.pill{display:inline-flex;align-items:center;gap:6px;padding:7px 12px;border-radius:11px;font-size:12px;font-weight:600;color:#c3c7dc;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.09);transition:.18s}
.pill:hover{background:rgba(255,255,255,.12);color:#fff}
.pill svg{font-size:14px}
.pill.sq{width:32px;padding:7px 0;justify-content:center;font-size:15px}
.pill kbd{font:700 10px/1 inherit;padding:2px 5px;border-radius:5px;background:rgba(255,255,255,.12);color:#fff}

.ft{display:flex;align-items:center;gap:9px;margin-top:14px;padding-top:13px;border-top:1px solid rgba(255,255,255,.08)}
.note{flex:1;min-width:0;font-size:11.5px;color:#8d92ab}
.note.err{color:#fda4af}
.fmt{display:inline-flex;padding:3px;border-radius:11px;background:rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.09)}
.fmt button{padding:5px 11px;border-radius:8px;font-size:11.5px;font-weight:700;color:#8d92ab;transition:.2s}
.fmt button.on{color:#fff;background:linear-gradient(135deg,rgba(34,211,238,.3),rgba(139,92,246,.5))}
.fmt button:disabled{opacity:.3;cursor:not-allowed}
.sizes{display:flex;align-items:center;gap:12px;margin-top:14px;flex-wrap:wrap}
.lab2{font-size:10.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#8d92ab;white-space:nowrap}
.chips{display:flex;gap:6px;flex-wrap:wrap}
.chip{padding:6px 12px;border-radius:10px;font-size:12px;font-weight:650;color:#b4b9d0;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.09);transition:.18s}
.chip:hover{background:rgba(255,255,255,.11);color:#fff}
.chip.on{color:#fff;border-color:rgba(167,139,250,.6);background:linear-gradient(135deg,rgba(34,211,238,.22),rgba(139,92,246,.4));box-shadow:0 0 16px rgba(139,92,246,.3)}
.plan{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:9px;font-size:11.5px;color:#8d92ab}
.plan b{color:#e3e6f5;font-weight:700}
.plan .q{padding:2px 9px;border-radius:99px;font-weight:700;font-size:10.5px}
.q.g{background:rgba(52,211,153,.14);color:#6ee7b7}.q.o{background:rgba(245,158,11,.16);color:#fcd34d}.q.r{background:rgba(244,63,94,.16);color:#fda4af}
.plan .tip{color:#fcd34d}
.liverow{margin-top:12px}
.livebadge{display:inline-flex;align-items:center;gap:6px;margin-left:auto;padding:4px 10px;border-radius:99px;font-size:10.5px;font-weight:800;letter-spacing:.08em;color:#fecaca;background:rgba(239,68,68,.16);border:1px solid rgba(239,68,68,.35)}
.livebadge i{width:7px;height:7px;border-radius:50%;background:#ef4444;box-shadow:0 0 8px #ef4444;animation:blink 1.6s infinite}
@keyframes blink{50%{opacity:.35}}
.tick.now{color:#fca5a5;font-weight:800}
.dock[data-live=rec] .times,.dock[data-live=rec] .track,.dock[data-live=rec] .ov,.dock[data-live=rec] .tools{display:none}
/* preview: the editor's own player (live streams and videos) */
.stage{display:none;position:relative;margin:8px auto 4px;width:min(100%,calc(min(300px,34vh) * 16 / 9));aspect-ratio:16/9;border-radius:14px;overflow:hidden;
  background:#000;border:1px solid rgba(255,255,255,.1);box-shadow:0 12px 30px rgba(0,0,0,.45)}
.dock[data-pv="1"] .stage{display:block}
.stage canvas{display:block;width:100%;height:100%;cursor:pointer}
.pvbig{position:absolute;left:50%;top:50%;width:56px;height:56px;margin:-28px 0 0 -28px;border-radius:50%;display:grid;place-items:center;color:#fff;font-size:22px;
  background:rgba(15,12,30,.55);border:1px solid rgba(255,255,255,.28);backdrop-filter:blur(6px);box-shadow:0 8px 24px rgba(0,0,0,.5);transition:transform .2s,background .2s}
.pvbig:hover{transform:scale(1.07);background:rgba(139,92,246,.6)}
.pvbig svg{margin-left:3px}
.pvctl{position:absolute;left:0;right:0;bottom:0;display:flex;align-items:center;gap:8px;padding:22px 10px 8px;background:linear-gradient(180deg,transparent,rgba(0,0,0,.78));transition:opacity .25s}
.stage.playing:not(:hover) .pvctl{opacity:0}
.pvctl button{width:28px;height:28px;border-radius:8px;display:grid;place-items:center;color:#e7e9f6;font-size:15px;flex:none;transition:.15s}
.pvctl button:hover{background:rgba(255,255,255,.14);color:#fff}
.pvctl button.on{color:#a5f3fc}
.pvctl button.off{color:#7d8299}
.pvt{font-size:11.5px;font-weight:650;color:#fff;font-variant-numeric:tabular-nums;white-space:nowrap}
.pvago{font-size:10.5px;color:#a5b0cf;font-variant-numeric:tabular-nums;white-space:nowrap}
.pvbar{position:relative;flex:1;height:14px;cursor:pointer;touch-action:none}
.pvbar::before{content:"";position:absolute;left:0;right:0;top:5px;height:4px;border-radius:3px;background:rgba(255,255,255,.22)}
.pvbar i{position:absolute;left:0;top:5px;height:4px;border-radius:3px;background:linear-gradient(90deg,#22d3ee,#a78bfa)}
.pvbar i::after{content:"";position:absolute;right:-5px;top:-3px;width:10px;height:10px;border-radius:50%;background:#fff;box-shadow:0 0 8px rgba(167,139,250,.9)}
.pvgap{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:18px;text-align:center;
  font-size:12.5px;color:#c3c7dc;background:rgba(10,9,20,.84)}
.pvgap .btn{padding:7px 14px;font-size:12px}
.got{position:absolute;left:0;right:0;top:63px;height:4px;pointer-events:none}
.got i{position:absolute;top:0;bottom:0;border-radius:3px;background:rgba(34,211,238,.75);box-shadow:0 0 8px rgba(34,211,238,.6)}
.tag{display:inline-flex;align-items:center;gap:5px;padding:6px 10px;border-radius:10px;font-size:11px;font-weight:750;letter-spacing:.03em;color:#a5f3fc;background:rgba(34,211,238,.1);border:1px solid rgba(34,211,238,.25);white-space:nowrap}
.tag.slow{color:#fcd34d;background:rgba(245,158,11,.1);border-color:rgba(245,158,11,.28)}
.tag svg{font-size:12px}
.note.warn{color:#fcd34d}
.pulse.fast{background:#a78bfa;box-shadow:0 0 0 0 rgba(167,139,250,.7);animation:pulseF 1s infinite}
@keyframes pulseF{70%{box-shadow:0 0 0 12px rgba(167,139,250,0)}100%{box-shadow:0 0 0 0 rgba(167,139,250,0)}}
.meta span.over{background:rgba(244,63,94,.18);color:#fda4af}
.btn{padding:9px 16px;border-radius:12px;font-weight:650;font-size:13px;color:#d4d7ea;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.1);transition:.18s;white-space:nowrap}
.btn:hover{background:rgba(255,255,255,.13);color:#fff}
.btn.pri{color:#fff;border-color:transparent;background:linear-gradient(135deg,#22d3ee,#8b5cf6 55%,#ec4899);box-shadow:0 8px 22px rgba(139,92,246,.45)}
.btn.pri:hover{filter:brightness(1.1);transform:translateY(-1px)}
.btn:disabled{opacity:.4;pointer-events:none}

.rec-row{display:flex;align-items:center;gap:13px;margin-top:10px}
.rec-row>div:nth-child(2){flex:1;display:flex;flex-direction:column}
.rec-row small{color:#8d92ab;font-size:11.5px}
.pulse{width:14px;height:14px;border-radius:50%;background:#ef4444;box-shadow:0 0 0 0 rgba(239,68,68,.7);animation:pulse 1.4s infinite}
.pulse.pause{background:#f59e0b;animation:none}
@keyframes pulse{70%{box-shadow:0 0 0 12px rgba(239,68,68,0)}100%{box-shadow:0 0 0 0 rgba(239,68,68,0)}}
#recPct{font-size:22px;font-weight:750;font-variant-numeric:tabular-nums}
.pbar{height:8px;margin-top:14px;border-radius:6px;background:rgba(255,255,255,.08);overflow:hidden}
.pbar i{display:block;height:100%;width:0;border-radius:6px;background:linear-gradient(90deg,#22d3ee,#8b5cf6,#ec4899);transition:width .15s linear}

.done-grid{display:grid;grid-template-columns:260px 1fr;gap:18px;margin-top:10px}
.pv video{display:block;width:100%;aspect-ratio:16/9;border-radius:14px;background:#000;border:1px solid rgba(255,255,255,.1)}
.meta{display:flex;gap:6px;flex-wrap:wrap;margin-top:9px}
.meta span{padding:3px 9px;border-radius:99px;font-size:11px;font-weight:650;color:#c3c7dc;background:rgba(255,255,255,.07)}
.acts{display:flex;flex-direction:column;min-width:0}
.row2{display:flex;gap:8px}.row2 .btn{flex:1}
.lab{margin:14px 0 8px;font-size:10.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#8d92ab}
.pf-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.pf{display:flex;flex-direction:column;align-items:center;gap:5px;padding:8px 2px 6px;border-radius:13px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);transition:.2s}
.pf:hover{background:rgba(255,255,255,.1);transform:translateY(-2px)}
.pi{width:34px;height:34px;border-radius:11px;display:grid;place-items:center;color:#fff;font-size:18px;box-shadow:inset 0 1px 0 rgba(255,255,255,.3),0 4px 10px rgba(0,0,0,.4)}
.pf b{font-size:10.5px;font-weight:600;color:#b4b9d0}
.link{margin-top:10px;align-self:flex-start;font-size:12px;font-weight:600;color:#b9a6ff}
.link:hover{text-decoration:underline}

.msgbox{display:flex;gap:13px;align-items:flex-start;margin-top:10px}
.msgbox .logo{background:linear-gradient(135deg,#f59e0b,#ef4444)}
.msgbox p{margin:0 0 4px;font-weight:650;font-size:14px}.msgbox small{color:#8d92ab;font-size:12px}

@media (max-width:560px){.done-grid{grid-template-columns:1fr}}
@media (max-width:420px){
  .times{gap:6px}.tin button{width:20px}.tin input{width:52px;font-size:13px}.len b{font-size:17px}
}
@media (max-width:520px){
  .view{padding:6px 14px 14px}
  .tin input{width:62px}.tin button{width:24px}
  .len b{font-size:20px}
  .ft{flex-wrap:wrap}.note{flex-basis:100%;order:-1}
  .btn{padding:9px 13px}
  .pf b{font-size:9.5px}
}
`;

  const HTML = `
<button class="fab" id="fab" title="Clip this video"><span id="fabI"></span>Clip</button>
<div class="dock" id="dock" data-mode="edit" hidden>
  <div class="hd" id="hd">
    <div class="logo" id="logoI"></div>
    <div class="ttl"><b>Clip editor</b><span id="vt"></span></div>
    <button class="x" id="close" title="Close (Esc)"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
  </div>

  <div class="view v-edit">
    <div class="stage" id="stage">
      <canvas id="pvC" title="Preview of your clip (click to play or pause)"></canvas>
      <button class="pvbig" id="pvBig" title="Preview this clip (Space)"></button>
      <div class="pvgap" id="pvGap" hidden><span id="pvGapT"></span><button class="btn" id="pvLoad" hidden>Load this part</button></div>
      <div class="pvctl">
        <button id="pvBtn" title="Play / pause (Space)"></button>
        <span class="pvt" id="pvTime">0:00.0 / 0:30.0</span>
        <div class="pvbar" id="pvBar"><i id="pvFill"></i></div>
        <span class="pvago" id="pvAgo"></span>
        <button id="pvLoop" title="Loop"><svg viewBox="0 0 24 24"><path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/></svg></button>
        <button id="pvMute" title="Sound on / off"></button>
      </div>
    </div>
    <div class="times">
      <div class="tbox"><label>Start</label><div class="tin"><button data-t="start" data-d="-0.1" title="-0.1s (Shift: -1s)">&minus;</button><input id="tStart" spellcheck="false"><button data-t="start" data-d="0.1" title="+0.1s (Shift: +1s)">+</button></div></div>
      <div class="len" id="lenBox"><b id="lenV">0:30</b><small>clip length</small></div>
      <div class="tbox r"><label>End</label><div class="tin"><button data-t="end" data-d="-0.1" title="-0.1s (Shift: -1s)">&minus;</button><input id="tEnd" spellcheck="false"><button data-t="end" data-d="0.1" title="+0.1s (Shift: +1s)">+</button></div></div>
    </div>

    <div class="track" id="track"><div class="inner" id="inner">
      <div class="ticks" id="ticks"></div>
      <div class="bar"></div>
      <div class="got" id="got" title="Cyan: already downloaded — cuts instantly"></div>
      <div class="sel" id="sel"><span class="h hs" id="hs"></span><span class="h he" id="he"></span></div>
      <div class="ph" id="ph"></div>
    </div></div>
    <div class="ov" id="ov"><div class="ovs" id="ovs"></div><div class="ovw" id="ovw"></div></div>

    <div class="tools">
      <button class="pill" id="bStart" title="Shortcut: I">Start here <kbd>I</kbd></button>
      <button class="pill" id="bEnd" title="Shortcut: O">End here <kbd>O</kbd></button>
      <button class="pill" id="bPrev"></button>
      <span class="sp"></span>
      <button class="pill sq" id="zOut" title="Zoom out">&minus;</button>
      <button class="pill sq" id="zIn" title="Zoom in (or scroll on the timeline)">+</button>
      <button class="pill" id="zSel" title="Zoom to selection">Zoom to clip</button>
      <button class="pill" id="zFit">Fit</button>
    </div>

    <div class="sizes liverow" id="liveRow" hidden><span class="lab2" id="lastLab">Last</span><div class="chips" id="lastChips"></div><span class="livebadge"><i></i>LIVE</span></div>
    <div class="sizes"><span class="lab2">File size</span><div class="chips" id="sizes"></div></div>
    <div class="plan" id="plan"></div>

    <div class="ft">
      <span class="tag" id="modeTag"></span>
      <span class="note" id="note"></span>
      <button class="btn" id="cancel">Cancel</button>
      <button class="btn pri" id="create">Create clip</button>
    </div>
  </div>

  <div class="view v-rec">
    <div class="rec-row"><div class="pulse" id="pulse"></div><div><b id="recTitle">Cutting your clip…</b><small id="recSub">No need to play the video</small></div><span id="recPct">0%</span></div>
    <div class="pbar"><i id="recFill"></i></div>
    <div class="ft"><span class="note" id="recTxt">0:00 / 0:30</span><button class="btn" id="recCancel">Cancel</button></div>
  </div>

  <div class="view v-done">
    <div class="done-grid">
      <div class="pv"><video id="outV" controls playsinline></video><div class="meta"><span id="mDur"></span><span id="mSize"></span><span id="mFmt"></span></div></div>
      <div class="acts">
        <div class="row2"><button class="btn pri" id="dl">Download</button><button class="btn" id="shareSys" hidden>Share…</button></div>
        <div class="lab">Upload to</div>
        <div class="pf-grid" id="pfGrid"></div>
        <button class="link" id="copyLink">Copy link to this moment</button>
      </div>
    </div>
    <div class="ft"><span class="note" id="doneNote">Pick a site — your clip is saved and its upload page opens.</span><button class="btn" id="again">Edit again</button><button class="btn" id="doneClose">Done</button></div>
  </div>

  <div class="view v-msg">
    <div class="msgbox"><div class="logo" id="msgI"></div><div><p id="msgTitle"></p><small id="msgText"></small></div></div>
    <div class="ft"><span class="note"></span><button class="btn" id="msgClose">Close</button><button class="btn" id="msgAlt" hidden></button><button class="btn pri" id="msgAct" hidden></button></div>
  </div>
</div>`;

  /* ------------------------------------------------------------- state */

  const S = {
    open: false, v: null, dur: 0, start: 0, end: 10, mode: 'edit', fmt: 'mp4', size: 'orig', fast: null, workP: 0, poll: 0,
    // timeline bounds: 0…duration for a video; oldest-clippable…newest moment for a live stream
    lo: 0, hi: 1, live: false, liveRec: false, pin: 0, dvr: null, wasLive: false, leftLive: false,
    previewing: false, wasPlaying: false, cancel: false, rec: null,
    // live preview player (ElevixCut.preview) and its settings
    pv: null, pvLoop: true, pvLoading: false, pvPoster: 0, pvKey: '', mutedByPv: false, mainMuted: false,
    blob: null, url: null, name: '', downloaded: false, drag: null, seekT: 0, seekQ: false
  };
  const view = { a: 0, b: 1 };
  let host = null, root = null;
  const el = {};

  function ensureHost() {
    if (host && host.isConnected) return;
    if (!host) {
      host = document.createElement('div');
      host.id = 'elevix-clip-host';
      host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
      root = host.attachShadow({ mode: 'open' });
      setHTML(root, `<style>${CSS}</style>${HTML}`);
      root.querySelectorAll('[id]').forEach((n) => { el[n.id] = n; });
      setHTML(el.fabI, I.cut);
      setHTML(el.logoI, I.cut);
      setHTML(el.msgI, I.cut);
      bind();
    }
    mount();
  }

  function mount() {
    if (!host) return;
    const fs = document.fullscreenElement;
    const parent = fs && fs.tagName !== 'VIDEO' ? fs : document.documentElement;
    if (host.parentNode !== parent) parent.appendChild(host);
  }
  document.addEventListener('fullscreenchange', () => { if (host) mount(); });

  function setMode(m) {
    S.mode = m;
    el.dock.dataset.mode = m;
  }

  /* ----------------------------------------------------- floating button */

  let hoverVideo = null, hideTimer = 0, lastMove = 0;

  function ytButtonPresent() { return isYT && !!document.getElementById('appearance-yt-clip'); }

  function placeFab(v) {
    const r = v.getBoundingClientRect();
    const x = clamp(r.right - 112, 8, innerWidth - 112);
    const y = clamp(r.top + 14, 8, innerHeight - 50);
    el.fab.style.left = x + 'px';
    el.fab.style.top = y + 'px';
  }

  function showFab(v) {
    ensureHost();
    hoverVideo = v;
    placeFab(v);
    el.fab.classList.add('show');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hideFab, 2400);
  }
  function hideFab() { if (el.fab) el.fab.classList.remove('show'); }

  document.addEventListener('mousemove', (e) => {
    if (isStudio || !prefs.enabled || S.open || ytButtonPresent()) return;
    const now = performance.now();
    if (now - lastMove < 90) return;
    lastMove = now;
    if (retireIfCutOff()) return;
    if (host && e.composedPath().includes(host)) { clearTimeout(hideTimer); return; }
    const v = videoAt(e.clientX, e.clientY);
    if (v) showFab(v);
  }, { passive: true, capture: true });

  addEventListener('scroll', () => { if (hoverVideo && el.fab && el.fab.classList.contains('show')) placeFab(hoverVideo); }, { passive: true, capture: true });
  addEventListener('resize', () => { if (hoverVideo && el.fab && el.fab.classList.contains('show')) placeFab(hoverVideo); });

  /* --------------------------------------------------- YouTube player button */

  function injectYTStyle() {
    if (document.getElementById('appearance-yt-style')) return;
    const s = document.createElement('style');
    s.id = 'appearance-yt-style';
    s.textContent = `
.appearance-yt-clip{display:inline-flex!important;align-items:center;justify-content:center;gap:7px;width:auto!important;padding:0 12px!important;position:relative;cursor:pointer;color:#fff;opacity:.95}
.appearance-yt-clip:hover{opacity:1}
.appearance-yt-clip svg{width:22px;height:22px;fill:none;stroke:#fff;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.appearance-yt-clip .lc-l{font:600 13px/1 Roboto,Arial,sans-serif;letter-spacing:.2px;color:#fff}
.appearance-yt-clip::after{content:"";position:absolute;left:12px;right:12px;bottom:6px;height:2px;border-radius:2px;background:linear-gradient(90deg,#22d3ee,#8b5cf6,#ec4899);opacity:.9}
.ytp-small-mode .appearance-yt-clip .lc-l{display:none}
.ytp-small-mode .appearance-yt-clip{padding:0 8px!important}`;
    (document.head || document.documentElement).appendChild(s);
  }

  // After Elevix is updated or reloaded, the copy that was running in an already-open page keeps running,
  // cut off from the extension. A freshly injected copy takes the YouTube button over (its click ran the old
  // code before), and a cut-off copy takes its own button and Clip box away as soon as it isn't in use.
  let myYTBtn = null, retired = false;
  const ctxOk = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; } };
  const hadCtx = ctxOk();
  function retireIfCutOff() {
    if (retired || !hadCtx || S.open || ctxOk()) return retired;
    retired = true;
    if (myYTBtn) myYTBtn.remove();
    if (host) host.remove();
    return true;
  }

  function ensureYTButton() {
    if (!isYT || retireIfCutOff()) return;
    const existing = document.getElementById('appearance-yt-clip');
    if (!prefs.enabled) { if (existing) existing.remove(); return; }
    const bar = document.querySelector('.ytp-right-controls-left') || document.querySelector('.ytp-right-controls');
    if (!bar) return;
    if (existing && existing === myYTBtn && existing.parentElement === bar) return;
    if (existing) existing.remove();
    injectYTStyle();
    const b = document.createElement('button');
    b.id = 'appearance-yt-clip';
    b.className = 'ytp-button appearance-yt-clip';
    b.title = 'Clip this video (Elevix)';
    b.setAttribute('aria-label', 'Clip this video');
    setHTML(b, I.cut + '<span class="lc-l">Clip</span>');
    b.addEventListener('click', (e) => {
      e.stopPropagation(); e.preventDefault();
      openEditor(document.querySelector('video.html5-main-video') || mainVideo());
    });
    ['mousedown', 'dblclick', 'pointerdown'].forEach((t) => b.addEventListener(t, (e) => e.stopPropagation()));
    const anchor = bar.querySelector('.ytp-subtitles-button, .ytp-settings-button');
    if (anchor && anchor.parentElement === bar) bar.insertBefore(b, anchor);
    else bar.prepend(b);
    myYTBtn = b;
  }

  if (isYT) {
    setInterval(ensureYTButton, 1500);
    document.addEventListener('yt-navigate-finish', () => setTimeout(ensureYTButton, 300));
  }

  /* ------------------------------------------------------------- editor */

  function openEditor(v) {
    if (!v) return;
    // a download is walking the player through the video right now: show that instead of fighting over it
    const cut = window.ElevixCut;
    if (cut && cut.dl && cut.dl.busy) { if (window.__elevixDL) window.__elevixDL.show(); return; }
    ensureHost();
    hideFab();
    revoke();
    pvClose();
    watchMain(S.v, false);
    S.v = v; S.open = true; S.cancel = false; S.previewing = false;
    S.seekT = NaN;
    watchMain(v, true);
    S.wasPlaying = !v.paused;
    el.dock.hidden = false;
    el.dock.style.setProperty('--dx', '0px');
    el.dock.style.setProperty('--dy', '0px');
    el.vt.textContent = pageTitle();
    el.msgAct.hidden = el.msgAlt.hidden = true;
    S.fmt = pickFormat('mp4'); // only used by the real-time fallback
    S.size = SIZE_OPTS.some((o) => o.id === prefs.size) ? prefs.size : 'orig';
    S.pin = 0; S.leftLive = false;
    clearInterval(S.poll);
    const lc = LC();
    S.live = lc && lc.isLive ? lc.isLive(v) : v.duration === Infinity;
    el.liveRow.hidden = !S.live;
    el.dock.dataset.live = '';
    if (S.live) { openLive(v); return; }

    const dur = v.duration;
    if (!isFinite(dur) || dur <= 0) {
      el.msgTitle.textContent = 'This video isn’t ready yet';
      el.msgText.textContent = 'Press play, let it load for a second, then try again.';
      setMode('msg');
      return;
    }
    S.dur = dur; S.lo = 0; S.hi = dur;
    const t = clamp(v.currentTime, 0, dur);
    S.start = dur - t < 2 ? Math.max(0, dur - 30) : t;
    S.end = Math.min(dur, S.start + 30);
    view.a = 0; view.b = dur;
    v.pause();
    setMode('edit');
    refreshFast();
    if (canPreview(v)) pvOpen(v);
    renderAll();
    loop();
    S.poll = setInterval(() => {
      if (!S.open || S.mode !== 'edit') return;
      const changed = refreshFast();
      if (!S.pv && changed && canPreview(v)) { pvOpen(v); renderAll(); return; } // the player check finished late
      if (!changed) return;
      renderGot(); renderTimes();
      // the frame it couldn't show has just been loaded (the video was moved there): show it now
      if (S.pv && S.pv.gap && !S.pv.playing && !S.drag && !S.pvLoading) S.pv.show(isFinite(S.pv.time) ? S.pv.time : S.start);
      if (S.pv && !S.pv.playing) renderPv();
    }, 600);
  }

  // Videos: the page's player stays usable while the editor is open. Moving it by hand moves the
  // preview's picture there too, and playing it stops the preview (one sound at a time).
  function onMainSeeked() {
    const v = S.v;
    if (!S.open || S.live || S.mode !== 'edit' || !S.pv || S.pv.playing || S.pvLoading || S.drag) return;
    if (!(Math.abs(v.currentTime - S.seekT) <= 0.05)) { S.seekT = v.currentTime; S.pv.show(v.currentTime); } // not one of ours
  }
  function onMainPlay() {
    if (!S.open || S.live || S.mode !== 'edit' || !S.pv || S.pvLoading) return;
    if (S.pv.playing) pvStop();
  }
  function watchMain(v, on) {
    if (!v) return;
    const f = on ? 'addEventListener' : 'removeEventListener';
    v[f]('seeked', onMainSeeked);
    v[f]('play', onMainPlay);
  }

  /* ------- live streams */

  const LAST = [10, 30, 60, 120, 300];

  // Live editor: the timeline runs from the oldest moment that can be clipped to "now" and keeps growing.
  // The stream keeps playing (pausing a live player would stop it downloading).
  function openLive(v) {
    const lc = LC();
    refreshFast();
    const st = S.fast;
    S.liveRec = !(lc && lc.supported && fastPath(st));
    el.dock.dataset.live = S.liveRec ? 'rec' : 'cut';
    S.wasLive = true;
    if (S.liveRec) {
      // Only real-time recording is possible here: the editor just picks how long to record from now.
      S.lo = 0; S.hi = 300; S.dur = 300; S.dvr = null;
    } else {
      const li = lc.liveInfo(v);
      S.wasLive = li.atEdge;
      S.hi = li.edge; S.lo = Math.min(li.lo, S.hi - 5); S.dvr = li.dvr; S.dur = S.hi - S.lo;
    }
    setPin(30);
    view.b = S.hi; view.a = Math.max(S.lo, S.hi - 150);
    setMode('edit');
    if (S.liveRec) pvClose(); else { pvOpen(v); S.pvPoster = Date.now(); }
    renderAll();
    loop();
    const poll = S.poll = setInterval(() => {
      if (!S.open || S.mode !== 'edit' || S.poll !== poll) return;
      const changed = refreshFast();
      if (!S.liveRec) return updateLive();
      if (!changed) return;
      // The player check finished after the editor opened (blob check, first data from a worker).
      if (lc && lc.supported && fastPath(S.fast)) { clearInterval(poll); openLive(v); }
      else renderTimes();
    }, 600);
  }

  // "Last N seconds": the selection stays glued to the live edge until a handle is moved.
  function setPin(n) {
    S.pin = n;
    S.end = S.hi;
    S.start = Math.max(S.lo, S.hi - n);
  }

  function updateLive() {
    const lc = LC();
    if (!S.live || S.liveRec || !lc) return;
    const li = lc.liveInfo(S.v);
    if (!li.live) return;
    const oldHi = S.hi, oldLo = S.lo;
    S.hi = Math.max(S.hi, li.edge);
    S.lo = Math.min(li.lo, S.hi - 5);
    S.dvr = li.dvr; S.dur = S.hi - S.lo;
    if (S.pin) setPin(S.pin);
    else {
      const len = S.end - S.start;
      if (S.start < S.lo) { S.start = S.lo; S.end = Math.min(S.hi, S.lo + len); } // oldest part was dropped
    }
    const d = S.hi - oldHi, sp = span();
    if (view.b >= oldHi - 0.5) { // following live: grow while it all fits (up to 2.5 min), then scroll
      const fit = view.a <= oldLo + 0.5 && S.hi - S.lo <= 150;
      view.b = S.hi; view.a = fit ? S.lo : S.hi - sp;
    }
    view.a = Math.max(S.lo, view.a); view.b = Math.min(S.hi, Math.max(view.b, view.a + Math.min(2, S.dur)));
    if (d > 0 || S.pin) { renderView(); renderSel(); renderTimes(); renderLast(); }
    else { renderGot(); renderTimes(); }
    // a "last N" selection slides with the stream: refresh the preview's still frame now and then
    if (S.pv && S.pin && !S.pv.playing && !S.drag && !S.pvLoading && Date.now() - S.pvPoster > 2500) { S.pvPoster = Date.now(); S.pv.show(S.start); }
    if (S.pv && !S.pv.playing) renderPv();
  }

  // Can the player itself jump to this part (YouTube's rewind window)? Otherwise it is never seeked.
  const canSeek = (t) => !S.live || (!S.liveRec && !!S.dvr && t >= S.dvr[0] && t <= S.dvr[1]);

  function renderLast() {
    if (!el.lastChips.children.length) {
      setHTML(el.lastChips, LAST.map((n) => `<button class="chip" data-n="${n}">${n < 60 ? n + ' s' : n / 60 + ' min'}</button>`).join(''));
    }
    el.lastLab.textContent = S.liveRec ? 'Record' : 'Last';
    el.lastChips.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', +c.dataset.n === S.pin));
  }

  // Wall-clock time of a moment in the stream (live clips are named after when they happened).
  function clockAt(t) {
    const d = new Date(Date.now() - Math.max(0, S.hi - t) * 1000);
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, '0')).join('.');
  }

  // Times as shown: position in the video, or "how long ago" in a live stream.
  function showT(t, ms = true) {
    if (!S.live) return fmt(t, ms);
    const ago = S.hi - t;
    return ago < 0.05 ? 'LIVE' : '-' + fmt(ago, ms);
  }
  function readT(str) {
    if (!S.live) return parseT(str);
    if (/^\s*(live|now)\s*$/i.test(str)) return S.hi;
    const x = parseT(String(str).replace(/^\s*[-−]/, ''));
    return Number.isNaN(x) ? NaN : S.hi - x;
  }

  function closeEditor() {
    if (!S.open) return;
    S.cancel = true;
    pvClose();
    watchMain(S.v, false);
    S.previewing = false;
    clearInterval(S.poll);
    cancelAnimationFrame(raf);
    el.dock.hidden = true;
    S.open = false;
    revoke();
    if (S.v && S.live && S.leftLive && S.wasLive && S.mode !== 'rec') { // previewed an older part: back to live
      const lc = LC();
      try { if (lc) lc.goLive(S.v); } catch (e) { /* ignore */ }
      S.v.play().catch(() => {});
      return;
    }
    if (S.v && S.wasPlaying && S.v.paused && S.mode !== 'rec') S.v.play().catch(() => {});
  }

  function revoke() {
    if (S.url) URL.revokeObjectURL(S.url);
    S.url = null; S.blob = null; S.downloaded = false;
    if (el.outV) { el.outV.removeAttribute('src'); el.outV.load(); }
  }

  /* ------- timeline maths */

  const span = () => view.b - view.a;
  const pct = (t) => ((t - view.a) / span()) * 100;
  function tAt(clientX) {
    const r = el.inner.getBoundingClientRect();
    return view.a + clamp((clientX - r.left) / r.width, 0, 1) * span();
  }

  const total = () => S.hi - S.lo;
  function setView(a, b) {
    const minSpan = Math.min(total(), 2);
    let sp = clamp(b - a, minSpan, total());
    a = clamp(a, S.lo, S.hi - sp);
    view.a = a; view.b = a + sp;
    renderView(); renderSel();
  }
  function zoomAt(factor, t) {
    const sp = span(), ns = clamp(sp * factor, Math.min(total(), 2), total());
    const a = t - (t - view.a) * (ns / sp);
    setView(a, a + ns);
  }

  function niceStep(sp) {
    const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
    return steps.find((s) => sp / s <= 8) || 7200;
  }

  function renderView() {
    // ticks
    const st = niceStep(span());
    let html = '';
    if (S.live) { // count back from "now"
      for (let ago = Math.ceil((S.hi - view.b) / st) * st; S.hi - ago >= view.a - 1e-6; ago += st) {
        const p = pct(S.hi - ago);
        if (p < 2 || p > 99.5) { if (ago === 0 && p <= 100.5) html += '<span class="tick now" style="left:97%">LIVE</span>'; continue; }
        html += `<span class="tick" style="left:${p}%">-${fmt(ago, false)}</span>`;
      }
    } else {
      for (let t = Math.ceil(view.a / st) * st; t <= view.b + 1e-6; t += st) {
        const p = pct(t);
        if (p < 2 || p > 98) continue;
        html += `<span class="tick" style="left:${p}%">${fmt(t, false)}</span>`;
      }
    }
    setHTML(el.ticks, html);
    // overview
    const zoomed = span() < total() - 0.01;
    el.ov.classList.toggle('show', zoomed);
    el.ovw.style.left = ((view.a - S.lo) / total()) * 100 + '%';
    el.ovw.style.width = (span() / total()) * 100 + '%';
    renderGot();
  }

  /* ------- fast-cut readiness */

  const LC = () => window.ElevixCut;
  const fastPath = (st) => !!st && (st.ok || st.reason === 'empty' || st.reason === 'file');

  // Re-reads what the player has downloaded; true when something changed.
  function refreshFast() {
    const lc = LC();
    const st = lc && lc.supported && S.v ? lc.status(S.v) : { ok: false, reason: 'unsupported' };
    const changed = st !== S.fast;
    S.fast = st;
    return changed;
  }

  function missingSec() {
    const lc = LC(), st = S.fast;
    if (!lc || !st || !st.ok) return st && st.reason === 'file' ? 0 : S.end - S.start;
    return lc.missing(S.v, S.start, S.end).reduce((a, [x, y]) => a + y - x, 0);
  }

  function renderGot() {
    if (!el.got) return;
    const st = S.fast;
    if (!st || !st.ok) { setHTML(el.got, ''); return; }
    let h = '';
    for (const [a, b] of st.ranges) {
      if (b <= view.a || a >= view.b) continue;
      const l = Math.max(0, pct(a)), r = Math.min(100, pct(b));
      h += `<i style="left:${l}%;width:${Math.max(0.4, r - l)}%"></i>`;
    }
    setHTML(el.got, h);
  }

  function renderSel() {
    const ps = pct(S.start), pe = pct(S.end);
    const l = clamp(ps, 0, 100), r = clamp(pe, 0, 100);
    el.sel.style.left = l + '%';
    el.sel.style.width = Math.max(0, r - l) + '%';
    el.sel.style.display = pe < 0 || ps > 100 ? 'none' : '';
    el.hs.style.display = ps < -0.1 ? 'none' : '';
    el.he.style.display = pe > 100.1 ? 'none' : '';
    el.ovs.style.left = ((S.start - S.lo) / total()) * 100 + '%';
    el.ovs.style.width = ((S.end - S.start) / total()) * 100 + '%';
  }

  function renderTimes() {
    if (root.activeElement !== el.tStart) el.tStart.value = showT(S.start);
    if (root.activeElement !== el.tEnd) el.tEnd.value = showT(S.end);
    const len = S.end - S.start;
    el.lenV.textContent = fmt(len);
    const bad = len > MAX_CLIP;
    el.lenBox.classList.toggle('bad', bad);
    el.create.disabled = bad || len < MIN_CLIP;
    const fast = fastPath(S.fast);
    setHTML(el.modeTag, fast
      ? '<svg viewBox="0 0 24 24"><path d="M13 2 4 14h7l-1 8 9-12h-7z" style="fill:currentColor;stroke:none"/></svg>Fast cut'
      : '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="6" style="fill:currentColor;stroke:none"/></svg>Real-time');
    el.modeTag.classList.toggle('slow', !fast);
    if (!S.noteLock) {
      el.note.classList.toggle('err', bad);
      el.note.classList.remove('warn');
      if (bad) el.note.textContent = `Max ${fmt(MAX_CLIP, false)} per clip — shorten the selection.`;
      else if (S.live && S.liveRec) {
        el.note.textContent = S.fast && S.fast.reason === 'reload'
          ? 'Refresh this page once and you can clip anything you’ve watched, instantly. For now: records from now.'
          : `This player only allows recording — records the next ${fmt(len, false)} of the stream.`;
        el.note.classList.add('warn');
      } else if (S.live && fast) {
        const miss = missingSec(), secs = cutSeconds(len, currentPlan(), miss);
        const inDvr = !!S.dvr && S.start >= S.dvr[0] - 1;
        if (miss > 0.3 && !inDvr) {
          el.note.textContent = 'Part of this wasn’t kept (only the cyan part is). Elevix keeps the stream since you opened it.';
          el.note.classList.add('warn');
        } else if (miss > 0.3) el.note.textContent = `Rewinds the stream to load ${miss < 1 ? 'a second' : fmt(miss, false)}, then cuts — about ${secs} s.`;
        else el.note.textContent = S.pin ? `Cuts the last ${fmt(len, false)} up to the moment you click — about ${secs} s.` : `Ready — about ${secs} s.`;
      } else if (fast) {
        const miss = missingSec(), secs = cutSeconds(len, currentPlan(), miss);
        el.note.textContent = miss > 0.3
          ? `Loads ${miss < 1 ? 'a second' : fmt(miss, false)} of video first, then cuts — about ${secs} s.`
          : `Ready — about ${secs} s.`;
      } else if (S.fast && S.fast.reason === 'probing') {
        el.note.textContent = 'Checking this video…';
      } else if (S.fast && S.fast.reason === 'reload') {
        el.note.textContent = 'Refresh this page once to turn on fast cutting.';
        el.note.classList.add('warn');
      } else {
        el.note.textContent = `This player only allows real-time recording — about ${fmt(len, false)}.`;
        el.note.classList.add('warn');
      }
    }
    renderPlan();
    if (S.live) updatePrevBtn();
    el.create.textContent = S.live && S.liveRec ? 'Record from now' : 'Create clip';
  }

  function updatePrevBtn() {
    // A live stream is previewed in the editor's own player (none in record-from-now mode).
    el.bPrev.hidden = S.live && !S.pv;
    setHTML(el.bPrev, S.previewing
      ? '<svg viewBox="0 0 24 24"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>Stop'
      : '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z" style="fill:currentColor"/></svg>Preview');
  }

  // Size of the source pictures that will be used (what the player downloaded, else what it shows).
  function sourceDims() {
    const lc = LC(), v = S.v;
    const info = lc && S.fast && S.fast.ok ? lc.sourceInfo(v, S.start, S.end) || S.fast : null;
    if (info && info.w) return info;
    return { w: v && v.videoWidth, h: v && v.videoHeight, fps: 30 };
  }

  function currentPlan() {
    const d = sourceDims();
    return planFor(S.end - S.start, d.w, d.h, S.size, d.fps);
  }

  function renderSizes() {
    if (!el.sizes.children.length) {
      setHTML(el.sizes, SIZE_OPTS.map((o) => `<button class="chip" data-s="${o.id}">${o.label}</button>`).join(''));
    }
    el.sizes.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c.dataset.s === S.size));
  }

  function renderPlan() {
    if (!S.v || total() <= 0) return;
    const p = currentPlan();
    let h = `<b>Up to ${fmtMB(p.bytes)}</b>`;
    if (p.mode === 'native') {
      h += p.underTarget
        ? `<span>already under ${p.label} · ${p.outH}p</span><span class="q g">Original quality</span>`
        : `<span>${p.outH}p · ${Math.round(p.fps)} fps</span><span class="q g">Original quality</span>`;
    } else {
      h += `<span>${p.srcH}p → ${p.outH}p${p.fps < p.srcFps - 1 ? ` · ${Math.round(p.fps)} fps` : ''}</span><span class="q ${p.qc}">${p.quality}</span>`;
    }
    if (isYT && fastPath(S.fast) && p.srcH && p.srcH < 720) h += '<span class="tip">Tip: pick a higher quality in YouTube’s ⚙ menu for a sharper clip</span>';
    setHTML(el.plan, h);
  }

  function renderAll() {
    renderView(); renderSel(); renderTimes(); renderSizes(); renderPlan(); updatePrevBtn();
    if (S.live) renderLast();
  }

  /* ------- setters */

  function setStart(t, smart) {
    S.pin = 0;
    t = clamp(t, S.lo, S.hi - MIN_CLIP);
    if (smart && t >= S.end - MIN_CLIP) S.end = Math.min(S.hi, t + 10);
    S.start = Math.min(t, S.end - MIN_CLIP);
    renderSel(); renderTimes(); if (S.live) renderLast();
  }
  function setEnd(t, smart) {
    S.pin = 0;
    t = clamp(t, S.lo + MIN_CLIP, S.hi);
    if (smart && t <= S.start + MIN_CLIP) S.start = Math.max(S.lo, t - 10);
    S.end = Math.max(t, S.start + MIN_CLIP);
    renderSel(); renderTimes(); if (S.live) renderLast();
  }

  function queueSeek(t) {
    if (S.live) { pvSeek(t); return; } // the live stream's player is never moved: the preview shows it
    if (S.pv) {
      pvSeek(t);
      if (fileMode()) return; // the preview has its own copy of the file
    }
    // (with the preview open, moving the paused video still loads that part, so the preview can show it)
    S.seekT = t;
    if (S.seekQ) return;
    S.seekQ = true;
    requestAnimationFrame(() => { S.seekQ = false; if (S.v) S.v.currentTime = S.seekT; });
  }

  let raf = 0;
  function loop() {
    cancelAnimationFrame(raf);
    const step = () => {
      if (!S.open || S.mode !== 'edit') return;
      const v = S.v;
      // the playhead follows the preview (a live stream's player is never moved), unless the video itself plays
      const pvT = S.pv && isFinite(S.pv.time) ? S.pv.time : NaN;
      const now = S.live ? pvT : S.pv && v.paused && isFinite(pvT) ? pvT : v.currentTime;
      const p = pct(now);
      el.ph.style.display = !(p >= 0 && p <= 100) ? 'none' : '';
      el.ph.style.left = p + '%';
      if (S.pv) { if (S.pv.playing) renderPv(); }
      else if (S.previewing) {
        if (v.currentTime >= S.end - 0.02 || v.ended) { v.pause(); S.previewing = false; updatePrevBtn(); }
        else if (v.paused && !v.seeking) { S.previewing = false; updatePrevBtn(); }
      }
      raf = requestAnimationFrame(step);
    };
    step();
  }

  function togglePreview() {
    if (S.pv) {
      if (S.pv.playing) pvStop();
      else if (S.pvLoading) return;
      // a video's part the page hasn't loaded yet is fetched first (at download speed), then played
      else if (!S.live && !fileMode() && missingSec() > 0.3) pvLoad(true);
      else pvPlay();
      return;
    }
    if (S.live) return;
    const v = S.v;
    if (S.previewing) { v.pause(); S.previewing = false; }
    else { v.currentTime = S.start; v.play().catch(() => {}); S.previewing = true; }
    updatePrevBtn();
  }

  /* ------- preview: the editor's own player, for live streams (whose player is never paused or moved)
     and videos alike: it shows exactly the clip, picture on the canvas, while the page's player stays put */

  const I_PLAY = '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z" style="fill:currentColor"/></svg>';
  const I_PAUSE = '<svg viewBox="0 0 24 24"><rect x="6" y="5" width="4" height="14" rx="1" style="fill:currentColor"/><rect x="14" y="5" width="4" height="14" rx="1" style="fill:currentColor"/></svg>';
  const I_SOUND = '<svg viewBox="0 0 24 24"><path d="M4 9h4l5-4v14l-5-4H4z" style="fill:currentColor"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/></svg>';
  const I_MUTED = '<svg viewBox="0 0 24 24"><path d="M4 9h4l5-4v14l-5-4H4z" style="fill:currentColor"/><path d="M17 9l5 6M22 9l-5 6"/></svg>';
  // "Start here" / "End here" use what you're looking at: the preview, unless the video itself is playing
  const curT = () => (S.pv && isFinite(S.pv.time) && (S.live || S.v.paused) ? S.pv.time : S.v.currentTime);

  // A plain video file (no MSE): a second, hidden <video> of the same file, drawn onto the preview canvas.
  // Same controls as ElevixCut.preview: show(t) one frame, play(s, e) the part once.
  function filePreview(src, canvas) {
    const g = canvas.getContext('2d', { alpha: false });
    const fv = document.createElement('video');
    fv.preload = 'auto'; fv.playsInline = true; fv.src = src;
    let raf = 0, end = 0, muted = false, want = NaN;
    const P = { time: NaN, playing: false, gap: false, onend: null, onchange: null };
    const changed = () => { try { if (P.onchange) P.onchange(P); } catch (e) { /* ignore */ } };
    const draw = () => {
      const W = canvas.width, H = canvas.height, fw = fv.videoWidth, fh = fv.videoHeight;
      if (!fw || !fh) return false;
      const k = Math.min(W / fw, H / fh), dw = Math.round(fw * k), dh = Math.round(fh * k);
      g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
      try { g.drawImage(fv, (W - dw) >> 1, (H - dh) >> 1, dw, dh); } catch (e) { return false; }
      return true;
    };
    const seekTo = (t) => { if (fv.readyState >= 1) fv.currentTime = t; else want = t; };
    const halt = () => { cancelAnimationFrame(raf); if (!fv.paused) fv.pause(); };
    fv.addEventListener('loadedmetadata', () => { if (isFinite(want)) { fv.currentTime = want; want = NaN; } });
    fv.addEventListener('seeked', () => { if (!P.playing) { P.gap = !draw(); changed(); } });
    fv.addEventListener('error', () => { halt(); P.playing = false; P.gap = true; changed(); });
    function tick() {
      if (!P.playing) return;
      if (!fv.seeking) {
        draw();
        P.time = Math.min(fv.currentTime, end);
        if (fv.currentTime >= end - 0.02 || fv.ended) {
          halt(); P.playing = false; P.time = end;
          if (P.onend) P.onend(P); else changed();
          return;
        }
      }
      raf = requestAnimationFrame(tick);
    }
    return Object.assign(P, {
      show(t) { const was = P.playing; halt(); P.playing = false; P.time = t; seekTo(t); if (was) changed(); },
      play(s, e) {
        halt(); end = e; P.time = s; P.playing = true; P.gap = false;
        fv.muted = muted; seekTo(s);
        fv.play().then(() => { if (P.playing) { cancelAnimationFrame(raf); raf = requestAnimationFrame(tick); } })
          .catch(() => { P.playing = false; changed(); });
        changed();
      },
      stop() { halt(); P.playing = false; changed(); },
      get muted() { return muted; },
      set muted(x) { muted = !!x; fv.muted = muted; },
      destroy() { halt(); fv.removeAttribute('src'); fv.load(); }
    });
  }
  // A video gets the preview where its frames can be read: MSE players (what Elevix keeps) or a plain file.
  function canPreview(v) {
    const lc = LC(), st = S.fast;
    if (!lc || !lc.supported || !lc.preview || !fastPath(st)) return false;
    return st.reason !== 'file' || /^(https?|blob):/i.test(v.currentSrc || v.src || '');
  }
  const fileMode = () => !!S.fast && S.fast.reason === 'file';

  function pvOpen(v) {
    const lc = LC();
    if (S.pv || !lc || !lc.preview) return;
    el.dock.dataset.pv = '1';
    sizeStage();
    S.pv = !S.live && fileMode() ? filePreview(v.currentSrc || v.src, el.pvC) : lc.preview(v, el.pvC);
    S.pv.onchange = () => renderPv();
    S.pv.onend = () => {
      if (S.pvLoop && S.open && S.mode === 'edit') pvPlay(); // loops the clip, like Twitch's editor
      else pvStop();
    };
    S.pvKey = '';
    S.pv.show(S.start);
    renderPv();
  }
  function pvClose() {
    if (el.dock) el.dock.dataset.pv = '';
    if (!S.pv) return;
    S.pv.destroy();
    S.pv = null;
    S.previewing = false;
    pvMain(false);
  }
  function sizeStage() {
    const r = el.pvC.getBoundingClientRect(), d = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round((r.width || 480) * d), h = Math.round((r.height || 270) * d);
    if (el.pvC.width !== w || el.pvC.height !== h) { el.pvC.width = w; el.pvC.height = h; return true; }
    return false;
  }
  // While the preview plays with sound, the stream itself goes quiet (it keeps playing and downloading).
  function pvMain(quiet) {
    const v = S.v;
    if (!v) return;
    if (quiet && !S.mutedByPv) { S.mutedByPv = true; S.mainMuted = v.muted; v.muted = true; }
    else if (!quiet && S.mutedByPv) { S.mutedByPv = false; v.muted = S.mainMuted; }
  }
  function pvPlay(from) {
    if (!S.pv || S.pvLoading) return;
    // Previewing a "last N" selection freezes it: the clip you watch is the clip you get.
    if (S.pin) { S.pin = 0; renderLast(); renderTimes(); }
    const s = clamp(from == null ? S.start : from, S.start, Math.max(S.start, S.end - 0.05));
    if (!S.pv.muted) pvMain(true);
    S.previewing = true;
    S.pv.play(s, S.end);
    updatePrevBtn(); renderPv();
  }
  function pvStop() {
    if (!S.pv) return;
    if (S.pv.playing) S.pv.stop();
    S.previewing = false;
    pvMain(false);
    updatePrevBtn(); renderPv();
  }
  function pvSeek(t) { // a frame for a handle being dragged or a time typed in
    if (!S.pv) return;
    if (S.pv.playing) { S.previewing = false; pvMain(false); updatePrevBtn(); }
    S.pv.show(t);
  }

  // Parts that weren't kept can't be shown. A video's can be loaded by its player (paused, at download
  // speed); a live stream's only from its rewind (YouTube). play: start the preview once it's loaded.
  async function pvLoad(play) {
    const lc = LC();
    if (!lc || S.pvLoading || !S.pv) return;
    S.pvLoading = true;
    let ok = false;
    const what = S.live ? 'Loading this part from the stream…' : 'Loading this part of the video…';
    el.pvGapT.textContent = what;
    el.pvLoad.hidden = true;
    renderPv();
    try {
      await lc.prepare(S.v, S.start, S.end, { cancelled: () => !S.open || S.mode !== 'edit', onProgress: (p) => { el.pvGapT.textContent = `${what} ${Math.round(p * 100)}%`; } });
      ok = true;
    } catch (e) {
      if (!(e && e.cancel)) note(e && e.message ? e.message : 'Couldn’t load that part.', true);
    } finally {
      S.pvLoading = false;
      if (lc.release) lc.release();
      if (S.v) S.seekT = S.v.currentTime; // where loading left the video: not a move of yours
      refreshFast(); renderGot(); renderTimes();
      if (S.pv && S.open && S.mode === 'edit') { if (ok && play) pvPlay(); else S.pv.show(S.start); }
      renderPv();
    }
  }

  function renderPv() {
    const P = S.pv;
    if (!P) return;
    const playing = P.playing;
    if (!playing && S.previewing) { S.previewing = false; pvMain(false); updatePrevBtn(); } // stopped by a scrub
    const key = `${playing}|${P.muted}|${S.pvLoop}`;
    if (key !== S.pvKey) {
      S.pvKey = key;
      setHTML(el.pvBtn, playing ? I_PAUSE : I_PLAY);
      setHTML(el.pvBig, I_PLAY);
      setHTML(el.pvMute, P.muted ? I_MUTED : I_SOUND);
      el.pvLoop.classList.toggle('on', S.pvLoop);
      el.pvLoop.classList.toggle('off', !S.pvLoop);
      el.stage.classList.toggle('playing', playing);
    }
    const len = Math.max(0.01, S.end - S.start), t = isFinite(P.time) ? P.time : S.start;
    const pos = clamp(t - S.start, 0, len);
    el.pvTime.textContent = `${fmt(pos)} / ${fmt(len)}`;
    el.pvFill.style.width = (pos / len) * 100 + '%';
    el.pvAgo.textContent = showT(t);
    const gap = !!P.gap || S.pvLoading;
    el.pvBig.hidden = playing || gap;
    el.pvGap.hidden = !gap;
    if (gap && !S.pvLoading) {
      const lc = LC(), miss = lc && S.fast && S.fast.ok ? lc.missing(S.v, S.start, S.end) : [];
      if (!S.live) { // a video: its player can fetch any part of it
        el.pvGapT.textContent = fileMode() ? 'This video can’t be shown here — the clip is still cut as usual.' : 'This part isn’t loaded yet.';
        el.pvLoad.hidden = fileMode();
      } else {
        const canLoad = !!S.dvr && miss.length > 0 && miss.every(([a, b]) => a >= S.dvr[0] - 1 && b <= S.dvr[1] + 1);
        el.pvGapT.textContent = canLoad
          ? 'This part isn’t loaded yet — it comes from the stream’s rewind.'
          : 'This moment wasn’t kept — Elevix has the stream since you opened this page.';
        el.pvLoad.hidden = !canLoad;
      }
    }
  }

  /* ------- event wiring */

  function bind() {
    el.close.onclick = el.cancel.onclick = el.doneClose.onclick = el.msgClose.onclick = closeEditor;
    el.fab.onclick = () => openEditor(hoverVideo);

    // dragging the dock
    let drag = null;
    el.hd.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const cs = el.dock.style;
      drag = { x: e.clientX, y: e.clientY, dx: parseFloat(cs.getPropertyValue('--dx')) || 0, dy: parseFloat(cs.getPropertyValue('--dy')) || 0 };
      el.hd.setPointerCapture(e.pointerId);
    });
    el.hd.addEventListener('pointermove', (e) => {
      if (!drag) return;
      el.dock.style.setProperty('--dx', drag.dx + e.clientX - drag.x + 'px');
      el.dock.style.setProperty('--dy', drag.dy + e.clientY - drag.y + 'px');
    });
    el.hd.addEventListener('pointerup', () => { drag = null; });

    // timeline interactions
    el.inner.addEventListener('pointerdown', (e) => {
      if (S.mode !== 'edit') return;
      const t = tAt(e.clientX);
      if (!S.live) { S.v.pause(); S.previewing = false; updatePrevBtn(); } // a live stream keeps playing (and downloading)
      if (e.target === el.hs) S.drag = { k: 'start' };
      else if (e.target === el.he) S.drag = { k: 'end' };
      else if (e.target === el.sel) S.drag = { k: 'move', off: t - S.start, len: S.end - S.start };
      else { S.drag = { k: 'scrub' }; queueSeek(t); }
      if (S.drag.k !== 'scrub' && S.pin) { S.pin = 0; renderLast(); }
      el.inner.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    el.inner.addEventListener('pointermove', (e) => {
      const d = S.drag;
      if (!d) return;
      const t = tAt(e.clientX);
      if (d.k === 'start') { S.start = clamp(t, S.lo, S.end - MIN_CLIP); queueSeek(S.start); }
      else if (d.k === 'end') { S.end = clamp(t, S.start + MIN_CLIP, S.hi); queueSeek(Math.max(S.start, S.end - 0.05)); }
      else if (d.k === 'move') { const s = clamp(t - d.off, S.lo, S.hi - d.len); S.start = s; S.end = s + d.len; queueSeek(S.start); }
      else queueSeek(t);
      renderSel(); renderTimes();
    });
    const endDrag = () => { S.drag = null; };
    el.inner.addEventListener('pointerup', endDrag);
    el.inner.addEventListener('pointercancel', endDrag);
    el.inner.addEventListener('wheel', (e) => {
      e.preventDefault();
      zoomAt(e.deltaY > 0 ? 1.3 : 1 / 1.3, tAt(e.clientX));
    }, { passive: false });

    // overview scrollbar
    let ovd = null;
    el.ov.addEventListener('pointerdown', (e) => {
      const r = el.ov.getBoundingClientRect();
      const t = S.lo + ((e.clientX - r.left) / r.width) * total();
      if (e.target === el.ovw) ovd = { off: t - view.a };
      else { setView(t - span() / 2, t + span() / 2); ovd = { off: span() / 2 }; }
      el.ov.setPointerCapture(e.pointerId);
    });
    el.ov.addEventListener('pointermove', (e) => {
      if (!ovd) return;
      const r = el.ov.getBoundingClientRect();
      const t = S.lo + ((e.clientX - r.left) / r.width) * total();
      const sp = span();
      setView(t - ovd.off, t - ovd.off + sp);
    });
    el.ov.addEventListener('pointerup', () => { ovd = null; });

    // time boxes
    const commit = (which) => {
      const input = which === 'start' ? el.tStart : el.tEnd;
      const t = readT(input.value);
      if (!Number.isNaN(t)) { which === 'start' ? setStart(t, true) : setEnd(t, true); queueSeek(which === 'start' ? S.start : S.end); }
      renderTimes();
      input.value = showT(which === 'start' ? S.start : S.end);
    };
    el.tStart.addEventListener('change', () => commit('start'));
    el.tEnd.addEventListener('change', () => commit('end'));
    root.querySelectorAll('.tin button').forEach((b) => b.addEventListener('click', (e) => {
      const d = parseFloat(b.dataset.d) * (e.shiftKey ? 10 : 1);
      if (b.dataset.t === 'start') { setStart(S.start + d); queueSeek(S.start); }
      else { setEnd(S.end + d); queueSeek(Math.max(S.start, S.end - 0.05)); }
    }));

    el.bStart.onclick = () => { setStart(curT(), true); };
    el.bEnd.onclick = () => { setEnd(curT(), true); };
    // live preview player controls
    el.pvBtn.onclick = el.pvBig.onclick = el.pvC.onclick = togglePreview;
    el.pvMute.onclick = () => {
      if (!S.pv) return;
      S.pv.muted = !S.pv.muted;
      if (S.pv.playing) pvMain(!S.pv.muted);
      renderPv();
    };
    el.pvLoop.onclick = () => { S.pvLoop = !S.pvLoop; renderPv(); };
    el.pvLoad.onclick = () => pvLoad(false);
    let pvd = false;
    const pvAt = (e) => { const r = el.pvBar.getBoundingClientRect(); return S.start + clamp((e.clientX - r.left) / r.width, 0, 1) * (S.end - S.start); };
    el.pvBar.addEventListener('pointerdown', (e) => {
      if (!S.pv) return;
      pvd = S.pv.playing;
      el.pvBar.setPointerCapture(e.pointerId);
      S.pv.show(pvAt(e));
      e.stopPropagation();
    });
    el.pvBar.addEventListener('pointermove', (e) => { if (S.pv && el.pvBar.hasPointerCapture(e.pointerId)) S.pv.show(pvAt(e)); });
    el.pvBar.addEventListener('pointerup', (e) => { if (S.pv && pvd) pvPlay(pvAt(e)); pvd = false; });
    window.addEventListener('resize', () => { if (S.open && S.pv && sizeStage() && !S.pv.playing) S.pv.show(isFinite(S.pv.time) ? S.pv.time : S.start); });
    el.bPrev.onclick = togglePreview;
    el.zIn.onclick = () => zoomAt(1 / 1.6, (view.a + view.b) / 2);
    el.zOut.onclick = () => zoomAt(1.6, (view.a + view.b) / 2);
    el.zFit.onclick = () => setView(S.lo, S.hi);
    el.lastChips.addEventListener('click', (e) => {
      const c = e.target.closest('.chip');
      if (!c) return;
      updateLive();
      setPin(+c.dataset.n);
      if (view.a > S.start) setView(Math.max(S.lo, S.start - (S.end - S.start) * 0.25), S.hi);
      renderSel(); renderTimes(); renderLast();
      if (S.pv) { if (S.pv.playing) pvPlay(); else { S.pv.show(S.start); S.pvPoster = Date.now(); } }
    });
    el.zSel.onclick = () => { const pad = Math.max(1, (S.end - S.start) * 0.15); setView(S.start - pad, S.end + pad); };

    el.sizes.addEventListener('click', (e) => {
      const c = e.target.closest('.chip');
      if (!c) return;
      S.size = c.dataset.s;
      prefs.size = S.size;
      try { chrome.storage.local.set({ clipPrefs: prefs }); } catch (err) { /* ignore */ }
      renderSizes(); renderTimes();
    });
    el.create.onclick = startClip;
    el.recCancel.onclick = () => { S.cancel = true; };
    el.msgAct.onclick = () => { const f = S.msgAct; if (f) f(); };
    el.msgAlt.onclick = () => { const f = S.msgAlt; if (f) f(); };

    // result actions
    el.dl.onclick = download;
    el.again.onclick = () => {
      revoke(); setMode('edit');
      if (S.live) updateLive();
      renderAll(); loop();
      if (!S.live && !S.pv) S.v.currentTime = S.start;
      else if (S.pv) { sizeStage(); S.pv.show(S.start); }
    };
    el.copyLink.onclick = async () => {
      try { await navigator.clipboard.writeText(shareLink(S.start)); doneNote('Link copied.'); }
      catch (e) { doneNote('Couldn’t copy — your browser blocked clipboard access.'); }
    };
    el.shareSys.onclick = systemShare;
    setHTML(el.pfGrid, PLATFORMS.map((p) =>
      `<button class="pf" data-id="${p.id}" title="Upload to ${p.name}"><span class="pi" style="background:${p.bg}">${I[p.id]}</span><b>${p.name}</b></button>`).join(''));
    el.pfGrid.addEventListener('click', (e) => {
      const b = e.target.closest('.pf');
      if (b) openPlatform(PLATFORMS.find((p) => p.id === b.dataset.id));
    });
  }

  /* --------------------------------------------------------- recording */

  function note(msg, err) {
    S.noteLock = !!err;
    el.note.textContent = msg;
    el.note.classList.toggle('err', !!err);
    if (err) setTimeout(() => { S.noteLock = false; if (S.mode === 'edit') renderTimes(); }, 6000);
  }

  function setRec(p, txt, paused) {
    el.recFill.style.width = (p * 100).toFixed(1) + '%';
    el.recPct.textContent = Math.round(p * 100) + '%';
    el.recTxt.textContent = txt;
    el.pulse.classList.toggle('pause', !!paused);
  }

  function notifyUser(title, message) {
    if (!document.hidden && !document.pictureInPictureElement) return;
    try { chrome.runtime.sendMessage({ target: 'background', type: 'notify', title, message }); } catch (e) { /* ignore */ }
  }

  /* ---------------------------------------------------------- fast cut */

  function work(title, sub, p, txt) {
    if (title != null) el.recTitle.textContent = title;
    if (sub != null) el.recSub.textContent = sub;
    if (p != null) {
      S.workP = clamp(p, 0, 1);
      el.recFill.style.width = (S.workP * 100).toFixed(1) + '%';
      el.recPct.textContent = Math.round(S.workP * 100) + '%';
    }
    if (txt != null) el.recTxt.textContent = txt;
  }

  // A message card with up to two actions (used when only real-time recording is possible).
  function offer(title, text, act, alt) {
    el.msgTitle.textContent = title;
    el.msgText.textContent = text;
    el.msgAct.hidden = !act; el.msgAlt.hidden = !alt;
    if (act) el.msgAct.textContent = act[0];
    if (alt) el.msgAlt.textContent = alt[0];
    S.msgAct = act && act[1]; S.msgAlt = alt && alt[1];
    setMode('msg');
  }
  const backToEditor = () => { el.msgAct.hidden = el.msgAlt.hidden = true; setMode('edit'); renderAll(); loop(); };
  const recordInstead = () => { backToEditor(); startRecording(); };

  function planLine(plan) {
    return `${plan.outH}p${plan.target ? ' · under ' + plan.label : ''}`;
  }

  async function startClip() {
    const v = S.v;
    if (!v || S.mode !== 'edit') return;
    if (S.end - S.start < MIN_CLIP || S.end - S.start > MAX_CLIP) return;
    if (v.mediaKeys) return note('This video is DRM-protected, so it can’t be clipped.', true);
    if (S.live && S.liveRec) return startRecording();
    const lc = LC();
    refreshFast();
    for (let i = 0; i < 20 && S.fast && S.fast.reason === 'probing'; i++) { // file-or-stream check takes a few ms
      await new Promise((r) => setTimeout(r, 100));
      refreshFast();
    }
    if (S.mode !== 'edit') return;
    if (S.live) updateLive(); // "last 30 s" means up to this click
    const start = S.start, end = S.end, len = end - start;
    const st = S.fast;
    const rec = S.live ? 'Record from now' : 'Record instead';
    if (st && st.ok && st.encrypted) return note('This video is DRM-protected, so it can’t be clipped.', true);
    if (!lc || !lc.supported) {
      return offer('Fast cutting needs a newer Chrome', 'Your browser has no built-in video encoder (WebCodecs). Elevix can still record this part in real time.', [rec, recordInstead], ['Back', backToEditor]);
    }
    if (!fastPath(st)) {
      if (st && st.reason === 'reload') {
        return offer('Refresh once to turn on fast cutting',
          'Elevix was installed or updated after this page opened, so it hasn’t seen this video’s data. Refresh the page and clips take seconds — or record this part in real time now.',
          ['Refresh page', () => location.reload()], [rec, recordInstead]);
      }
      return offer('This player only allows real-time recording', 'It doesn’t expose its video data, so Elevix has to play the part to capture it.', [rec, recordInstead], ['Back', backToEditor]);
    }

    pvStop();
    S.previewing = false;
    S.cancel = false;
    cancelAnimationFrame(raf);
    if (!S.live) v.pause(); // a live stream keeps playing while it's cut
    setMode('rec');
    el.pulse.classList.add('fast');
    el.pulse.classList.remove('pause');
    const cancelled = () => S.cancel || !S.open;
    let plan = null;
    try {
      let job;
      work('Getting the video…', 'No need to play it — this takes seconds', 0, `0:00 / ${fmt(len, false)}`);
      if (st.reason === 'file') {
        work('Reading the video file…', 'Fetching only the part you picked', 0, '');
        job = await lc.jobFromFile(v.currentSrc || v.src, start, end, { cancelled, onProgress: (p) => work(null, null, p * 0.35, `Downloading ${Math.round(p * 100)}%`) });
      } else {
        if (lc.missing(v, start, end).length) {
          if (S.live) work('Loading this part of the stream…', 'Rewinding the player at full download speed — it goes back to live after', 0, '');
          else work('Loading this part of the video…', 'Pulling it from the player at full download speed', 0, '');
          await lc.prepare(v, start, end, { cancelled, onProgress: (p) => work(null, null, p * 0.35, `Loaded ${Math.round(p * 100)}%`) });
        }
        job = lc.jobFromPlayer(v, start, end);
      }
      if (cancelled()) throw new Error('cancel');

      plan = planFor(len, job.w, job.h, S.size, job.fps);
      const p0 = S.workP;
      const encOpts = (label) => ({ cancelled, onProgress: (p) => work(null, null, p0 + (1 - p0) * p, `${fmt(p * len, false)} / ${fmt(len, false)} · ${label}`) });
      work('Cutting your clip…', 'Using your graphics chip’s video encoder', p0, `0:00 / ${fmt(len, false)} · ${planLine(plan)}`);
      const t0 = performance.now();
      let res = await lc.encode(job, plan, encOpts(planLine(plan)));

      if (plan.target && res.blob.size > plan.target) {
        // Rare: the encoder overshot. It's fast, so just do it again a little smaller.
        const room = plan.target * 0.95 - res.audioBytes - 8192;
        plan = { ...plan, vbps: Math.max(100e3, plan.vbps * Math.min(0.95, room / Math.max(1, res.videoBytes))) };
        work(`Squeezing under ${plan.label}…`, 'One more quick pass', 0, '');
        res = await lc.encode(job, plan, encOpts(planLine(plan)));
      }
      const took = (performance.now() - t0) / 1000;
      showDone(res.blob, len, 'mp4', plan, took);
      notifyUser('Your clip is ready', `${fmtMB(res.blob.size)} · ${fmt(len, false)} — click to open it`);
    } catch (e) {
      const cancelledNow = (e && (e.cancel || e.message === 'cancel')) || S.cancel;
      if (!S.open) return;
      if (e && e.fallback && !cancelledNow) {
        offer('This site blocks reading its video file', `${e.message} Elevix can record this part in real time instead.`, ['Record instead', recordInstead], ['Back', backToEditor]);
        return;
      }
      setMode('edit');
      renderAll();
      loop();
      if (!cancelledNow) {
        note((e && e.message) || 'Couldn’t make the clip.', true);
        notifyUser('Clip failed', (e && e.message) || 'Couldn’t make the clip.');
      }
    } finally {
      el.pulse.classList.remove('fast');
      if (lc) lc.release();
    }
  }

  /* Re-sizes captured frames to the planned resolution. It is frame-driven (not rAF/timer-driven),
     so it keeps running while the tab is in the background. */
  function scaleStream(stream, outW, outH, fps) {
    const vt = stream.getVideoTracks()[0];
    const proc = new MediaStreamTrackProcessor({ track: vt });
    const reader = proc.readable.getReader();
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const cx = canvas.getContext('2d', { alpha: false });
    const ct = canvas.captureStream(0).getVideoTracks()[0];
    const gap = (1e6 / fps) * 0.85;
    let last = -1e9, stopped = false;
    (async () => {
      try {
        while (!stopped) {
          const { value: frame, done } = await reader.read();
          if (done || !frame) break;
          if (frame.timestamp - last >= gap) {
            last = frame.timestamp;
            cx.drawImage(frame, 0, 0, outW, outH);
            ct.requestFrame();
          }
          frame.close();
        }
      } catch (e) { /* stream ended */ }
    })();
    return {
      stream: new MediaStream([ct, ...stream.getAudioTracks()]),
      stop() {
        stopped = true;
        try { reader.cancel(); } catch (e) { /* ignore */ }
        try { ct.stop(); } catch (e) { /* ignore */ }
      }
    };
  }

  async function startRecording() {
    const v = S.v;
    if (!v) return;
    // A live stream can't be replayed: record the chosen length from now on, and never pause or seek it.
    const live = S.live;
    const len = S.end - S.start;
    let start = live ? v.currentTime : S.start, end = start + len;
    if (len < MIN_CLIP || len > MAX_CLIP) return;
    if (v.mediaKeys) return note('This video is DRM-protected, so it can’t be clipped.', true);
    if (typeof v.captureStream !== 'function') return note('Your browser can’t capture this video.', true);
    const mime = mimeFor(S.fmt);
    if (!mime || !window.MediaRecorder) return note('No supported recording format found.', true);
    const plan = currentPlan();

    // Mini player first: it needs this click's user activation, and it keeps the video rendering
    // even when you switch to another tab.
    let pip = false;
    if (prefs.bg && document.pictureInPictureEnabled && !v.disablePictureInPicture && !document.pictureInPictureElement && v.readyState > 0) {
      try { await v.requestPictureInPicture(); pip = true; } catch (e) { pip = false; }
    }

    S.previewing = false;
    S.cancel = false;
    cancelAnimationFrame(raf);
    setMode('rec');
    el.recTitle.textContent = 'Getting ready…';
    el.recSub.textContent = pip ? 'A mini player keeps this going — switch tabs if you like' : 'Runs by itself — you don’t need to touch the video';
    const tail = `${plan.outH}p${plan.target ? ' · under ' + plan.label : ''}`;
    setRec(0, `0:00 / ${fmt(len, false)} · ${tail}`, false);

    const wasMuted = v.muted;
    const listeners = [];
    const on = (t, fn) => { v.addEventListener(t, fn); listeners.push([t, fn]); };
    let rec = null, iv = 0, scaled = null;
    const chunks = [];

    try {
      if (!live) v.muted = true; // captured audio is independent of mute, so this only keeps the page quiet
      if (isAd()) {
        el.recTitle.textContent = 'Waiting for the ad to finish…';
        while (isAd() && !S.cancel) await sleep(400);
      }
      if (S.cancel) throw new Error('cancel');

      if (!live) { v.pause(); await seek(v, start); }
      let stream;
      try { stream = v.captureStream(); } catch (e) { throw new Error('This site doesn’t allow its video to be captured.'); }
      if (!stream.getTracks().length) {
        // Some players only expose tracks once they are playing.
        await playSoon(v);
        for (let i = 0; i < 20 && !stream.getTracks().length; i++) await sleep(50);
        if (!live) { v.pause(); await seek(v, start); }
      }
      if (live) { start = v.currentTime; end = start + len; S.clipClock = clockAt(S.hi); }
      if (!stream.getTracks().length) throw new Error('This site doesn’t allow its video to be captured.');

      if (plan.mode === 'scaled' && window.MediaStreamTrackProcessor && stream.getVideoTracks().length) {
        scaled = scaleStream(stream, plan.outW, plan.outH, 30);
      }
      rec = new MediaRecorder(scaled ? scaled.stream : stream, {
        mimeType: mime, videoBitsPerSecond: Math.round(plan.vbps), audioBitsPerSecond: plan.abps
      });
      S.rec = rec;
      const stopped = new Promise((res) => { rec.onstop = res; });
      rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      rec.start(1000);

      // --- unattended playback control -------------------------------------------------
      let pausedSince = 0, lastKick = 0, lastT = start, jumpFixes = 0, frozenWindows = 0;
      const frames = () => {
        const q = v.getVideoPlaybackQuality && v.getVideoPlaybackQuality();
        return q ? q.totalVideoFrames : -1;
      };
      let wd = { t: Date.now(), f: frames(), m: v.currentTime };

      const sync = () => {
        const now = Date.now();
        const ad = isAd();
        if (v.paused && !v.ended && !ad) {
          // Paused by the page or by you? Carry on by itself.
          if (!pausedSince) pausedSince = now;
          if (now - lastKick > 500) { lastKick = now; v.play().catch(() => {}); }
        } else pausedSince = 0;
        const run = !v.seeking && v.readyState >= 3 && !ad && !(pausedSince && now - pausedSince > 1200);
        if (run && rec.state === 'paused') rec.resume();
        else if (!run && rec.state === 'recording') rec.pause();
        el.pulse.classList.toggle('pause', rec.state === 'paused');
      };
      ['playing', 'waiting', 'seeking', 'seeked', 'pause'].forEach((t) => on(t, sync));

      // If the browser stops drawing video (hidden tab) the clip would come out frozen — detect it.
      const watch = () => {
        const now = Date.now();
        if (now - wd.t < 1000) return;
        const f = frames();
        const dm = v.currentTime - wd.m;
        const stalled = f >= 0 && !v.paused && !v.seeking && rec.state === 'recording' && dm >= 0.8 && f - wd.f < 2;
        frozenWindows = stalled ? frozenWindows + 1 : 0;
        wd = { t: now, f, m: v.currentTime };
        if (frozenWindows >= 3) throw new Error('The browser stopped drawing the video because the tab is hidden. Turn on the mini player (or keep the tab visible) and try again.');
      };

      await playSoon(v);
      const began = Date.now();
      let liveMs = 0, tick = Date.now(); // a live player may jump to catch up: count recorded time instead
      await new Promise((resolve, reject) => {
        const check = () => {
          try {
            if (S.cancel) return resolve();
            sync();
            watch();
            const now = Date.now();
            if (rec.state === 'recording') liveMs += now - tick;
            tick = now;
            const t = live ? start + liveMs / 1000 : v.currentTime;
            const ad = isAd();
            // You scrubbed the page's video while it was recording? Put it back.
            if (!live && !ad && !v.seeking && Math.abs(t - lastT) > 2.5 && jumpFixes < 5) { jumpFixes++; v.currentTime = lastT; return; }
            if (!ad && !v.seeking) lastT = t;
            const p = clamp((t - start) / len, 0, 1);
            el.recTitle.textContent = ad ? 'Ad playing — recording paused'
              : rec.state === 'paused' ? 'Waiting for the video to buffer…' : live ? 'Recording the live stream…' : 'Recording clip…';
            setRec(p, `${fmt(p * len, false)} / ${fmt(len, false)} · ${tail}`, rec.state === 'paused');
            if (!ad && (t >= end + 0.1 || v.ended)) return resolve();
            if (Date.now() - began > (len * 3 + 25) * 1000) return resolve();
          } catch (err) { reject(err); }
        };
        iv = setInterval(check, 60);
        on('timeupdate', check);
        on('ended', check);
      });
      clearInterval(iv);
      if (rec.state !== 'inactive') rec.stop();
      await stopped;
      if (!live) v.pause();

      if (S.cancel) throw new Error('cancel');
      const blob = new Blob(chunks, { type: mime.split(';')[0] });
      if (blob.size < 2000) throw new Error('Nothing was recorded — this site may block video capture.');
      if (!live) await seek(v, start).catch(() => {});
      showDone(blob, len, mime.startsWith('video/mp4') ? 'mp4' : 'webm', plan);
      notifyUser('Your clip is ready', `${fmtMB(blob.size)} · ${fmt(len, false)} — click to open it`);
    } catch (e) {
      clearInterval(iv);
      try { if (rec && rec.state !== 'inactive') rec.stop(); } catch (err) { /* ignore */ }
      if (!live) v.pause();
      const cancelled = e && e.message === 'cancel';
      if (S.open) {
        setMode('edit');
        renderAll();
        loop();
        if (!cancelled) {
          note(e && e.message ? e.message : 'Recording failed.', true);
          notifyUser('Clip failed', (e && e.message) || 'Recording failed.');
        }
      }
    } finally {
      listeners.forEach(([t, fn]) => v.removeEventListener(t, fn));
      if (scaled) scaled.stop();
      v.muted = wasMuted;
      if (pip && document.pictureInPictureElement === v) document.exitPictureInPicture().catch(() => {});
      S.rec = null;
    }
  }

  /* -------------------------------------------------------------- result */

  function showDone(blob, len, ext, plan, took) {
    revoke();
    S.blob = blob;
    S.url = URL.createObjectURL(blob);
    const safe = pageTitle().replace(/[\\/:*?"<>|]+/g, '-').slice(0, 80);
    const tag = plan && plan.target ? ` ${plan.label.replace(' ', '')}` : '';
    S.name = S.live
      ? `${safe} [live ${S.clipClock || clockAt(S.start)}, ${fmt(len, false).replace(':', '.')}]${tag}.${ext}`
      : `${safe} [${fmt(S.start, false).replace(':', '.')}-${fmt(S.end, false).replace(':', '.')}]${tag}.${ext}`;
    S.clipClock = '';
    S.downloaded = false;
    el.outV.src = S.url;
    // MediaRecorder files have no duration header; nudge Chrome to compute it for the preview scrub bar.
    el.outV.addEventListener('loadedmetadata', function fix() {
      el.outV.removeEventListener('loadedmetadata', fix);
      if (el.outV.duration === Infinity) {
        el.outV.currentTime = 1e101;
        el.outV.addEventListener('timeupdate', function back() { el.outV.removeEventListener('timeupdate', back); el.outV.currentTime = 0; });
      }
    });
    const over = !!(plan && plan.target && blob.size > plan.target);
    el.mDur.textContent = fmt(len, false);
    el.mSize.textContent = blob.size > 1e6 ? (blob.size / 1e6).toFixed(1) + ' MB' : Math.round(blob.size / 1e3) + ' KB';
    el.mSize.classList.toggle('over', over);
    el.mFmt.textContent = ext.toUpperCase() + (plan ? ' · ' + plan.outH + 'p' : '');
    const file = new File([blob], S.name, { type: blob.type });
    el.shareSys.hidden = !(navigator.canShare && navigator.canShare({ files: [file] }));
    const speed = took ? `Cut in ${took < 10 ? took.toFixed(1) : Math.round(took)} s. ` : '';
    doneNote(over ? `${speed}Slightly over ${plan.label} — pick a smaller size and cut again.` : `${speed}Pick a site — your clip is saved and its upload page opens.`);
    setMode('done');
  }

  function doneNote(t) { el.doneNote.textContent = t; }

  function download() {
    if (!S.url) return;
    const a = document.createElement('a');
    a.href = S.url;
    a.download = S.name;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    S.downloaded = true;
    doneNote('Saved to your Downloads folder.');
  }

  function openPlatform(p) {
    if (!p) return;
    if (!S.downloaded) download();
    const url = p.url({ title: pageTitle(), link: shareLink(S.start) });
    try { chrome.runtime.sendMessage({ target: 'background', type: 'open-tab', url }); }
    catch (e) { window.open(url, '_blank', 'noopener'); }
    doneNote(`Clip saved. Drag it from Downloads into the ${p.name} window that just opened.`);
  }

  async function systemShare() {
    if (!S.blob) return;
    const file = new File([S.blob], S.name, { type: S.blob.type });
    try { await navigator.share({ files: [file], title: pageTitle(), text: pageTitle() }); }
    catch (e) { if (e && e.name !== 'AbortError') doneNote('Sharing isn’t available here — use Download.'); }
  }

  /* --------------------------------------------------------- keyboard */

  function insideHost(e) { return host && e.composedPath().includes(host); }

  // Capture early so YouTube's hotkeys never see keystrokes meant for the editor.
  ['keydown', 'keyup', 'keypress'].forEach((type) => window.addEventListener(type, (e) => {
    if (!S.open) return;
    if (insideHost(e)) {
      e.stopPropagation(); // keeps site hotkeys (YouTube's k, f, m…) out; default typing still works
      if (type === 'keydown' && e.key === 'Escape') { e.preventDefault(); closeEditor(); }
      if (type === 'keydown' && e.key === 'Enter' && root.activeElement && root.activeElement.tagName === 'INPUT') root.activeElement.blur();
      const typing = root.activeElement && root.activeElement.tagName === 'INPUT';
      if (e.key === ' ' && S.mode === 'edit' && S.pv && !typing) { e.preventDefault(); if (type === 'keydown' && !e.repeat) togglePreview(); }
      return;
    }
    const tg = e.target;
    if (tg && (tg.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(tg.tagName))) return;
    if (S.mode === 'edit' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'i' || k === 'o') {
        e.stopPropagation(); e.preventDefault();
        if (type === 'keydown') { k === 'i' ? setStart(curT(), true) : setEnd(curT(), true); }
      }
      // Space plays the clip preview instead of pausing the live stream
      if (k === ' ' && S.pv) {
        e.stopPropagation(); e.preventDefault();
        if (type === 'keydown' && !e.repeat) togglePreview();
      }
    }
    if (type === 'keydown' && e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); closeEditor(); }
  }, true));

  /* ----------------------------------------------------------- wiring */

  function syncPrefs() {
    if (!prefs.enabled) { hideFab(); }
    ensureYTButton();
  }

  try {
    chrome.storage.local.get('clipPrefs').then((r) => { prefs = { ...prefs, ...(r.clipPrefs || {}) }; syncPrefs(); });
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area === 'local' && ch.clipPrefs) { prefs = { ...prefs, ...(ch.clipPrefs.newValue || {}) }; syncPrefs(); }
    });
    chrome.runtime.onMessage.addListener((msg, _s, send) => {
      if (!msg) return false;
      if (msg.type === 'clip:status') {
        const v = mainVideo();
        const lc = LC(), st = v && lc && lc.supported ? lc.status(v) : null;
        const live = !!v && (lc && lc.isLive ? lc.isLive(v) : v.duration === Infinity);
        send({ hasVideo: !!v, live, duration: v && isFinite(v.duration) ? v.duration : 0, enabled: prefs.enabled, fast: fastPath(st), reload: !!st && st.reason === 'reload' });
      } else if (msg.type === 'clip:open') {
        const v = mainVideo();
        if (v) openEditor(v);
        send({ ok: !!v });
      }
      return false;
    });
  } catch (e) { /* extension context invalidated after an update – harmless */ }
})();
