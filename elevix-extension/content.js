/* Elevix – theme engine (Dark / Extra Dark / Warm). Runs in the top frame of every page. */
(() => {
  'use strict';
  if (window.top !== window) return;
  if (window.__elevixTheme) return;
  window.__elevixTheme = true;

  const STYLE_ID = 'elevix-theme-style';
  const WARM_ID = 'elevix-warm-overlay';
  const BG_ATTR = 'data-elevix-bg';

  const DEFAULTS = {
    mode: 'off', // off | dark | xdark | warm
    skipDark: true,
    disabledSites: [],
    params: {
      dark: { b: 100, c: 82 },   // brightness %, contrast %
      xdark: { b: 92, c: 100 },
      warm: { w: 55, dim: 0 }    // warmth 0-100, dim 0-60
    }
  };

  const host = location.hostname || location.protocol;
  let cfg = clone(DEFAULTS);
  let pageDark = false;
  let state = 'off'; // off | dark | xdark | warm | skipped

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function mergeCfg(saved) {
    const out = clone(DEFAULTS);
    if (!saved || typeof saved !== 'object') return out;
    if (typeof saved.mode === 'string') out.mode = saved.mode;
    if (typeof saved.skipDark === 'boolean') out.skipDark = saved.skipDark;
    if (Array.isArray(saved.disabledSites)) out.disabledSites = saved.disabledSites;
    if (saved.params) for (const m of Object.keys(out.params)) Object.assign(out.params[m], saved.params[m] || {});
    return out;
  }

  function effectiveMode() {
    return cfg.disabledSites.includes(host) ? 'off' : cfg.mode;
  }

  /* ---------------------------------------------------------------- Dark */

  function needsWhiteRoot() {
    // If neither <html> nor <body> paints a background the canvas is white and must be inverted too.
    if (!document.body) return true;
    const clear = (el) => {
      const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g);
      return !m || (m.length > 3 && parseFloat(m[3]) === 0) || getComputedStyle(el).backgroundColor === 'transparent';
    };
    return clear(document.documentElement) && clear(document.body);
  }

  function darkCss(mode) {
    const p = cfg.params[mode];
    const B = Math.max(0.3, p.b / 100);
    const C = Math.max(0.3, p.c / 100);
    const page = `invert(1) hue-rotate(180deg) brightness(${B}) contrast(${C})`;
    // Exact inverse so photos / video keep their natural look.
    const media = `contrast(${(1 / C).toFixed(4)}) brightness(${(1 / B).toFixed(4)}) hue-rotate(180deg) invert(1)`;
    return `
html{filter:${page} !important;${needsWhiteRoot() ? 'background-color:#fff !important;' : ''}}
img,video,canvas,embed,object,
iframe[src*="youtube.com"],iframe[src*="youtube-nocookie.com"],iframe[src*="vimeo.com"],
iframe[src*="twitch.tv"],iframe[src*="dailymotion.com"],iframe[src*="google.com/maps"],
#elevix-clip-host,.html5-video-player,.video-js,.jwplayer,.plyr,
[${BG_ATTR}]{filter:${media} !important;}
[${BG_ATTR}] img,[${BG_ATTR}] video,[${BG_ATTR}] canvas,[${BG_ATTR}] embed,[${BG_ATTR}] object,
.html5-video-player video,.html5-video-player canvas,.html5-video-player img,
.video-js video,.video-js canvas,.video-js img,.jwplayer video,.jwplayer canvas,.plyr video,.plyr canvas,
[${BG_ATTR}] [${BG_ATTR}],picture img,video img{filter:none !important;}
`;
  }

  function setStyle(css) {
    let el = document.getElementById(STYLE_ID);
    if (!css) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('style'); el.id = STYLE_ID; }
    if (el.textContent !== css) el.textContent = css;
    if (!el.isConnected) document.documentElement.appendChild(el);
  }

  /* ---------------------------------------------------------------- Warm */

  function kelvinToRgb(k) {
    const t = k / 100;
    const clamp = (v) => Math.max(0, Math.min(255, v));
    const r = 255;
    const g = clamp(99.4708025861 * Math.log(t) - 161.1195681661);
    const b = t >= 66 ? 255 : t <= 19 ? 0 : clamp(138.5177312231 * Math.log(t - 10) - 305.0447927307);
    return [r, g, b];
  }

  function setWarm(on) {
    let el = document.getElementById(WARM_ID);
    if (!on) { if (el) el.remove(); return; }
    const { w, dim } = cfg.params.warm;
    const kelvin = 6500 - (w / 100) * (6500 - 1800);
    const [r, g, b] = kelvinToRgb(kelvin);
    const d = 1 - (dim / 100) * 0.7;
    const color = `rgb(${Math.round(r * d)},${Math.round(g * d)},${Math.round(b * d)})`;
    const fresh = !el;
    if (!el) {
      el = document.createElement('div');
      el.id = WARM_ID;
    }
    el.style.cssText =
      'position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;' +
      'mix-blend-mode:multiply!important;margin:0!important;padding:0!important;border:0!important;' +
      'transition:opacity .45s ease,background-color .2s ease!important;' +
      `background-color:${color}!important;opacity:${fresh ? 0 : 1}!important;`;
    if (!el.isConnected) document.documentElement.appendChild(el);
    if (fresh) requestAnimationFrame(() => requestAnimationFrame(() => {
      if (el.isConnected) el.style.setProperty('opacity', '1', 'important');
    }));
  }

  /* ----------------------------------------- Background-image restoration */

  let scanObs = null;
  let queue = [];
  let scanScheduled = false;
  const idle = window.requestIdleCallback
    ? (fn) => window.requestIdleCallback(fn, { timeout: 800 })
    : (fn) => setTimeout(() => fn({ timeRemaining: () => 8 }), 40);

  function enqueue(root) {
    if (queue.length > 40000) return;
    queue.push(root);
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < all.length; i++) queue.push(all[i]);
    schedule();
  }

  function schedule() {
    if (scanScheduled || !queue.length) return;
    scanScheduled = true;
    idle(process);
  }

  function process(deadline) {
    scanScheduled = false;
    let n = 0;
    while (queue.length && (n++ % 40 !== 39 || deadline.timeRemaining() > 2)) {
      checkEl(queue.pop());
    }
    schedule();
  }

  const SKIP_TAGS = new Set(['IMG', 'VIDEO', 'CANVAS', 'SCRIPT', 'STYLE', 'HEAD', 'META', 'LINK', 'NOSCRIPT', 'HTML', 'BODY', 'SVG', 'PATH', 'BR']);

  function checkEl(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return;
    if (SKIP_TAGS.has(el.tagName.toUpperCase()) || el.hasAttribute(BG_ATTR)) return;
    const bi = getComputedStyle(el).backgroundImage;
    if (!bi || bi.indexOf('url(') === -1) return;
    const r = el.getBoundingClientRect();
    if (r.width < 120 || r.height < 80) return; // small sprites / icons are better inverted
    el.setAttribute(BG_ATTR, '');
  }

  function startBgScan() {
    if (scanObs) return;
    scanObs = new MutationObserver((muts) => {
      for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) enqueue(n);
    });
    scanObs.observe(document.documentElement, { childList: true, subtree: true });
    enqueue(document.documentElement);
  }

  function stopBgScan() {
    if (!scanObs) return;
    scanObs.disconnect();
    scanObs = null;
    queue = [];
    document.querySelectorAll('[' + BG_ATTR + ']').forEach((e) => e.removeAttribute(BG_ATTR));
  }

  /* ------------------------------------------------ Already-dark detection */

  function parseColor(str) {
    if (!str) return null;
    let m = str.match(/^rgba?\(([^)]+)\)$/);
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
      return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
    }
    m = str.match(/^color\(srgb\s+([^)]+)\)$/);
    if (m) {
      const p = m[1].split(/[\s/]+/).filter(Boolean).map(parseFloat);
      return { r: p[0] * 255, g: p[1] * 255, b: p[2] * 255, a: p.length > 3 ? p[3] : 1 };
    }
    return null;
  }

  function luminance(c) {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  }

  function bgAt(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el) {
      const c = parseColor(getComputedStyle(el).backgroundColor);
      if (c && c.a > 0.6) return c;
      el = el.parentElement;
    }
    return null;
  }

  function isPageDark() {
    const w = innerWidth, h = innerHeight;
    const pts = [[0.5, 0.5], [0.12, 0.5], [0.88, 0.5], [0.5, 0.15], [0.5, 0.85]];
    let valid = 0, dark = 0;
    for (const [fx, fy] of pts) {
      const c = bgAt(Math.round(w * fx), Math.round(h * fy));
      if (c) { valid++; if (luminance(c) < 0.18) dark++; }
    }
    if (!valid) {
      const cs = getComputedStyle(document.documentElement).colorScheme || '';
      return /^dark\b/.test(cs) && !/light/.test(cs);
    }
    return dark > valid / 2;
  }

  let detectTimer = 0;
  function scheduleDetect(delay) {
    clearTimeout(detectTimer);
    detectTimer = setTimeout(detect, delay || 0);
  }

  function detect() {
    const m = effectiveMode();
    if (m !== 'dark' && m !== 'xdark') return;
    if (!document.body) { scheduleDetect(150); return; }
    let d = false;
    try { d = isPageDark(); } catch (e) { d = false; }
    if (d !== pageDark) { pageDark = d; render(); }
  }

  /* --------------------------------------------------------------- Render */

  function render() {
    const mode = effectiveMode();
    if (mode === 'dark' || mode === 'xdark') {
      setWarm(false);
      if (cfg.skipDark && pageDark) {
        setStyle(null);
        stopBgScan();
        state = 'skipped';
      } else {
        setStyle(darkCss(mode));
        startBgScan();
        state = mode;
      }
    } else if (mode === 'warm') {
      setStyle(null);
      stopBgScan();
      setWarm(true);
      state = 'warm';
    } else {
      setStyle(null);
      stopBgScan();
      setWarm(false);
      state = 'off';
    }
  }

  /* ----------------------------------------------------------------- Wiring */

  try {
    chrome.storage.local.get('appearance').then((r) => {
      cfg = mergeCfg(r.appearance);
      render();
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => { render(); scheduleDetect(0); }, { once: true });
      } else {
        scheduleDetect(0);
      }
      window.addEventListener('load', () => scheduleDetect(100), { once: true });
      setTimeout(() => scheduleDetect(0), 1800);
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.appearance) return;
      cfg = mergeCfg(changes.appearance.newValue);
      render();
      scheduleDetect(60);
    });

    chrome.runtime.onMessage.addListener((msg, _sender, send) => {
      if (msg && msg.type === 'elevix:theme-status') {
        send({ state, mode: cfg.mode, host, disabled: cfg.disabledSites.includes(host), pageDark });
      }
      return false;
    });
  } catch (e) { /* extension context invalidated after an update – harmless */ }

  // Keep our nodes alive if a site wipes <html> children, and react to sites that flip their own theme.
  new MutationObserver(() => {
    if ((state === 'dark' || state === 'xdark') && !document.getElementById(STYLE_ID)) render();
    if (state === 'warm' && !document.getElementById(WARM_ID)) render();
  }).observe(document.documentElement, { childList: true });

  const attrObs = new MutationObserver(() => scheduleDetect(500));
  const attrOpts = { attributes: true, attributeFilter: ['class', 'data-theme', 'data-bs-theme', 'data-color-mode', 'data-mode', 'style'] };
  attrObs.observe(document.documentElement, attrOpts);
  document.addEventListener('DOMContentLoaded', () => { if (document.body) attrObs.observe(document.body, attrOpts); }, { once: true });
  if (document.body) attrObs.observe(document.body, attrOpts);

  try {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => scheduleDetect(600));
  } catch (e) { /* ignore */ }
})();
