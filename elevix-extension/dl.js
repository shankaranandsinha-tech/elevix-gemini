/* Elevix – Download.
   A Download button next to the Clip button. Pick a quality and Elevix saves the whole video as an MP4;
   on a live stream it records from the stream's start (or from now) and keeps going until the stream ends,
   a set time, or you stop it. The panel can be hidden into a small pill while it works.
   The saving itself is done by fastcut.js (ElevixCut.dl), from the video the player downloads. */
(() => {
  'use strict';
  if (window.top !== window || window.__elevixDL) return;
  window.__elevixDL = true;

  const isYT = /(^|\.)youtube\.com$/.test(location.hostname);
  // YouTube Studio: its video slides under the top bar, and the floating button would cover Save there.
  const isStudio = location.hostname === 'studio.youtube.com';
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const pad = (n) => String(n).padStart(2, '0');
  const LC = () => (window.ElevixCut && window.ElevixCut.dl ? window.ElevixCut : null);
  let prefs = { enabled: true }, clipOn = true;

  // Sites like YouTube enforce Trusted Types; share Clip Studio's policy when there is one.
  let tt = window.__elevixTT || null;
  if (!tt) { try { tt = window.trustedTypes && window.trustedTypes.createPolicy('elevix-dl', { createHTML: (s) => s }); } catch (e) { tt = null; } }
  const setHTML = (node, s) => { node.innerHTML = tt ? tt.createHTML(s) : s; };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /* ------------------------------------------------------------ helpers */

  function fmtT(t) {
    t = Math.max(0, Math.floor(t || 0));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }
  function fmtLen(t) { // for file names: 1h02m, 4m05s, 38s
    t = Math.max(0, Math.round(t || 0));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return h ? `${h}h${pad(m)}m` : m ? `${m}m${pad(s)}s` : `${s}s`;
  }
  const fmtB = (b) => (b >= 1e9 ? (b / 1e9).toFixed(b >= 1e10 ? 0 : 2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(b >= 1e8 ? 0 : 1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB');
  const ago = (s) => '−' + fmtT(s);

  function pageTitle() {
    return (document.title || location.hostname).replace(/^\(\d+\)\s*/, '').replace(/\s*[-–|]\s*(YouTube|Twitch|Kick)$/i, '').trim() || 'video';
  }
  // (a background download keeps the name of the video it started on, even if you've moved on to another)
  const safeName = () => (D.title || pageTitle()).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 90) || 'video';

  function videos() {
    return [...document.querySelectorAll('video')].filter((v) => {
      const r = v.getBoundingClientRect();
      return r.width >= 160 && r.height >= 90 && getComputedStyle(v).visibility !== 'hidden';
    });
  }
  function mainVideo() {
    if (isYT) { const y = document.querySelector('video.html5-main-video'); if (y) return y; }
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
    return document.elementsFromPoint(x, y).find((n) => {
      if (n.tagName !== 'VIDEO') return false;
      const r = n.getBoundingClientRect();
      return r.width >= 200 && r.height >= 110;
    }) || null;
  }

  /* -------------------------------------------------------------- icons */

  const I = {
    dl: '<svg viewBox="0 0 24 24"><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>',
    down: '<svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>',
    up: '<svg viewBox="0 0 24 24"><path d="m6 15 6-6 6 6"/></svg>',
    x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    ok: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    live: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="2.5"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14"/></svg>'
  };

  /* ---------------------------------------------------------- shadow UI */

  const CSS = `
:host{all:initial}
*{box-sizing:border-box;font-family:"Segoe UI Variable Text","Segoe UI",Roboto,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
button,select{font:inherit;color:inherit}
button{background:none;border:0;padding:0;cursor:pointer}
svg{width:1em;height:1em;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;flex:none}
[hidden]{display:none!important}
@keyframes rise{from{opacity:0;transform:translateY(14px)}}

.fab{position:fixed;display:inline-flex;align-items:center;gap:7px;padding:8px 15px 8px 11px;border-radius:99px;pointer-events:auto;color:#fff;font-size:13px;font-weight:650;
  background:linear-gradient(135deg,#34d399,#22d3ee 52%,#6366f1);box-shadow:0 8px 26px rgba(34,211,238,.45),inset 0 1px 0 rgba(255,255,255,.4);
  visibility:hidden;opacity:0;transform:translateY(-5px) scale(.96);transition:opacity .2s,transform .2s,visibility .2s}
.fab.show{visibility:visible;opacity:1;transform:none}
.fab:hover{filter:brightness(1.1);transform:translateY(-1px)}
.fab svg{font-size:17px}

.panel{position:fixed;right:18px;bottom:18px;width:min(390px,calc(100vw - 24px));max-height:calc(100vh - 36px);overflow:auto;pointer-events:auto;color:#eef0fa;font-size:13px;line-height:1.4;
  background:linear-gradient(180deg,rgba(24,30,50,.97),rgba(10,13,24,.98));border:1px solid rgba(255,255,255,.11);border-radius:20px;scrollbar-width:thin;
  box-shadow:0 30px 80px rgba(0,0,0,.62),0 0 0 1px rgba(52,211,153,.15),inset 0 1px 0 rgba(255,255,255,.07);animation:rise .35s cubic-bezier(.2,.8,.2,1)}
.panel::before{content:"";position:absolute;inset:0;pointer-events:none;border-radius:inherit;background:radial-gradient(70% 60% at 0% 0%,rgba(52,211,153,.16),transparent 60%),radial-gradient(60% 60% at 100% 100%,rgba(99,102,241,.16),transparent 60%)}
.panel>*{position:relative}
.hd{display:flex;align-items:center;gap:11px;padding:13px 10px 2px 15px}
.logo{width:32px;height:32px;border-radius:10px;display:grid;place-items:center;font-size:17px;color:#fff;flex:none;background:linear-gradient(135deg,#34d399,#22d3ee 55%,#6366f1);box-shadow:0 5px 16px rgba(34,211,238,.4)}
.ttl{flex:1;min-width:0;display:flex;flex-direction:column}
.ttl b{font-size:14px;font-weight:700}
.ttl span{color:#8d92ab;font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ib{width:30px;height:30px;border-radius:50%;display:grid;place-items:center;color:#9aa0bb;font-size:16px;transition:.2s;flex:none}
.ib:hover{background:rgba(255,255,255,.1);color:#fff}
.view{display:none;padding:4px 16px 15px}
.panel[data-view=load] .v-load,.panel[data-view=pick] .v-pick,.panel[data-view=run] .v-run,.panel[data-view=done] .v-done,.panel[data-view=msg] .v-msg{display:block}

.loading{display:flex;align-items:center;gap:10px;padding:18px 2px 8px;color:#a5abc6}
.spin{width:16px;height:16px;border-radius:50%;border:2px solid rgba(255,255,255,.15);border-top-color:#34d399;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}

.lab{margin:13px 0 7px;font-size:10.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#8d92ab;display:flex;align-items:center;gap:8px}
.lab .lv{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:99px;font-size:9.5px;letter-spacing:.08em;color:#fecaca;background:rgba(239,68,68,.16);border:1px solid rgba(239,68,68,.35)}
.lab .lv i{width:6px;height:6px;border-radius:50%;background:#ef4444;box-shadow:0 0 8px #ef4444;animation:blink 1.6s infinite}
@keyframes blink{50%{opacity:.35}}
.qlist{display:flex;flex-direction:column;gap:6px;max-height:min(288px,42vh);overflow:auto;padding:1px 3px 1px 1px;scrollbar-width:thin}
.q{display:flex;align-items:center;gap:11px;width:100%;padding:9px 12px;border-radius:13px;text-align:left;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);transition:.15s}
.q:hover{background:rgba(255,255,255,.08)}
.q.on{border-color:rgba(52,211,153,.6);background:linear-gradient(135deg,rgba(52,211,153,.15),rgba(99,102,241,.2));box-shadow:0 0 18px rgba(52,211,153,.16)}
.rd{width:16px;height:16px;border-radius:50%;border:2px solid rgba(255,255,255,.28);flex:none;display:grid;place-items:center}
.q.on .rd{border-color:#34d399}
.q.on .rd::after{content:"";width:8px;height:8px;border-radius:50%;background:#34d399;box-shadow:0 0 8px #34d399}
.ql{flex:1;min-width:0;display:flex;flex-direction:column}
.ql b{font-size:13.5px;font-weight:700;display:flex;align-items:center;gap:7px}
.ql small{font-size:11px;color:#8d92ab;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tg{padding:1px 6px;border-radius:6px;font-size:9.5px;font-weight:800;letter-spacing:.04em;color:#0b1020;background:linear-gradient(135deg,#a7f3d0,#67e8f9)}
.tg.k4{background:linear-gradient(135deg,#fde68a,#f9a8d4)}
.est{font-size:11.5px;color:#b4b9d0;font-variant-numeric:tabular-nums;white-space:nowrap}

.chips{display:flex;gap:6px;flex-wrap:wrap}
.chip{display:inline-flex;align-items:center;gap:6px;padding:7px 11px;border-radius:11px;font-size:12px;font-weight:650;color:#b4b9d0;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.09);transition:.15s}
.chip:hover{background:rgba(255,255,255,.1);color:#fff}
.chip small{font-weight:650;color:#7d8299;font-variant-numeric:tabular-nums}
.chip.on{color:#fff;border-color:rgba(52,211,153,.55);background:linear-gradient(135deg,rgba(52,211,153,.2),rgba(99,102,241,.3))}
.chip.on small{color:#a7f3d0}
.chip:disabled{opacity:.35;pointer-events:none}
.chip select{appearance:none;-webkit-appearance:none;background:rgba(0,0,0,.25);border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:1px 6px;color:inherit;font-size:12px;font-weight:700;outline:0;cursor:pointer}
.chip select option{background:#151829;color:#fff}

.ft{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;margin-top:14px;padding-top:12px;border-top:1px solid rgba(255,255,255,.08)}
.note{flex:1 1 150px;min-width:0;font-size:11.5px;color:#8d92ab}
.note:empty{display:none}
.btn{padding:9px 15px;border-radius:12px;font-weight:650;font-size:13px;color:#d4d7ea;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.1);transition:.18s;white-space:nowrap}
.btn:hover{background:rgba(255,255,255,.13);color:#fff}
.btn.pri{color:#fff;border-color:transparent;background:linear-gradient(135deg,#10b981,#06b6d4 55%,#6366f1);box-shadow:0 8px 22px rgba(6,182,212,.35)}
.btn.pri:hover{filter:brightness(1.1);transform:translateY(-1px)}
.btn.rec{background:linear-gradient(135deg,#f43f5e,#ec4899 60%,#8b5cf6);box-shadow:0 8px 22px rgba(244,63,94,.35)}
.btn.danger{color:#fecdd3;border-color:rgba(244,63,94,.5);background:rgba(244,63,94,.16)}
.btn:disabled{opacity:.4;pointer-events:none}

.runhd{display:flex;align-items:center;gap:12px;margin-top:8px}
.dot{width:12px;height:12px;border-radius:50%;flex:none;background:#34d399;box-shadow:0 0 0 0 rgba(52,211,153,.7);animation:pulseG 1.4s infinite}
.dot.rec{background:#ef4444;animation:pulseR 1.4s infinite}
.dot.wait{background:#f59e0b;animation:none;box-shadow:0 0 10px rgba(245,158,11,.6)}
@keyframes pulseG{70%{box-shadow:0 0 0 11px rgba(52,211,153,0)}100%{box-shadow:0 0 0 0 rgba(52,211,153,0)}}
@keyframes pulseR{0%{box-shadow:0 0 0 0 rgba(239,68,68,.7)}70%{box-shadow:0 0 0 11px rgba(239,68,68,0)}100%{box-shadow:0 0 0 0 rgba(239,68,68,0)}}
.runhd>div{flex:1;min-width:0;display:flex;flex-direction:column}
.runhd b{font-size:14px}
.runhd small{color:#8d92ab;font-size:11.5px}
.pct{font-size:22px;font-weight:750;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.pct.rec{background:linear-gradient(135deg,#fda4af,#f0abfc);-webkit-background-clip:text;background-clip:text;color:transparent}
.pbar{height:8px;margin-top:12px;border-radius:6px;background:rgba(255,255,255,.08);overflow:hidden}
.pbar i{display:block;height:100%;width:0;border-radius:6px;background:linear-gradient(90deg,#34d399,#22d3ee,#6366f1);transition:width .25s linear}
.pbar.indet i{width:32%!important;animation:slide 1.3s ease-in-out infinite;transition:none}
.pbar.live i{width:100%!important;background:repeating-linear-gradient(90deg,rgba(244,63,94,.85) 0 14px,rgba(236,72,153,.6) 14px 28px);background-size:28px 100%;animation:flow 1s linear infinite;transition:none}
@keyframes slide{0%{transform:translateX(-110%)}100%{transform:translateX(320%)}}
@keyframes flow{to{background-position:28px 0}}
.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;margin-top:12px}
.stats div{padding:8px 9px;border-radius:12px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);min-width:0}
.stats small{display:block;font-size:9.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#7d8299;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stats b{display:block;margin-top:2px;font-size:13px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.warn{margin-top:10px;padding:8px 11px;border-radius:11px;font-size:11.5px;color:#fcd34d;background:rgba(245,158,11,.1);border:1px solid rgba(245,158,11,.25)}

.donebox,.msgbox{display:flex;gap:13px;align-items:center;margin-top:10px}
.donebox>div:last-child,.msgbox>div:last-child{min-width:0;display:flex;flex-direction:column}
.donebox b,.msgbox b{font-size:14px;font-weight:700}
.donebox small,.msgbox small{color:#8d92ab;font-size:12px;word-break:break-word}
.okI{width:40px;height:40px;border-radius:13px;display:grid;place-items:center;font-size:20px;color:#fff;flex:none;background:linear-gradient(135deg,#10b981,#06b6d4);box-shadow:0 6px 18px rgba(16,185,129,.4)}
.msgbox .logo{background:linear-gradient(135deg,#f59e0b,#ef4444);box-shadow:0 5px 16px rgba(239,68,68,.35);font-weight:800}
.meta{display:flex;gap:6px;flex-wrap:wrap;margin-top:11px}
.meta span{padding:3px 9px;border-radius:99px;font-size:11px;font-weight:650;color:#c3c7dc;background:rgba(255,255,255,.07)}

.pill{position:fixed;right:18px;bottom:18px;display:inline-flex;align-items:center;gap:9px;padding:8px 12px 8px 10px;border-radius:99px;pointer-events:auto;color:#eef0fa;font-size:12.5px;font-weight:650;
  background:rgba(14,17,30,.94);border:1px solid rgba(255,255,255,.14);box-shadow:0 14px 34px rgba(0,0,0,.5),0 0 0 1px rgba(52,211,153,.16);backdrop-filter:blur(8px);animation:rise .3s cubic-bezier(.2,.8,.2,1);transition:border-color .2s}
.pill:hover{border-color:rgba(52,211,153,.55)}
.pill .pm{width:20px;height:20px;border-radius:50%;flex:none;display:grid;place-items:center;font-size:12px;color:#fff;background:linear-gradient(135deg,#34d399,#6366f1)}
.pill .pm.ring{background:conic-gradient(#34d399 var(--p,0%),rgba(255,255,255,.14) 0);-webkit-mask:radial-gradient(circle,transparent 5px,#000 5.5px);mask:radial-gradient(circle,transparent 5px,#000 5.5px)}
.pill .pm.rec{width:10px;height:10px;margin:0 5px;background:#ef4444;animation:pulseR 1.4s infinite}
.pill .pm.ok{background:linear-gradient(135deg,#10b981,#06b6d4)}
.pill .pm.bad{background:linear-gradient(135deg,#f59e0b,#ef4444)}
.pill #pillT{font-variant-numeric:tabular-nums;white-space:nowrap}
.pill .pu{color:#8d92ab;font-size:14px;display:grid}
@media (max-width:420px){.stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

  const HTML = `
<button class="fab" id="fab" title="Download this video"><span id="fabI"></span>Download</button>
<button class="pill" id="pill" title="Show the download panel" hidden><span class="pm" id="pillM"></span><span id="pillT">Download</span><span class="pu" id="pillU"></span></button>
<div class="panel" id="panel" data-view="load" hidden>
  <div class="hd">
    <div class="logo" id="logoI"></div>
    <div class="ttl"><b id="hdT">Download</b><span id="hdS"></span></div>
    <button class="ib" id="hide" title="Hide — it keeps going"></button>
    <button class="ib" id="close" title="Close"></button>
  </div>
  <div class="view v-load"><div class="loading"><span class="spin"></span><span>Checking this video…</span></div></div>
  <div class="view v-pick">
    <div class="lab" id="qLab">Quality</div>
    <div class="qlist" id="qlist"></div>
    <div id="liveOpts" hidden>
      <div class="lab">Start from</div><div class="chips" id="starts"></div>
      <div class="lab">Stop</div><div class="chips" id="stops"></div>
    </div>
    <div class="ft"><span class="note" id="pickNote"></span><button class="btn pri" id="go">Download</button></div>
  </div>
  <div class="view v-run">
    <div class="runhd"><span class="dot" id="dot"></span><div><b id="runT"></b><small id="runS"></small></div><span class="pct" id="runPct"></span></div>
    <div class="pbar" id="runBar"><i id="runFill"></i></div>
    <div class="stats" id="stats"></div>
    <div id="runStops" hidden><div class="lab">Stop</div><div class="chips" id="stops2"></div></div>
    <div class="warn" id="runWarn" hidden></div>
    <div class="ft"><span class="note" id="runNote"></span><button class="btn" id="cancel">Cancel</button><button class="btn" id="part" hidden title="Save a copy of what's recorded so far — recording carries on">Save so far</button><button class="btn pri" id="stop" hidden>Stop &amp; save</button></div>
  </div>
  <div class="view v-done">
    <div class="donebox"><div class="okI" id="okI"></div><div><b id="doneT"></b><small id="doneS"></small></div></div>
    <div class="meta" id="doneMeta"></div>
    <div class="ft"><span class="note" id="doneNote"></span><button class="btn" id="again">Save again</button><button class="btn pri" id="doneClose">Done</button></div>
  </div>
  <div class="view v-msg">
    <div class="msgbox"><div class="logo">!</div><div><b id="msgT"></b><small id="msgS"></small></div></div>
    <div class="ft"><span class="note"></span><button class="btn" id="msgAlt" hidden></button><button class="btn pri" id="msgAct" hidden></button></div>
  </div>
</div>`;

  /* ------------------------------------------------------------- state */

  const AFTER = [[900, '15 min'], [1800, '30 min'], [3600, '1 hour'], [7200, '2 hours'], [10800, '3 hours'], [21600, '6 hours']];
  const D = {
    v: null, info: null, q: '', from: '', stop: 'end', after: 3600, view: '', hidden: false,
    job: null, st: null, qObj: null, startedAt: 0, live: false,
    url: '', name: '', blob: null, msgAct: null, msgAlt: null, cancelArm: 0, partNote: '', partAt: 0
  };
  let host = null, root = null;
  const el = {};

  function ensureHost() {
    if (host && host.isConnected) return;
    if (!host) {
      host = document.createElement('div');
      host.id = 'elevix-dl-host';
      host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
      root = host.attachShadow({ mode: 'open' });
      setHTML(root, `<style>${CSS}</style>${HTML}`);
      root.querySelectorAll('[id]').forEach((n) => { el[n.id] = n; });
      setHTML(el.fabI, I.dl);
      setHTML(el.logoI, I.dl);
      setHTML(el.hide, I.down);
      setHTML(el.close, I.x);
      setHTML(el.okI, I.ok);
      setHTML(el.pillU, I.up);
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

  function setView(v) { D.view = v; el.panel.dataset.view = v; }

  /* ------------------------------------------------- the Download button */

  let hoverVideo = null, hideTimer = 0, lastMove = 0;
  const ytButtonPresent = () => isYT && !!document.getElementById('appearance-yt-dl');

  function placeFab(v) {
    const r = v.getBoundingClientRect(), w = el.fab.offsetWidth || 128;
    const right = clipOn ? r.right - 120 : r.right - 14; // just left of the Clip button
    el.fab.style.left = clamp(right - w, 8, innerWidth - w - 8) + 'px';
    el.fab.style.top = clamp(r.top + 14, 8, innerHeight - 50) + 'px';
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
    if (isStudio || !prefs.enabled || ytButtonPresent()) return;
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

  // On YouTube: a button in the player's own control bar, next to Clip.
  function injectYTStyle() {
    if (document.getElementById('appearance-yt-dl-style')) return;
    const s = document.createElement('style');
    s.id = 'appearance-yt-dl-style';
    s.textContent = `
.appearance-yt-dl{display:inline-flex!important;align-items:center;justify-content:center;gap:7px;width:auto!important;padding:0 12px!important;position:relative;cursor:pointer;color:#fff;opacity:.95}
.appearance-yt-dl:hover{opacity:1}
.appearance-yt-dl svg{width:22px;height:22px;fill:none;stroke:#fff;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.appearance-yt-dl .ld-l{font:600 13px/1 Roboto,Arial,sans-serif;letter-spacing:.2px;color:#fff}
.appearance-yt-dl::after{content:"";position:absolute;left:12px;right:12px;bottom:6px;height:2px;border-radius:2px;background:linear-gradient(90deg,#34d399,#22d3ee,#6366f1);opacity:.9}
.appearance-yt-dl.busy::before{content:"";position:absolute;top:9px;right:7px;width:7px;height:7px;border-radius:50%;background:#34d399;box-shadow:0 0 8px #34d399}
.appearance-yt-dl.busy.rec::before{background:#ef4444;box-shadow:0 0 8px #ef4444}
.ytp-small-mode .appearance-yt-dl .ld-l{display:none}
.ytp-small-mode .appearance-yt-dl{padding:0 8px!important}`;
    (document.head || document.documentElement).appendChild(s);
  }
  // After Elevix is updated or reloaded, the copy running in an already-open page is cut off from the
  // extension. A freshly injected copy takes the YouTube button over, unless that copy is still downloading
  // or recording (its button is marked busy) — that keeps going, and its button with it, until it's done.
  // A cut-off copy takes its own button and panel away once it has nothing running or on screen.
  let myYTBtn = null, retired = false;
  const ctxOk = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; } };
  const hadCtx = ctxOk();
  function retireIfCutOff() {
    if (retired || !hadCtx || D.job || D.hidden || (el.panel && !el.panel.hidden) || ctxOk()) return retired;
    retired = true;
    if (myYTBtn) myYTBtn.remove();
    if (host) host.remove();
    return true;
  }
  function ensureYTButton() {
    if (!isYT || retireIfCutOff()) return;
    const existing = document.getElementById('appearance-yt-dl');
    if (!prefs.enabled) { if (existing) existing.remove(); return; }
    const bar = document.querySelector('.ytp-right-controls-left') || document.querySelector('.ytp-right-controls');
    if (!bar) return;
    if (existing && existing !== myYTBtn && existing.classList.contains('busy')) return; // a cut-off copy's download
    const clip = document.getElementById('appearance-yt-clip');
    if (existing && existing === myYTBtn && existing.parentElement === bar && (!clip || clip.nextElementSibling === existing || clip.parentElement !== bar)) return;
    if (existing) existing.remove();
    injectYTStyle();
    const b = document.createElement('button');
    b.id = 'appearance-yt-dl';
    b.className = 'ytp-button appearance-yt-dl';
    b.title = 'Download this video (Elevix)';
    b.setAttribute('aria-label', 'Download this video');
    setHTML(b, I.dl + '<span class="ld-l">Download</span>');
    b.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); open(mainVideo()); });
    ['mousedown', 'dblclick', 'pointerdown'].forEach((t) => b.addEventListener(t, (e) => e.stopPropagation()));
    if (clip && clip.parentElement === bar) clip.after(b);
    else {
      const anchor = bar.querySelector('.ytp-subtitles-button, .ytp-settings-button');
      if (anchor && anchor.parentElement === bar) bar.insertBefore(b, anchor); else bar.prepend(b);
    }
    myYTBtn = b;
    markYT();
  }
  function markYT() {
    const b = isYT && document.getElementById('appearance-yt-dl');
    if (!b) return;
    const ph = D.st && D.job ? D.st.phase : '';
    b.classList.toggle('busy', !!D.job);
    b.classList.toggle('rec', ph === 'live');
  }
  if (isYT) {
    setInterval(ensureYTButton, 1500);
    document.addEventListener('yt-navigate-finish', () => setTimeout(ensureYTButton, 300));
  }

  /* -------------------------------------------------------------- panel */

  function showPanel() {
    ensureHost();
    el.panel.hidden = false;
    el.pill.hidden = true;
    D.hidden = false;
    el.close.title = D.job ? 'Hide — it keeps going' : 'Close';
  }
  function hidePanel() {
    if (!el.panel) return;
    el.panel.hidden = true;
    D.hidden = true;
    renderPill();
  }
  function closePanel() {
    if (D.job) return hidePanel(); // never lose a running download by closing
    el.panel.hidden = true;
    el.pill.hidden = true;
    D.hidden = false;
    D.view = '';
    D.info = null;
    D.st = null;
    // the saved file's link stays a minute (Chrome may still be writing it), then is let go
    const u = D.url;
    if (u) setTimeout(() => { if (D.url === u && D.view !== 'done') { URL.revokeObjectURL(u); D.url = ''; D.blob = null; } }, 60000);
  }

  function msg(title, text, act, alt) {
    el.msgT.textContent = title;
    el.msgS.textContent = text;
    el.msgAct.hidden = !act; el.msgAlt.hidden = !alt;
    if (act) el.msgAct.textContent = act[0];
    if (alt) el.msgAlt.textContent = alt[0];
    D.msgAct = act && act[1]; D.msgAlt = alt && alt[1];
    setView('msg');
    if (D.hidden) renderPill();
  }

  async function open(v) {
    ensureHost();
    if (D.job) { showPanel(); return; }                                  // a download is running: show it
    if (D.view && D.view !== 'load' && D.hidden) { showPanel(); return; } // bring back what was hidden
    if (D.view === 'pick' && D.v === v && !el.panel.hidden) return;       // already choosing for this video
    if (!v) { showPanel(); return msg('No video here', 'Open a page with a video, then press Download.', null, ['Close', closePanel]); }
    D.v = v;
    D.title = '';
    el.hdT.textContent = 'Download';
    el.hdS.textContent = pageTitle();
    setView('load');
    showPanel();
    const lc = LC();
    if (!lc) return msg('Downloads aren’t ready', 'Refresh the page once, then try again.', ['Refresh page', () => location.reload()], ['Close', closePanel]);
    let info;
    try { info = await lc.dl.info(v); } catch (e) { info = { kind: 'none', reason: 'error' }; }
    if (D.v !== v || D.view !== 'load') return;
    D.info = info;
    D.live = !!info.live;
    if (info.kind === 'drm') return msg('This video is protected', 'Its site locks it with DRM, so it can’t be downloaded.', null, ['Close', closePanel]);
    if (info.kind === 'none') {
      if (info.reason === 'reload') return msg('Refresh once to turn on downloads', 'Elevix was installed or updated after this page opened, so it hasn’t seen this video yet. Refresh, press play, then Download.', ['Refresh page', () => location.reload()], ['Close', closePanel]);
      if (info.reason === 'blocked') return msg('This player keeps its video to itself', 'It plays the video in a way Elevix can’t read, so it can’t be downloaded here.', null, ['Close', closePanel]);
      return msg('Nothing to download yet', 'Press play for a moment so the player starts loading, then try again.', ['Try again', () => { D.view = ''; open(v); }], ['Close', closePanel]);
    }
    if (!info.qualities || !info.qualities.length) return msg('Nothing to download yet', 'Press play for a moment, then try again.', null, ['Close', closePanel]);
    renderPick();
  }

  /* --- choosing */

  function badge(label) {
    const h = parseInt(label, 10);
    if (h >= 2160) return '<span class="tg k4">4K</span>';
    if (h >= 1440) return '<span class="tg k4">2K</span>';
    if (h >= 720) return '<span class="tg">HD</span>';
    return '';
  }
  function stopRule() {
    if (D.stop === 'after') return { mode: 'after', secs: D.after };
    if (D.stop === 'edge') return { mode: 'edge' };
    return { mode: 'end' };
  }
  function stopChips(target, running) {
    const s = D.from === 'now' && !running ? null : 1;
    const after = `<select id="${target.id}Sel" title="How long to record">${AFTER.map(([v, l]) => `<option value="${v}"${v === D.after ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    setHTML(target, [
      `<button class="chip${D.stop === 'end' ? ' on' : ''}" data-stop="end" title="Keep recording until the stream ends (or you press Stop)">When the stream ends</button>`,
      `<button class="chip${D.stop === 'edge' ? ' on' : ''}" data-stop="edge" title="Save up to the moment you pressed Start, then stop"${s ? '' : ' disabled'}>At the live point</button>`,
      `<button class="chip${D.stop === 'after' ? ' on' : ''}" data-stop="after">After ${after}</button>`
    ].join(''));
  }
  function renderPick() {
    const info = D.info;
    if (!info.qualities.some((x) => x.id === D.q)) {
      const on = info.qualities.find((x) => x.on);
      D.q = (on || info.qualities[0]).id;
    }
    setHTML(el.qLab, info.live ? 'Quality <span class="lv"><i></i>LIVE</span>' : 'Quality');
    setHTML(el.qlist, info.qualities.map((x) => `
      <button class="q${x.id === D.q ? ' on' : ''}" data-id="${esc(x.id)}">
        <span class="rd"></span>
        <span class="ql"><b>${esc(x.label)} ${x.kind === 'audio' ? '' : badge(x.label)}</b><small>${esc(x.sub || '')}</small></span>
        <span class="est">${x.est ? '≈ ' + fmtB(x.est) : x.rate ? '≈ ' + fmtB(x.rate * 3600) + ' / hour' : ''}</span>
      </button>`).join(''));
    el.liveOpts.hidden = !info.live;
    if (info.live) {
      if (!info.starts.some((x) => x.id === D.from)) D.from = (info.starts.find((x) => x.id === 'dvr') || info.starts.find((x) => x.id === 'kept') || info.starts[0]).id;
      if (D.from === 'now' && D.stop === 'edge') D.stop = 'end';
      setHTML(el.starts, info.starts.map((x) => `<button class="chip${x.id === D.from ? ' on' : ''}" data-from="${x.id}" title="${x.id === 'dvr' ? 'As far back as this stream can be rewound' : x.id === 'kept' ? 'Everything since you opened this page' : 'From this moment on'}">${esc(x.label)}${x.ago ? ` <small>${ago(x.ago)}</small>` : ''}</button>`).join(''));
      stopChips(el.stops, false);
    }
    const q = info.qualities.find((x) => x.id === D.q);
    let note;
    if (info.kind === 'file') note = 'Chrome saves the file directly.';
    else if (info.live && info.tw) note = D.from === 'now' ? 'Records in the background from Twitch’s saved copy of the stream — keep watching, pause or switch quality as you like.'
      : D.from === 'kept' ? 'Fetches it from when you opened this page, from Twitch’s saved copy, then keeps recording live — all in the background.'
      : 'Fetches the stream from its start (Twitch’s saved copy) at full speed, then keeps recording live. Your player isn’t touched.';
    else if (info.live && info.bg) note = D.from === 'now' ? 'Records in the background — keep watching, pause or rewind as you like.'
      : 'Fetches the stream from its start in the background, then keeps recording live. Your player isn’t touched.';
    else if (info.live) note = D.from === 'now' ? 'Records while you watch. Hide this panel any time.'
      : D.from === 'dvr' ? 'Fetches the earlier part at full speed, then keeps recording live.'
      : 'Saves what’s been kept since you opened it, then keeps recording live.';
    else if (info.bg) note = `${fmtT(info.dur)} long · downloads in the background, many times faster than playing it — keep watching.`;
    else note = `${fmtT(info.dur)} long · the player is used to fetch it, then goes back to where you were.`;
    if (q && q.kind === 'tx') note += ' Re-encoding takes a little longer.';
    if (info.live && info.noStart) note += info.noStart === 'nodvr' ? ' “Stream start” isn’t offered: the streamer turned off rewinding for this stream, so YouTube can’t go back further.'
      : info.noStart === 'novod' ? ' “Stream start” isn’t offered: this channel doesn’t save its broadcasts, so Twitch can’t go back further.'
      : info.noStart === 'restricted' ? ' “Stream start” isn’t offered: this channel keeps its saved broadcasts for subscribers only.'
      : info.noStart === 'offline' ? '' : ' “Stream start” isn’t offered: Twitch didn’t answer — reopen this panel to try again.';
    el.pickNote.textContent = note;
    el.go.textContent = info.live ? 'Start recording' : 'Download';
    el.go.classList.toggle('rec', !!info.live);
    setView('pick');
  }

  /* --- running */

  function nameFor(s, extra) {
    const q = D.qObj || {};
    const ext = q.kind === 'audio' ? 'm4a' : 'mp4';
    if (D.live) {
      const d = new Date(D.startedAt);
      const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
      return `${safeName()} [live ${stamp}, ${fmtLen(s.dur)}]${extra || ''}.${ext}`;
    }
    return `${safeName()} [${q.kind === 'audio' ? 'audio' : (s.label || q.label || 'video')}]${s.partial ? ' (part)' : ''}${extra || ''}.${ext}`;
  }
  function anchorSave(url, name) {
    const a = document.createElement('a');
    a.href = url; a.download = name; a.rel = 'noopener'; a.style.display = 'none';
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
  }
  function saveBlob(blob, name) {
    if (D.url) URL.revokeObjectURL(D.url);
    D.blob = blob; D.url = URL.createObjectURL(blob); D.name = name;
    anchorSave(D.url, name);
  }
  function notify(title, message) {
    if (!document.hidden) return;
    try { chrome.runtime.sendMessage({ target: 'background', type: 'notify', title, message }); } catch (e) { /* ignore */ }
  }

  function go() {
    const info = D.info, q = info && info.qualities.find((x) => x.id === D.q);
    if (!q) return;
    if (q.kind === 'file') return saveFile(q);
    const lc = LC();
    if (!lc) return;
    D.qObj = q;
    D.title = pageTitle();
    D.startedAt = Date.now();
    D.cancelArm = 0;
    el.cancel.textContent = 'Cancel';
    el.cancel.classList.remove('danger');
    D.job = lc.dl.start(D.v, { quality: q, live: info.live, from: D.from, stop: stopRule(), onUpdate });
    el.close.title = 'Hide — it keeps going';
    setView('run');
    onUpdate(D.job.state);
  }

  function onUpdate(s) {
    D.st = s;
    if (s.phase === 'done') return finished(s);
    if (s.phase === 'error') return failed(s);
    if (s.phase === 'cancelled') return;
    if (D.view === 'run') renderRun(s);
    renderPill();
    markYT();
  }

  function stat(label, value) { return `<div><small>${label}</small><b>${value}</b></div>`; }
  function renderRun(s) {
    const live = s.live, ph = s.phase;
    let title = '', sub = '', pct = '', dot = '', bar = 'p';
    const q = D.qObj || {};
    if (ph === 'prep') { title = 'Getting ready…'; sub = s.note || 'Setting up the player'; dot = 'wait'; bar = 'indet'; }
    else if (ph === 'fetch') { title = 'Downloading…'; sub = s.note || (s.bg ? 'In the background — keep watching' : 'Fetching it from the player at full speed'); pct = Math.floor((s.p || 0) * 100) + '%'; }
    else if (ph === 'catchup') { title = 'Catching up to live…'; sub = s.note || (s.bg ? 'Fetching the earlier part in the background' : 'Fetching the earlier part at full speed'); pct = Math.floor((s.p || 0) * 100) + '%'; }
    else if (ph === 'live') { title = 'Recording live'; sub = s.stop.mode === 'after' ? `Stops after ${fmtT(s.stop.secs)}` : s.stop.mode === 'edge' ? 'Stops at the live point you started at' : 'Stops when the stream ends — or press Stop'; pct = fmtT(s.dur); dot = 'rec'; bar = 'live'; }
    else if (ph === 'finishing') { title = 'Finishing the file…'; sub = s.note || 'Almost done'; dot = 'wait'; bar = 'indet'; }
    el.runT.textContent = title;
    el.runS.textContent = sub;
    el.runPct.textContent = pct;
    el.runPct.classList.toggle('rec', ph === 'live');
    el.dot.className = 'dot' + (dot ? ' ' + dot : '');
    el.runBar.className = 'pbar' + (bar === 'p' ? '' : ' ' + bar);
    if (bar === 'p') el.runFill.style.width = ((s.p || 0) * 100).toFixed(1) + '%';
    const label = q.kind === 'audio' ? 'Audio' : s.label || q.label || '—';
    const cells = [stat('Saved', fmtB(s.bytes)), stat('Length', fmtT(s.dur))];
    if (ph === 'fetch') cells.push(stat('Speed', s.speed > 0 ? `${s.speed >= 10 ? Math.round(s.speed) : s.speed.toFixed(1)}×` : '—'), stat('Time left', s.eta != null && isFinite(s.eta) ? fmtT(s.eta) : '—'));
    else if (ph === 'catchup') cells.push(stat('Behind live', ago(s.behind)), stat('Time left', s.eta != null && isFinite(s.eta) ? fmtT(s.eta) : '—'));
    else if (live) cells.push(stat('Quality', esc(label)), stat('Started', new Date(D.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
    else cells.push(stat('Quality', esc(label)), stat('Speed', '—'));
    setHTML(el.stats, cells.join(''));
    el.runStops.hidden = !(live && (ph === 'live' || ph === 'catchup'));
    if (!el.runStops.hidden && el.stops2.dataset.k !== D.stop + D.after) { stopChips(el.stops2, true); el.stops2.dataset.k = D.stop + D.after; }
    el.runWarn.hidden = !s.warn;
    el.runWarn.textContent = s.warn || '';
    el.part.hidden = !live || ph === 'prep' || ph === 'finishing' || !(s.bytes > 0);
    el.stop.hidden = ph === 'prep' || ph === 'finishing' || !(s.bytes > 0);
    el.stop.textContent = live ? 'Stop & save' : 'Stop & save part';
    el.stop.classList.toggle('rec', live);
    el.cancel.disabled = ph === 'finishing';
    el.runNote.textContent = Date.now() - D.partAt < 6000 ? D.partNote : s.skipped || (s.gaps > 1 ? `Skipped ${fmtT(s.gaps)} the stream didn’t send.` : '');
  }

  function renderPill() {
    if (!el.pill) return;
    const show = D.hidden && !!D.view;
    el.pill.hidden = !show;
    if (!show) return;
    const s = D.st, m = el.pillM;
    let text = 'Download', cls = '';
    m.style.removeProperty('--p');
    setHTML(m, '');
    if (D.job && s) {
      if (s.phase === 'prep') text = 'Getting ready…';
      else if (s.phase === 'fetch' || s.phase === 'catchup') { cls = 'ring'; m.style.setProperty('--p', ((s.p || 0) * 100).toFixed(1) + '%'); text = `${s.phase === 'catchup' ? 'Catching up ' : ''}${Math.floor((s.p || 0) * 100)}% · ${fmtB(s.bytes)}`; }
      else if (s.phase === 'live') { cls = 'rec'; text = `REC ${fmtT(s.dur)} · ${fmtB(s.bytes)}`; }
      else if (s.phase === 'finishing') text = 'Finishing…';
    } else if (D.view === 'done') { cls = 'ok'; setHTML(m, I.ok); text = 'Saved'; }
    else if (D.view === 'msg') { cls = 'bad'; m.textContent = '!'; text = el.msgT.textContent || 'Download'; }
    else setHTML(m, I.dl);
    m.className = 'pm' + (cls ? ' ' + cls : '');
    el.pillT.textContent = text;
  }

  function finished(s) {
    D.job = null;
    const name = nameFor(s);
    saveBlob(s.result, name);
    el.doneT.textContent = s.partial ? 'Saved what was downloaded' : D.live ? 'Recording saved' : 'Saved to your Downloads';
    el.doneS.textContent = name;
    const q = D.qObj || {};
    setHTML(el.doneMeta, [fmtB(s.result.size), fmtT(s.dur), q.kind === 'audio' ? 'M4A · audio' : 'MP4 · ' + esc(s.label || q.label || '')].map((x) => `<span>${x}</span>`).join(''));
    el.doneNote.textContent = s.nav ? 'You opened another video, so it stopped there.' : s.ended ? 'The stream ended.' : s.partial ? 'Stopped before the end.' : s.skipped || '';
    el.again.hidden = false;
    el.close.title = 'Close';
    setView('done');
    renderPill();
    markYT();
    notify(D.live ? 'Recording saved' : 'Download finished', `${fmtB(s.result.size)} · ${fmtT(s.dur)} — saved to your Downloads`);
  }
  function failed(s) {
    D.job = null;
    el.close.title = 'Close';
    const keep = s.result && s.result.size > 0;
    msg('The download stopped', s.error || 'Something went wrong.', keep ? ['Save what was downloaded', () => {
      const name = nameFor({ ...s, partial: true });
      saveBlob(s.result, name);
      el.doneT.textContent = 'Saved what was downloaded';
      el.doneS.textContent = name;
      setHTML(el.doneMeta, `<span>${fmtB(s.result.size)}</span><span>${fmtT(s.dur)}</span>`);
      el.doneNote.textContent = '';
      setView('done');
    }] : null, ['Close', closePanel]);
    markYT();
    notify('Download stopped', s.error || '');
  }

  // A plain video file: Chrome downloads it itself (blob: files are copied here).
  async function saveFile(q) {
    const ext = ((/\.(mp4|webm|mov|m4v|mkv|ogv|ogg)(?:$|[?#])/i.exec(q.url) || [])[1] || (/webm/.test(q.sub) ? 'webm' : 'mp4')).toLowerCase();
    const name = `${safeName()} [${q.label}].${ext}`;
    D.qObj = q;
    setView('load');
    try {
      if (q.url.startsWith('blob:')) {
        const r = await fetch(q.url);
        if (!r.ok) throw new Error('read');
        saveBlob(await r.blob(), name);
      } else {
        const r = await chrome.runtime.sendMessage({ target: 'background', type: 'download-url', url: q.url, filename: name });
        if (!r || !r.ok) throw new Error((r && r.error) || 'Chrome refused the download.');
      }
      el.doneT.textContent = q.url.startsWith('blob:') ? 'Saved to your Downloads' : 'Chrome is saving it';
      el.doneS.textContent = name;
      setHTML(el.doneMeta, `<span>${esc(q.label)}</span><span>${ext.toUpperCase()}</span>`);
      el.doneNote.textContent = q.url.startsWith('blob:') ? '' : 'Watch its progress in Chrome’s downloads.';
      el.again.hidden = !q.url.startsWith('blob:');
      setView('done');
    } catch (e) {
      msg('Couldn’t save this file', e && e.message && e.message !== 'read' ? e.message : 'The site didn’t let its video file be read.', null, ['Close', closePanel]);
    }
  }

  /* ----------------------------------------------------------- wiring */

  function bind() {
    el.fab.addEventListener('click', () => { hideFab(); open(hoverVideo || mainVideo()); });
    el.pill.addEventListener('click', showPanel);
    el.hide.addEventListener('click', hidePanel);
    el.close.addEventListener('click', closePanel);
    el.qlist.addEventListener('click', (e) => {
      const b = e.target.closest('.q');
      if (!b) return;
      D.q = b.dataset.id;
      renderPick();
    });
    el.starts.addEventListener('click', (e) => {
      const b = e.target.closest('[data-from]');
      if (!b) return;
      D.from = b.dataset.from;
      renderPick();
    });
    const onStops = (running) => (e) => {
      if (e.target.tagName === 'SELECT') return;
      const b = e.target.closest('[data-stop]');
      if (!b || b.disabled) return;
      D.stop = b.dataset.stop;
      if (running) { if (D.job) D.job.setStop(stopRule()); stopChips(el.stops2, true); el.stops2.dataset.k = D.stop + D.after; }
      else renderPick();
    };
    const onSel = (running) => (e) => {
      if (e.target.tagName !== 'SELECT') return;
      D.after = +e.target.value;
      D.stop = 'after';
      if (running) { if (D.job) D.job.setStop(stopRule()); stopChips(el.stops2, true); el.stops2.dataset.k = D.stop + D.after; }
      else renderPick();
    };
    el.stops.addEventListener('click', onStops(false));
    el.stops.addEventListener('change', onSel(false));
    el.stops2.addEventListener('click', onStops(true));
    el.stops2.addEventListener('change', onSel(true));
    el.go.addEventListener('click', go);
    el.stop.addEventListener('click', () => { if (D.job) D.job.stop(); });
    el.part.addEventListener('click', async () => {
      if (!D.job) return;
      const b = await D.job.snapshot(); // (from a background download it comes over from the hidden page)
      if (!b) return;
      const url = URL.createObjectURL(b);
      anchorSave(url, nameFor(D.st || { dur: 0 }, ' (so far)'));
      setTimeout(() => URL.revokeObjectURL(url), 120000);
      D.partNote = `Saved a copy of the first ${fmtT((D.st && D.st.dur) || 0)}. Still recording.`;
      D.partAt = Date.now();
      el.runNote.textContent = D.partNote;
    });
    el.cancel.addEventListener('click', () => {
      if (!D.job) return;
      const s = D.st || {};
      // a recording that's been going a while asks once more before it's thrown away
      if ((s.dur > 60 || s.bytes > 50e6) && Date.now() - D.cancelArm > 3500) {
        D.cancelArm = Date.now();
        el.cancel.textContent = 'Discard it?';
        el.cancel.classList.add('danger');
        setTimeout(() => { if (Date.now() - D.cancelArm >= 3400) { el.cancel.textContent = 'Cancel'; el.cancel.classList.remove('danger'); } }, 3500);
        return;
      }
      D.job.cancel();
      D.job = null;
      markYT();
      el.cancel.textContent = 'Cancel';
      el.cancel.classList.remove('danger');
      if (D.info) renderPick(); else closePanel();
    });
    el.again.addEventListener('click', () => { if (D.url) anchorSave(D.url, D.name); });
    el.doneClose.addEventListener('click', () => { el.again.hidden = false; closePanel(); });
    el.msgAct.addEventListener('click', () => { if (D.msgAct) D.msgAct(); });
    el.msgAlt.addEventListener('click', () => { if (D.msgAlt) D.msgAlt(); });
  }

  // Keys typed in the panel stay in the panel (YouTube's k / f / m shortcuts etc.).
  ['keydown', 'keyup', 'keypress'].forEach((type) => window.addEventListener(type, (e) => {
    if (!host || !e.composedPath().includes(host)) return;
    e.stopPropagation();
    if (type === 'keydown' && e.key === 'Escape') { e.preventDefault(); if (D.view) hidePanel(); }
  }, true));

  // Leaving the page would lose a download in progress.
  addEventListener('beforeunload', (e) => { if (D.job) { e.preventDefault(); e.returnValue = ''; } });

  // The clip editor asks for this while a download is using the player.
  window.__elevixDL = { show() { if (D.view) showPanel(); } };

  function syncPrefs() {
    if (!prefs.enabled) hideFab();
    ensureYTButton();
  }
  try {
    chrome.storage.local.get(['dlPrefs', 'clipPrefs']).then((r) => {
      prefs = { ...prefs, ...(r.dlPrefs || {}) };
      clipOn = !r.clipPrefs || r.clipPrefs.enabled !== false;
      syncPrefs();
    });
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local') return;
      if (ch.dlPrefs) { prefs = { ...prefs, ...(ch.dlPrefs.newValue || {}) }; syncPrefs(); }
      if (ch.clipPrefs) clipOn = !ch.clipPrefs.newValue || ch.clipPrefs.newValue.enabled !== false;
    });
    chrome.runtime.onMessage.addListener((m, _s, send) => {
      if (!m) return false;
      if (m.type === 'dl:open') { const v = mainVideo(); open(v); send({ ok: !!v }); }
      else if (m.type === 'dl:status') send({ busy: !!D.job, phase: D.st ? D.st.phase : '', enabled: prefs.enabled });
      return false;
    });
  } catch (e) { /* extension context invalidated after an update – harmless */ }
})();
