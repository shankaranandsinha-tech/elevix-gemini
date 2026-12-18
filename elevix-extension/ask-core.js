/* Elevix – "Ask Elevix" core: turns a request in plain words into Elevix settings with Google's Gemini
   Flash model. Used by the popup (as a normal <script>) and by the baseline test script (with require()).

   1. The request and the current settings go to Gemini with a JSON Schema (SCHEMA below), so Gemini must
      answer in exactly that shape.
   2. The answer is STREAMED: it arrives piece by piece, and the friendly "reply" sentence is shown while
      it's still being written.
   3. When it's complete, the answer is checked against the same schema (validate) before anything is
      applied. An answer that doesn't pass is never acted on.

   Nothing here stores the API key: the caller passes it in. */
(function (root) {
  'use strict';

  // The baseline (elevix-eval) measured gemini-3.5-flash-lite at about 1 s per answer and gemini-flash-latest
  // (gemini-3.6-flash) at about 22 s, with the same success rate, so the fast one is the default.
  const FAST_MODEL = 'gemini-3.5-flash-lite';
  const DEFAULT_MODEL = FAST_MODEL;
  // Tried in order when the chosen model is overloaded or out of free requests (see callWithBackup).
  const BACKUP_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
  const wait = (ms, signal) => new Promise((ok) => {
    const t = setTimeout(ok, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true });
  });
  const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

  const THEMES = ['keep', 'off', 'dark', 'xdark', 'warm'];
  // the equalizer presets in shared.js (LS.PRESETS), in the same order
  const PRESETS = ['Flat', 'Bass Boost', 'Treble Boost', 'Vocal', 'Rock', 'Pop', 'Hip-Hop', 'Electronic', 'Dance',
    'Jazz', 'Classical', 'Acoustic', 'Loudness', 'Podcast', 'Cinema', 'Bass Reducer'];
  const OPEN = ['none', 'clip', 'download'];

  // The shape every answer must have (JSON Schema).
  const SCHEMA = {
    type: 'object',
    properties: {
      reply: { type: 'string', description: 'One short, friendly sentence for the user: what you changed, or why nothing changed.' },
      theme: { type: 'string', enum: THEMES, description: 'Page theme. off = normal page, dark = soft dark, xdark = extra dark / true black, warm = blue-light filter for night reading. keep = leave it as it is.' },
      volume: { type: ['integer', 'null'], minimum: 0, maximum: 200, description: 'Volume in percent: 100 = original, 0 = muted, 200 = the most. null = leave it as it is.' },
      eqPreset: { type: 'string', enum: ['keep'].concat(PRESETS), description: 'Equalizer preset. Flat = no equalizer change (reset). keep = leave it as it is.' },
      open: { type: 'string', enum: OPEN, description: 'clip = open the clip editor for the video on this page, download = open the download panel for it, none = neither.' }
    },
    required: ['reply', 'theme', 'volume', 'eqPreset', 'open'],
    additionalProperties: false
  };

  const SYSTEM = [
    'You are the assistant inside Elevix, a Chrome extension. The user types a request in plain words and you turn it',
    'into Elevix settings. Elevix can: change the page theme (off, dark, xdark = extra dark, warm = blue-light filter),',
    'set the volume from 0 to 200 percent (100 = original), pick an equalizer preset, and open the clip editor or the',
    'download panel for the video on the page.',
    'Rules:',
    '- Only change what the request asks for; everything else is keep / null / none.',
    '- Relative requests ("a bit louder", "quieter") change the CURRENT volume by about 20 to 30 points, staying within 0 to 200.',
    '- A number above 200 or below 0 becomes 200 or 0.',
    '- If the request has nothing to do with these settings, change nothing and say what you can do.',
    '- The reply is one short sentence in the same language as the request.'
  ].join('\n');

  function describeState(s) {
    s = s || {};
    return `Current settings: theme=${s.theme || 'off'}, volume=${s.volume == null ? 100 : s.volume}%, equalizer=${s.eqPreset || 'Flat'}.`;
  }

  /* ------------------------------------------------------------ validation */
  // A small JSON Schema checker covering what SCHEMA uses. Returns a list of problems ([] = valid).
  function typeOf(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
    return typeof v;
  }
  function validate(value, schema, path) {
    schema = schema || SCHEMA; path = path || 'answer';
    const errs = [];
    const types = schema.type == null ? null : [].concat(schema.type);
    const t = typeOf(value);
    if (types && !types.includes(t) && !(t === 'integer' && types.includes('number'))) {
      errs.push(`${path} should be ${types.join(' or ')}, not ${t}`);
      return errs;
    }
    if (schema.enum && !schema.enum.includes(value)) errs.push(`${path} "${value}" is not one of: ${schema.enum.join(', ')}`);
    if ((t === 'integer' || t === 'number') && schema.minimum != null && value < schema.minimum) errs.push(`${path} ${value} is below ${schema.minimum}`);
    if ((t === 'integer' || t === 'number') && schema.maximum != null && value > schema.maximum) errs.push(`${path} ${value} is above ${schema.maximum}`);
    if (t === 'object' && schema.properties) {
      for (const k of schema.required || []) if (!(k in value)) errs.push(`${path}.${k} is missing`);
      for (const k of Object.keys(value)) {
        if (schema.properties[k]) errs.push(...validate(value[k], schema.properties[k], `${path}.${k}`));
        else if (schema.additionalProperties === false) errs.push(`${path}.${k} is not allowed`);
      }
    }
    return errs;
  }

  // Google's older schema format (an OpenAPI subset), used only if the API turns down the JSON Schema one.
  function toOpenApi(s) {
    const o = {};
    for (const [k, v] of Object.entries(s)) {
      if (k === 'additionalProperties') continue;
      if (k === 'type' && Array.isArray(v)) { o.type = v.find((x) => x !== 'null').toUpperCase(); if (v.includes('null')) o.nullable = true; }
      else if (k === 'type') o.type = v.toUpperCase();
      else if (k === 'properties') { o.properties = {}; for (const [p, ps] of Object.entries(v)) o.properties[p] = toOpenApi(ps); o.propertyOrdering = Object.keys(v); }
      else o[k] = v;
    }
    return o;
  }

  // contents: the conversation so far (the request, and on a retry the failed answer and the error message)
  function buildBody(contents, legacy) {
    const gen = { responseMimeType: 'application/json' };
    if (legacy) gen.responseSchema = toOpenApi(SCHEMA);
    else { gen.responseJsonSchema = SCHEMA; gen.thinkingConfig = { thinkingLevel: 'MINIMAL' }; } // little thinking: quicker answers
    return { systemInstruction: { parts: [{ text: SYSTEM }] }, contents, generationConfig: gen };
  }
  const firstTurn = (text, state) => [{ role: 'user', parts: [{ text: `${describeState(state)}\nRequest: ${text}` }] }];

  // The "reply" text from an answer that's still arriving, e.g. {"reply":"Dark mode is o
  function partialReply(raw) {
    const m = /"reply"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(raw);
    if (!m) return '';
    let s = m[1].replace(/\\u[0-9a-fA-F]{0,3}$|\\$/, '');
    try { return JSON.parse('"' + s + '"'); } catch (e) { return s; }
  }

  function friendlyError(status, msg) {
    if (status === 400 && /API key/i.test(msg)) return 'Gemini says this API key isn’t valid. Check it in Elevix’s settings.';
    if (status === 403) return 'Gemini refused this API key (403). Check it in Elevix’s settings.';
    if (status === 404) return 'Gemini doesn’t know this model name. Check it in Elevix’s settings.';
    if (status === 429) return 'Gemini’s free limit was reached for now. Wait a minute and try again.';
    if (status >= 500) return `Google’s Gemini servers are busy right now (${status}${msg ? ': ' + String(msg).slice(0, 120) : ''}). ` +
      'Elevix tried again and tried a backup model. Wait a minute and try again.';
    return `Gemini error ${status}: ${msg}`.slice(0, 300);
  }

  /* -------------------------------------------------------------- the call */
  // opts: { apiKey, model, text, state, onText(rawSoFar, replySoFar), onRetry(errors), retry (default true), fetch, base, signal }
  // Resolves to { ok, data, errors, raw, ttftMs, totalMs, usage, modelVersion, firstOk, retried, firstErrors }.
  // An answer that fails the schema check is sent back ONCE with the error message, asking for a fixed answer.
  // A time limit (opts.timeoutMs, default 60 s) stops a request that hangs, with a clear message instead of
  // waiting forever. Some Flash models can take a minute or more on the free tier.
  async function ask(opts) {
    const limit = opts.timeoutMs || 60000;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), limit);
    if (opts.signal) opts.signal.addEventListener('abort', () => ctl.abort(), { once: true });
    try {
      return await askOnce({ ...opts, signal: ctl.signal });
    } catch (e) {
      if (ctl.signal.aborted && !(opts.signal && opts.signal.aborted)) {
        const err = new Error(`Gemini didn’t answer within ${Math.round(limit / 1000)} s. This model is slow right now: ` +
          `in Elevix’s settings, set the model to ${FAST_MODEL} (it answers in about a second) and try again.`);
        err.status = 'timeout';
        throw err;
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  // Google's free tier is sometimes overloaded (500/503) or a model's free limit runs out (429). Then the same
  // request goes to a backup model, which has its own capacity and its own free limit. opts.fallback === false
  // turns this off (the baseline script does, so each model is measured on its own).
  async function callWithBackup(opts, contents, legacy) {
    const first = (opts.model || DEFAULT_MODEL).replace(/^models\//, '');
    const models = opts.fallback === false ? [first] : [first, ...BACKUP_MODELS.filter((m) => m !== first)];
    let lastErr = null;
    for (const [i, model] of models.entries()) {
      try {
        const r = await callOnce({ ...opts, model }, contents, legacy);
        return { ...r, usedModel: model, backup: i > 0 ? model : null, backupReason: i > 0 && lastErr ? lastErr.status : null };
      } catch (e) {
        const busy = e.status === 429 || (e.status >= 500);
        const unknownBackup = i > 0 && e.status === 404; // a backup this key can't use: skip it
        if (!(busy || unknownBackup) || (opts.signal && opts.signal.aborted)) throw e;
        if (!lastErr || !unknownBackup) lastErr = e;
        if (opts.onBackup && i + 1 < models.length) opts.onBackup(models[i + 1], e.status);
      }
    }
    throw lastErr;
  }

  async function askOnce(opts) {
    const contents = firstTurn(opts.text, opts.state);
    const a = await callWithBackup(opts, contents, !!opts.legacy);
    opts = { ...opts, model: a.usedModel, fallback: false }; // a retry goes to the model that answered
    const out = { ...a, firstOk: a.ok, firstErrors: a.errors, retried: false };
    if (a.ok || opts.retry === false) return out;
    if (opts.onRetry) opts.onRetry(a.errors);
    contents.push({ role: 'model', parts: [{ text: a.raw || '(empty answer)' }] });
    contents.push({ role: 'user', parts: [{ text: `Your answer failed validation: ${a.errors.join('; ')}. Answer the same request again with JSON that follows the schema exactly.` }] });
    const b = await callOnce(opts, contents, a.legacy);
    const sum = (k) => ((a.usage && a.usage[k]) || 0) + ((b.usage && b.usage[k]) || 0);
    return {
      ...b, usedModel: a.usedModel, backup: a.backup, backupReason: a.backupReason,
      firstOk: false, firstErrors: a.errors, retried: true,
      ttftMs: a.ttftMs, totalMs: a.totalMs + b.totalMs,
      usage: { promptTokenCount: sum('promptTokenCount'), candidatesTokenCount: sum('candidatesTokenCount'), thoughtsTokenCount: sum('thoughtsTokenCount') }
    };
  }

  async function callOnce(opts, contents, legacy) {
    const f = opts.fetch || root.fetch.bind(root);
    const model = (opts.model || DEFAULT_MODEL).replace(/^models\//, '');
    const url = `${opts.base || API_BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const t0 = Date.now();
    let res;
    for (let tries = 0; ; tries++) {
      res = await f(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': opts.apiKey },
        body: JSON.stringify(buildBody(contents, legacy)),
        signal: opts.signal
      });
      if (res.ok) break;
      const body = await res.text().catch(() => '');
      let msg = body;
      try { msg = JSON.parse(body).error.message || body; } catch (e) { /* not JSON */ }
      // an older model or API version that doesn't know responseJsonSchema / thinkingLevel: ask the older way
      if (res.status === 400 && !legacy && tries === 0 && !/API key/i.test(msg)) { legacy = true; continue; }
      // the server is overloaded for a moment: wait 1 s, then 2 s, and ask again before giving up on this model
      if (res.status >= 500 && tries < 2 && !(opts.signal && opts.signal.aborted)) { await wait((tries + 1) * 1000, opts.signal); continue; }
      const err = new Error(friendlyError(res.status, msg));
      err.status = res.status; err.detail = msg; err.body = body;
      throw err;
    }

    // Server-sent events: lines of "data: {json}", each with the next piece of the answer.
    let raw = '', ttftMs = null, usage = null, modelVersion = null, buf = '', finish = null;
    const dec = new TextDecoder();
    const handle = (line) => {
      line = line.trim();
      if (!line.startsWith('data:')) return;
      const json = line.slice(5).trim();
      if (!json || json === '[DONE]') return;
      let ev; try { ev = JSON.parse(json); } catch (e) { return; }
      if (ev.usageMetadata) usage = ev.usageMetadata;
      if (ev.modelVersion) modelVersion = ev.modelVersion;
      const c = ev.candidates && ev.candidates[0];
      if (c && c.finishReason) finish = c.finishReason;
      const parts = (c && c.content && c.content.parts) || [];
      const piece = parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
      if (!piece) return;
      if (ttftMs == null) ttftMs = Date.now() - t0;
      raw += piece;
      if (opts.onText) opts.onText(raw, partialReply(raw));
    };
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
    }
    handle(buf + dec.decode());
    const totalMs = Date.now() - t0;

    let data = null, errors = [];
    try { data = JSON.parse(raw); } catch (e) { errors = ['the answer is not valid JSON' + (finish && finish !== 'STOP' ? ` (Gemini stopped: ${finish})` : '')]; }
    if (data !== null) errors = validate(data);
    return { ok: errors.length === 0, data, errors, raw, ttftMs, totalMs, usage, modelVersion, legacy, finish };
  }

  const api = { ask, validate, partialReply, buildBody, firstTurn, describeState, SCHEMA, SYSTEM, THEMES, PRESETS, OPEN, DEFAULT_MODEL, FAST_MODEL, API_BASE };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ElevixAI = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
