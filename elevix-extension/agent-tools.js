
(function (root) {
  'use strict';

  const ok = (obj) => JSON.stringify(obj);
  const fail = (message) => JSON.stringify({ error: message });

  // The agent works on the tab that its side panel belongs to, even while the user looks at another tab
  const ownTab = root.location ? Number(new URLSearchParams(root.location.search).get('tab')) : 0;
  async function activeTab() {
    const [tab] = ownTab ? [await chrome.tabs.get(ownTab).catch(() => null)] : await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) throw new Error('There is no open tab in this window.');
    if (!/^(https?|file):/.test(tab.url || '')) {
      throw new Error(`The open tab (${(tab.url || 'a browser page').slice(0, 60)}) is a browser page. Chrome doesn't let extensions read or theme it. Ask the user to open a normal website.`);
    }
    return tab;
  }

  // Runs INSIDE the web page (chrome.scripting). Measures how bright the page itself is, before Elevix.
  function measurePage() {
    const parse = (s) => {
      const m = (s || '').match(/[\d.]+/g);
      if (!m || m.length < 3 || (m.length > 3 && +m[3] < 0.2)) return null; // transparent
      return m.slice(0, 3).map(Number);
    };
    const luminance = (rgb) => {
      const [r, g, b] = rgb.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const lightness = (Y) => Math.round(Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y); // 0 = black, 100 = white
    const bgAt = (x, y) => {
      let el = document.elementFromPoint(x, y);
      while (el) {
        const c = parse(getComputedStyle(el).backgroundColor);
        if (c) return c;
        el = el.parentElement;
      }
      return [255, 255, 255]; // nothing painted: the browser shows white
    };
    // 9 points spread over the visible page
    const pts = [];
    for (const fx of [0.2, 0.5, 0.8]) for (const fy of [0.2, 0.5, 0.8]) pts.push(luminance(bgAt(innerWidth * fx, innerHeight * fy)));
    const bgY = pts.reduce((a, b) => a + b, 0) / pts.length;
    const textY = luminance(parse(getComputedStyle(document.body || document.documentElement).color) || [0, 0, 0]);
    const contrast = (Math.max(bgY, textY) + 0.05) / (Math.min(bgY, textY) + 0.05);
    const words = ((document.body && document.body.innerText) || '').split(/\s+/).filter(Boolean).length;
    return { bgLightness: lightness(bgY), contrast: Math.round(contrast * 10) / 10, words };
  }

  // Only for YouTube: the clean link of the open video (never the full address of other pages) and where it is now.
  async function openVideo(tab) {
    const u = new URL(tab.url);
    if (!/(^|\.)youtube\.com$/.test(u.hostname)) return {};
    const id = u.searchParams.get('v') || (u.pathname.match(/^\/(?:shorts|live)\/([\w-]{11})/) || [])[1];
    if (!id || !/^[\w-]{11}$/.test(id)) return {};
    let now = null;
    try {
      [{ result: now }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => { const v = document.querySelector('video.html5-main-video'); return v ? Math.floor(v.currentTime) : null; } });
    } catch (e) { /* still loading */ }
    const two = (n) => String(n).padStart(2, '0');
    const clock = (t) => (t >= 3600 ? Math.floor(t / 3600) + ':' + two(Math.floor(t / 60) % 60) : Math.floor(t / 60)) + ':' + two(t % 60);
    return { youtube_video: 'https://www.youtube.com/watch?v=' + id, ...(now === null ? {} : { video_is_at: clock(now) }) };
  }

  async function themeStatus(tabId) {
    try { return await chrome.tabs.sendMessage(tabId, { type: 'elevix:theme-status' }); } catch (e) { return null; }
  }

  const STATE_TEXT = {
    off: 'off (normal page)', dark: 'Dark', xdark: 'Extra Dark', warm: 'Warm',
    skipped: 'not applied: this page is already dark, so Elevix leaves it alone'
  };

  /* ------------------------------------------------------------------------------------------- the tools */

  const TOOLS = [
    {
      name: 'get_page_info',
      description: 'Look at the web page open in the current tab: its title and site, the link and current time of an open YouTube video, how bright the page itself is (0 = black, 100 = white), text contrast, length and reading time, and which Elevix theme is on it right now.',
      parameters: { type: 'object', properties: {}, required: [] },
      async run() {
        const tab = await activeTab();
        let m;
        try {
          [{ result: m }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: measurePage });
        } catch (e) {
          return fail(`Could not read this page (${e.message}). It may still be loading; wait a moment and try again.`);
        }
        const st = await themeStatus(tab.id);
        return ok({
          title: tab.title,
          site: new URL(tab.url).hostname || tab.url,
          ...(await openVideo(tab)),
          page_brightness: m.bgLightness,
          page_looks: m.bgLightness >= 60 ? 'light (bright background)' : m.bgLightness <= 40 ? 'dark (dark background)' : 'medium',
          text_contrast: m.contrast + ':1' + (m.contrast < 4.5 ? ' (low, hard to read)' : ' (fine)'),
          words: m.words,
          reading_minutes: Math.max(1, Math.round(m.words / 220)),
          elevix_theme_now: st ? (STATE_TEXT[st.state] || st.state) : 'unknown (refresh the page once so Elevix can see it)'
        });
      }
    },
    {
      name: 'get_sun_times',
      description: 'Get real sunrise and sunset times for a city today (from Open-Meteo), the local time there now, whether it is dark there now, and minutes until the next sunset and sunrise.',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string', description: 'City name, optionally with the country: "Mumbai" or "Paris, France".' } },
        required: ['city']
      },
      async run({ city }) {
        if (!city || typeof city !== 'string') return fail('Missing "city". Example: {"tool_name": "get_sun_times", "tool_arguments": {"city": "Mumbai"}}');
        const place = await root.ElevixSun.findCity(city);
        const sun = await root.ElevixSun.sunDays(place);
        const now = Date.now();
        const clock = (ms) => root.ElevixSun.clockIn(ms, sun.offsetSec);
        const today = sun.days[0];
        const nextSunset = sun.days.map((d) => d.sunset).find((t) => t > now);
        const nextSunrise = sun.days.map((d) => d.sunrise).find((t) => t > now);
        const dark = sun.isDay === null ? !(now > today.sunrise && now < today.sunset) : !sun.isDay;
        return ok({
          city: [place.name, place.region, place.country].filter(Boolean).join(', '),
          timezone: place.timezone,
          local_time_now: clock(now),
          sunrise_today: clock(today.sunrise),
          sunset_today: clock(today.sunset),
          is_dark_now: dark,
          minutes_until_next_sunset: Math.round((nextSunset - now) / 60000),
          minutes_until_next_sunrise: Math.round((nextSunrise - now) / 60000)
        });
      }
    },
    {
      name: 'calculate',
      description: 'Work out a maths expression exactly. Supports + - * / % ^ and brackets, and sqrt, abs, round(x, digits), floor, ceil, min, max, pow, log, log10, exp, pi. Use it for any arithmetic instead of doing it in your head, for example times in minutes.',
      parameters: {
        type: 'object',
        properties: { expression: { type: 'string', description: 'For example "(17*60+58) - (6*60+51)" or "round(655/60, 1)".' } },
        required: ['expression']
      },
      async run({ expression }) {
        if (typeof expression !== 'string' || !expression.trim()) return fail('Missing "expression". Example: {"tool_name": "calculate", "tool_arguments": {"expression": "2^10 + sqrt(144)"}}');
        try {
          return ok({ expression, result: evaluate(expression) });
        } catch (e) {
          return fail(`Could not calculate "${expression}": ${e.message}. Use only numbers, + - * / % ^, brackets and the listed functions.`);
        }
      }
    },
    {
      name: 'apply_theme',
      description: 'Switch the Elevix theme on all websites now. Modes: off (normal page), dark (soft dark), xdark (extra dark, true black), warm (orange blue-light filter for night reading). Optional fine-tuning: brightness and contrast for dark / xdark; warmth and dimming for warm.',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['off', 'dark', 'xdark', 'warm'], description: 'The theme to switch to.' },
          brightness: { type: 'integer', minimum: 60, maximum: 120, description: 'Optional, dark / xdark only. Percent, 100 = default.' },
          contrast: { type: 'integer', minimum: 70, maximum: 130, description: 'Optional, dark / xdark only. Percent.' },
          warmth: { type: 'integer', minimum: 0, maximum: 100, description: 'Optional, warm only. 0 = none, 100 = most orange. Default 55.' },
          dimming: { type: 'integer', minimum: 0, maximum: 60, description: 'Optional, warm only. Percent darker. Default 0.' }
        },
        required: ['mode']
      },
      async run(args) {
        const mode = String(args.mode || '').toLowerCase().replace(/[\s_-]/g, '');
        const fixed = { extradark: 'xdark', normal: 'off', none: 'off', light: 'off' }[mode] || mode;
        if (!['off', 'dark', 'xdark', 'warm'].includes(fixed)) return fail(`"${args.mode}" is not a theme. Use one of: off, dark, xdark, warm.`);
        const { appearance = {} } = await chrome.storage.local.get('appearance');
        const params = JSON.parse(JSON.stringify(appearance.params || {}));
        const notes = [];
        const set = (m, key, val, lo, hi, label) => {
          if (val === undefined || val === null) return;
          const n = Math.round(Number(val));
          if (!Number.isFinite(n)) { notes.push(`${label} "${val}" is not a number, ignored`); return; }
          const c = Math.min(hi, Math.max(lo, n));
          if (c !== n) notes.push(`${label} ${n} is outside ${lo}-${hi}, used ${c}`);
          params[m] = { ...(params[m] || {}), [key]: c };
        };
        if (fixed === 'dark' || fixed === 'xdark') {
          set(fixed, 'b', args.brightness, 60, 120, 'brightness');
          set(fixed, 'c', args.contrast, 70, 130, 'contrast');
        }
        if (fixed === 'warm') {
          set('warm', 'w', args.warmth, 0, 100, 'warmth');
          set('warm', 'dim', args.dimming, 0, 60, 'dimming');
        }
        await chrome.storage.local.set({ appearance: { ...appearance, params, mode: fixed, ...(fixed === 'off' && appearance.mode && appearance.mode !== 'off' ? { lastMode: appearance.mode } : {}) } });
        // check that the page really changed
        let onThisTab = 'unknown';
        try {
          const tab = await activeTab();
          await new Promise((r) => setTimeout(r, 500));
          const st = await themeStatus(tab.id);
          if (st) onThisTab = STATE_TEXT[st.state] || st.state;
        } catch (e) { onThisTab = 'no normal web page open to check'; }
        return ok({ applied: fixed, applies_to: 'all websites', settings: params[fixed] || 'defaults', now_on_this_tab: onThisTab, notes: notes.length ? notes : undefined });
      }
    },
    {
      name: 'schedule_theme',
      description: 'Make Elevix switch to a theme automatically EVERY DAY at a time: "sunset" or "sunrise" in a city (real times, recalculated each day), or a clock time "HH:MM" (24-hour, the computer\'s time). It keeps working when this panel is closed.',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['off', 'dark', 'xdark', 'warm'], description: 'The theme to switch to.' },
          at: { type: 'string', description: '"sunset", "sunrise", or a 24-hour time like "23:00".' },
          city: { type: 'string', description: 'Needed only for sunset / sunrise. For example "Mumbai".' }
        },
        required: ['mode', 'at']
      },
      async run({ mode, at, city }) {
        mode = String(mode || '').toLowerCase();
        if (!['off', 'dark', 'xdark', 'warm'].includes(mode)) return fail(`"${mode}" is not a theme. Use one of: off, dark, xdark, warm.`);
        at = String(at || '').trim().toLowerCase();
        let place = null;
        if (at === 'sunset' || at === 'sunrise') {
          if (!city) return fail(`To schedule at ${at} I need a city. Example: {"mode": "${mode}", "at": "${at}", "city": "Mumbai"}`);
          place = await root.ElevixSun.findCity(city);
        } else {
          root.ElevixSun.nextClockTime(at); // throws a helpful message if "at" is not HH:MM
        }
        const { schedule: s, replaced } = await root.ElevixSchedule.add(mode, at, place);
        return ok({
          scheduled: root.ElevixSchedule.describe(s),
          id: s.id,
          next_run: new Date(s.next).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + " (this computer's time)",
          replaced_an_identical_schedule: replaced || undefined
        });
      }
    },
    {
      name: 'list_schedules',
      description: 'List the automatic daily theme schedules, with their ids and next run.',
      parameters: { type: 'object', properties: {}, required: [] },
      async run() {
        const all = await root.ElevixSchedule.list();
        if (!all.length) return ok({ schedules: [], note: 'No schedules yet.' });
        return ok({
          schedules: all.map((s) => ({
            id: s.id,
            what: root.ElevixSchedule.describe(s),
            next_run: new Date(s.next).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
          }))
        });
      }
    },
    {
      name: 'cancel_schedule',
      description: 'Delete an automatic theme schedule by its id (from list_schedules), or "all" to delete every schedule.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'The schedule id, or "all".' } },
        required: ['id']
      },
      async run({ id }) {
        if (!id) return fail('Missing "id". Call list_schedules first to see the ids.');
        const gone = await root.ElevixSchedule.remove(String(id));
        if (!gone.length) return fail(`No schedule has the id "${id}". Call list_schedules to see the ids.`);
        return ok({ cancelled: gone.map((s) => root.ElevixSchedule.describe(s)) });
      }
    }
  ];

  /* --------------------------------------------- calculate: a small, safe maths reader (no eval) */

  const FUNCS = {
    sqrt: Math.sqrt, abs: Math.abs, floor: Math.floor, ceil: Math.ceil, exp: Math.exp, log: Math.log, log10: Math.log10,
    min: Math.min, max: Math.max, pow: Math.pow, sin: Math.sin, cos: Math.cos, tan: Math.tan,
    round: (x, d = 0) => { const f = Math.pow(10, d); return Math.round(x * f) / f; }
  };
  const CONSTS = { pi: Math.PI, e: Math.E };

  function evaluate(text) {
    const src = String(text).replace(/math\./gi, '').replace(/\*\*/g, '^').replace(/×/g, '*').replace(/÷/g, '/');
    const tokens = src.match(/\d+\.?\d*(?:e[+-]?\d+)?|\.\d+|[a-z_]\w*|[-+*/%^(),]|\S/gi) || [];
    let i = 0;
    const peek = () => tokens[i];
    const take = (t) => { if (tokens[i] !== t) throw new Error(t ? `expected "${t}"` : 'unexpected end'); i++; };
    const expr = () => {
      let v = term();
      while (peek() === '+' || peek() === '-') v = tokens[i++] === '+' ? v + term() : v - term();
      return v;
    };
    const term = () => {
      let v = unary();
      while (['*', '/', '%'].includes(peek())) {
        const op = tokens[i++], r = unary();
        v = op === '*' ? v * r : op === '/' ? v / r : v % r;
      }
      return v;
    };
    const unary = () => {
      if (peek() === '-') { i++; return -unary(); }
      if (peek() === '+') { i++; return unary(); }
      return power();
    };
    const power = () => {
      const base = primary();
      if (peek() === '^') { i++; return Math.pow(base, unary()); }
      return base;
    };
    const primary = () => {
      const t = tokens[i++];
      if (t === undefined) throw new Error('the expression ends too early');
      if (t === '(') { const v = expr(); take(')'); return v; }
      if (/^[\d.]/.test(t)) return parseFloat(t);
      const name = t.toLowerCase();
      if (FUNCS[name]) {
        take('(');
        const args = [expr()];
        while (peek() === ',') { i++; args.push(expr()); }
        take(')');
        return FUNCS[name](...args);
      }
      if (name in CONSTS) return CONSTS[name];
      throw new Error(`unknown word or sign "${t}"`);
    };
    const v = expr();
    if (i < tokens.length) throw new Error(`unexpected "${tokens[i]}"`);
    if (!Number.isFinite(v)) throw new Error('the result is not a finite number (division by zero?)');
    return Number(v.toPrecision(12));
  }

  // name -> function, exactly like the "tools" dictionary in the lecture code
  const tools = Object.fromEntries(TOOLS.map((t) => [t.name, t.run]));

  root.ElevixAgentTools = { TOOLS, tools, evaluate };
})(typeof self !== 'undefined' ? self : this);
