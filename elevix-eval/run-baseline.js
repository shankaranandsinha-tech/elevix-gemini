/* Ask Elevix – baseline run on two (or more) models.
   Sends every task in tasks.json to each model (the same code the extension uses: ../elevix-extension/ask-core.js),
   checks each answer against the schema (retrying once with the error message, like the extension), grades
   it against the expected settings, and writes:
     results\baseline-<date>.md   the summary table (success, valid-JSON rate, latency, cost) + per-task table
     results\baseline-<date>.csv  one row per task per model

   Run (PowerShell, in this folder):
     node run-baseline.js                 asks for your Gemini API key (or reads $env:GEMINI_API_KEY)
     node run-baseline.js --list          lists the Flash models your key can use
   Optional:
     $env:MODELS = "gemini-flash-latest,gemini-3.5-flash-lite"   the models to compare (comma-separated)
     $env:DELAY_MS = "13000"                                      pause between requests (free-tier limits)
   Finished tasks are saved in results\progress.json; if Google's daily free limit stops a run, run the same
   command again later and it carries on with the rest. ($env:FRESH = "1" starts over.)
   Prices for the cost column are in prices.json (US$ per 1 million tokens; 0 = free tier).
*/
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const AI = require('../elevix-extension/ask-core.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DELAY = +(process.env.DELAY_MS || 13000); // the free tier allows only a few requests per minute
const MODELS = (process.env.MODELS || 'gemini-flash-latest,gemini-3.5-flash-lite').split(',').map((s) => s.trim()).filter(Boolean);
const BASE = process.env.GEMINI_BASE || AI.API_BASE;

function askKey() {
  if (process.env.GEMINI_API_KEY) return Promise.resolve(process.env.GEMINI_API_KEY.trim());
  // the key is not shown on screen while it's pasted (only * stars), so it can't end up in a screenshot or video
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let asked = false;
  rl._writeToOutput = (s) => { if (!asked) rl.output.write(s); else if (/\r|\n/.test(s)) rl.output.write('\n'); else rl.output.write('*'.repeat(s.length)); };
  return new Promise((r) => {
    rl.question('Paste your Gemini API key and press Enter (it stays hidden): ', (k) => { rl.close(); r(k.trim()); });
    asked = true;
  });
}

const DEFAULTS = { theme: 'keep', volume: null, eqPreset: 'keep', open: 'none' };
function fieldOk(want, got) {
  if (want === 'any') return true;
  if (Array.isArray(want) && want.length === 2 && want.every((x) => typeof x === 'number')) return typeof got === 'number' && got >= want[0] && got <= want[1];
  if (Array.isArray(want)) return want.includes(got);
  return want === got;
}
function grade(task, data) {
  const exp = { ...DEFAULTS, ...task.expect };
  const wrong = [];
  for (const f of Object.keys(DEFAULTS)) if (!fieldOk(exp[f], data[f])) wrong.push(`${f}: wanted ${JSON.stringify(exp[f])}, got ${JSON.stringify(data[f])}`);
  return wrong;
}
const csvCell = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

async function listModels(apiKey) {
  const r = await fetch(`${BASE}/models?pageSize=200`, { headers: { 'x-goog-api-key': apiKey } });
  if (!r.ok) { console.log('Could not list models:', r.status, (await r.text()).slice(0, 300)); return; }
  const j = await r.json();
  const names = (j.models || []).filter((m) => /flash/i.test(m.name) && (m.supportedGenerationMethods || ['generateContent']).includes('generateContent')).map((m) => m.name.replace(/^models\//, ''));
  console.log('Flash models your key can use:\n  ' + names.join('\n  '));
}

// Finished tasks are kept in results\progress.json, so a run stopped by Google's daily free limit continues
// where it left off next time (delete that file, or set $env:FRESH = "1", to start over).
const PROGRESS = path.join(__dirname, 'results', 'progress.json');
function loadProgress() { try { return process.env.FRESH ? {} : JSON.parse(fs.readFileSync(PROGRESS, 'utf8')); } catch (e) { return {}; } }
function saveProgress(p) { fs.mkdirSync(path.dirname(PROGRESS), { recursive: true }); fs.writeFileSync(PROGRESS, JSON.stringify(p, null, 1), 'utf8'); }

// What Google's 429 answer says: which limit (per minute or per day) and how long to wait.
function limitInfo(e) {
  const body = e.body || '';
  const perDay = /PerDay/i.test(body);
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  const quota = /"quotaId"\s*:\s*"([^"]+)"/.exec(body);
  return { perDay, waitMs: m ? Math.ceil(+m[1] * 1000) + 2000 : 30000, quota: quota ? quota[1] : '' };
}

async function runModel(model, tasks, set, apiKey, progress) {
  const done = (progress[model] = progress[model] || {});
  const todo = tasks.filter((t) => !done[t.id]);
  console.log(`\n=== ${model} === ${tasks.length - todo.length} of ${tasks.length} tasks already done${todo.length ? '' : ' — nothing to run'}`);
  for (const [n, task] of todo.entries()) {
    if (n) await sleep(DELAY);
    const state = { ...set.defaultState, ...(task.state || {}) };
    let r = null, error = '';
    for (let attempt = 0; attempt < 6; attempt++) {
      try { r = await AI.ask({ apiKey, model, base: process.env.GEMINI_BASE, text: task.text, state, timeoutMs: 300000 /* slow models may take minutes */, fallback: false /* measure only this model */ }); error = ''; break; } catch (e) {
        error = e.message;
        if (e.status === 429) {
          const li = limitInfo(e);
          if (li.perDay) {
            console.log(`  Google's DAILY free limit for ${model} is used up${li.quota ? ` (${li.quota})` : ''}.`);
            console.log(`  The ${Object.keys(done).length} finished tasks are saved. Run the same command again tomorrow to finish the rest.`);
            return 'daily';
          }
          if (attempt < 5) { console.log(`  per-minute free limit${li.quota ? ` (${li.quota})` : ''}, waiting ${Math.round(li.waitMs / 1000)} s…`); await sleep(li.waitMs); continue; }
          console.log(`  Still limited after 5 waits. Google said:\n  ${(e.detail || '').slice(0, 400)}\n  Finished tasks are saved; try again later.`);
          return 'limited';
        }
        if (e.status === 404) { console.log(`  ${e.message} Skipping ${model}. (Run: node run-baseline.js --list)`); return 'missing'; }
        if (e.status && e.status < 500) { console.log('\n' + e.message + (e.detail ? '\n' + e.detail : '')); process.exit(1); }
        if (attempt < 5) { await sleep(5000); continue; }
      }
    }
    if (!r) { console.log(`${String(task.id).padStart(2)}  not run: ${error}`); continue; }
    const u = (r && r.usage) || {};
    const row = {
      model, model_version: (r && r.modelVersion) || '', id: task.id, text: task.text,
      valid_first_try: !!(r && r.firstOk), retried: !!(r && r.retried), valid_final: !!(r && r.ok), correct: false,
      ttft_ms: r ? r.ttftMs : '', total_ms: r ? r.totalMs : '',
      in_tokens: r ? u.promptTokenCount || 0 : '', out_tokens: r ? (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) : '',
      answer: r ? r.raw.replace(/\s+/g, ' ') : '', problems: error
    };
    if (r && r.ok) { const wrong = grade(task, r.data); row.correct = wrong.length === 0; row.problems = wrong.join('; '); }
    else if (r) row.problems = r.errors.join('; ');
    if (r && r.retried) row.problems = `[first answer: ${r.firstErrors.join('; ')}] ` + row.problems;
    done[task.id] = row;
    saveProgress(progress);
    console.log(`${String(task.id).padStart(2)}  ${row.correct ? 'PASS' : 'FAIL'}${row.retried ? ' (retried)' : ''}  ${String(row.total_ms).padStart(5)} ms  ${task.text}${row.correct ? '' : '\n      ' + row.problems}`);
  }
  return 'ok';
}

(async () => {
  const set = JSON.parse(fs.readFileSync(path.join(__dirname, 'tasks.json'), 'utf8'));
  const prices = JSON.parse(fs.readFileSync(path.join(__dirname, 'prices.json'), 'utf8'));
  const apiKey = await askKey();
  if (!apiKey) { console.log('No key given.'); process.exit(1); }
  if (process.argv.includes('--list')) { await listModels(apiKey); return; }
  const only = process.env.ONLY ? process.env.ONLY.split(',').map(Number) : null;
  const tasks = set.tasks.filter((t) => !only || only.includes(t.id));
  console.log(`Running ${tasks.length} tasks on ${MODELS.join(' and ')}, ${DELAY} ms apart…`);

  const progress = loadProgress();
  const all = [], summary = [];
  for (const model of MODELS) {
    const how = await runModel(model, tasks, set, apiKey, progress);
    if (how === 'missing') continue;
    const rows = tasks.map((t) => (progress[model] || {})[t.id]).filter(Boolean);
    if (!rows.length) continue;
    all.push(...rows);
    if (rows.length < tasks.length) console.log(`  (${model}: ${rows.length} of ${tasks.length} tasks done so far — the table marks it as incomplete)`);
    const n = rows.length, cnt = (k) => rows.filter((x) => x[k]).length, pct = (k) => `${Math.round((100 * cnt(k)) / n)}%`;
    const nums = (k) => rows.map((x) => x[k]).filter((x) => typeof x === 'number').sort((a, b) => a - b);
    const avg = (a) => (a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : 0);
    const p50 = (a) => (a.length ? a[Math.floor((a.length - 1) / 2)] : 0);
    const tin = nums('in_tokens').reduce((s, x) => s + x, 0), tout = nums('out_tokens').reduce((s, x) => s + x, 0);
    const p = prices.models[model] || prices.models.default;
    const cost = (tin * p.input + tout * p.output) / 1e6;
    summary.push({
      model: model + (rows[0].model_version && rows[0].model_version !== model ? ` (${rows[0].model_version})` : '') + (n < tasks.length ? ` — INCOMPLETE, ${n} of ${tasks.length} tasks` : ''),
      success: `${pct('correct')} (${cnt('correct')}/${n})`, validFirst: pct('valid_first_try'), validFinal: pct('valid_final'), retried: cnt('retried'),
      latency: `${avg(nums('total_ms'))} / ${p50(nums('total_ms'))}`, ttft: `${avg(nums('ttft_ms'))}`,
      tokens: `${tin} / ${tout}`, cost: `$${cost.toFixed(5)}`, per1k: `$${((cost / n) * 1000).toFixed(3)}`
    });
  }
  if (!all.length) { console.log('Nothing ran.'); return; }

  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
  const dir = path.join(__dirname, 'results');
  fs.mkdirSync(dir, { recursive: true });
  const cols = Object.keys(all[0]);
  fs.writeFileSync(path.join(dir, `baseline-${stamp}.csv`), [cols.join(','), ...all.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n') + '\n', 'utf8');

  const ids = [...new Set(all.map((r) => r.id))];
  const models = [...new Set(all.map((r) => r.model))];
  const cell = (id, m) => { const r = all.find((x) => x.id === id && x.model === m); return r ? (r.correct ? 'PASS' : 'FAIL') + (r.retried ? ' (retried)' : '') : '–'; };
  const md = [
    '# Ask Elevix – baseline results',
    '',
    `Date: ${new Date().toLocaleString()} · ${ids.length} tasks (tasks.json) · ${DELAY} ms between requests`,
    '',
    '| Model | Success | Valid JSON, first try | Valid JSON after 1 retry | Retries | Latency avg / median (ms) | First streamed text, avg (ms) | Tokens in / out | Cost (this run) | Cost per 1,000 requests |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...summary.map((s) => `| ${s.model} | ${s.success} | ${s.validFirst} | ${s.validFinal} | ${s.retried} | ${s.latency} | ${s.ttft} | ${s.tokens} | ${s.cost} | ${s.per1k} |`),
    '',
    `Success = the settings matched the expected answer. Cost uses prices.json (${prices.note}).`,
    '',
    '## Per task',
    '',
    `| # | Request | ${models.join(' | ')} |`,
    `|---|---|${models.map(() => '---').join('|')}|`,
    ...ids.map((id) => `| ${id} | ${all.find((x) => x.id === id).text} | ${models.map((m) => cell(id, m)).join(' | ')} |`),
    ''
  ].join('\n');
  fs.writeFileSync(path.join(dir, `baseline-${stamp}.md`), md, 'utf8');
  console.log('\n' + md.split('\n').slice(4, 6 + summary.length).join('\n'));
  console.log(`\nSaved: results\\baseline-${stamp}.md and .csv`);
})();
