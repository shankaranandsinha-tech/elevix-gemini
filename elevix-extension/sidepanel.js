/* Elevix Agent – the side panel: runs the agent (agent.js) and shows every step as it happens. */
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const EXAMPLES = [
    'Is it dark in Mumbai right now? If it is, switch this page to Warm mode. If not, tell me how long until sunset.',
    'Check how bright this page is. If it is too bright, make it Dark, then make Dark mode come on every day at sunset in London.',
    'How many hours and minutes of daylight does Tokyo get today?',
    'Turn on Extra Dark every day at 23:00 and back to normal at 07:00, then show me all my schedules.'
  ];

  let running = null; // AbortController of the run in progress
  let lastLog = null;
  let current = null; // the card of the iteration in progress
  let tick = null;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text; // textContent: page / LLM text is never run as HTML
    return e;
  }
  const pretty = (s) => { try { return JSON.stringify(JSON.parse(s), null, 2); } catch (e) { return String(s); } };
  const scroll = () => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });

  async function showConfig() {
    const cfg = await ElevixAgent.loadConfig();
    const box = $('#cfg');
    if (cfg.apiKey) {
      box.className = '';
      box.textContent = `Gemini key from the ${cfg.keySource} · model ${cfg.model} · up to ${ElevixAgent.MAX_ITERATIONS} steps`;
    } else {
      box.className = 'bad';
      box.textContent = 'No Gemini API key: add GEMINI_API_KEY=… to the .env file in the elevix-extension folder, then reload Elevix.';
    }
  }

  function onStep(ev) {
    const steps = $('#steps');
    if (ev.type === 'iteration') {
      current = el('div', 'it');
      const h = el('h3');
      h.append(el('span', '', `Iteration ${ev.n}`), el('span', 'secs', ''));
      current.append(h);
      const w = el('div', 'wait', 'Asking Gemini… 0 s');
      current.append(w);
      const t0 = Date.now();
      clearInterval(tick);
      tick = setInterval(() => { w.textContent = w.textContent.replace(/\d+ s$/, Math.round((Date.now() - t0) / 1000) + ' s'); }, 1000);
      steps.append(current);
    } else if (ev.type === 'wait') {
      const w = current && current.querySelector('.wait');
      if (w) w.textContent = ev.text + ' 0 s';
    } else if (ev.type === 'llm') {
      clearInterval(tick);
      const w = current.querySelector('.wait');
      if (w) w.remove();
      current.querySelector('.secs').textContent = `Gemini ${ev.seconds} s`;
      if (ev.parseError) {
        current.append(el('pre', 'err', `Could not read Gemini's reply as JSON, asking again.\n${ev.raw}`));
      } else if (ev.parsed.thought) {
        current.append(el('div', 'thought', ev.parsed.thought));
      }
      const d1 = el('details');
      d1.append(el('summary', '', 'Gemini’s reply (JSON)'), el('pre', '', pretty(ev.raw)));
      const d2 = el('details');
      d2.append(el('summary', '', `What was sent to Gemini (the whole history, ${ev.prompt.length} characters)`), el('pre', '', ev.prompt));
      current.append(d1, d2);
    } else if (ev.type === 'tool-call') {
      current.append(el('div', 'call', `${ev.name}(${JSON.stringify(ev.args)})`));
      current.append(el('div', 'wait', 'Running the tool…'));
    } else if (ev.type === 'tool-result') {
      const w = current.querySelector('.wait');
      if (w) w.remove();
      const isErr = /^\{"error"/.test(ev.result);
      current.append(el('div', 'res-title', isErr ? `Tool error (${ev.seconds} s): the agent will read it and try to fix it` : `Tool result (${ev.seconds} s)`));
      current.append(el('pre', isErr ? 'err' : '', pretty(ev.result)));
    } else if (ev.type === 'answer') {
      const a = el('div', 'answer');
      a.append(el('b', '', '✅ Final answer'), document.createTextNode(ev.text));
      steps.append(a);
    } else if (ev.type === 'error') {
      clearInterval(tick);
      if (current) { const w = current.querySelector('.wait'); if (w) w.remove(); }
      steps.append(el('div', 'error', '⚠️ ' + ev.text));
    }
    scroll();
  }

  async function run(query) {
    if (running || !query.trim()) return;
    running = new AbortController();
    $('#run').disabled = true;
    $('#stop').disabled = false;
    $('#save').disabled = true;
    $('#steps').textContent = '';
    current = null;
    const q = el('div', 'it');
    q.append(el('h3', '', 'Your request'), document.createTextNode(query));
    $('#steps').append(q);
    $('#summary').textContent = 'Running…';
    const t0 = Date.now();
    try {
      lastLog = await ElevixAgent.runAgent(query, { onStep, signal: running.signal });
      const used = lastLog.iterations.filter((s) => s.tool).map((s) => s.tool.name);
      $('#summary').textContent = `${lastLog.status === 'done' ? 'Done' : lastLog.status} in ${lastLog.iterations.length} LLM calls, ${Math.round((Date.now() - t0) / 1000)} s. Tools: ${used.join(' → ') || 'none'}`;
    } catch (e) {
      onStep({ type: 'error', text: e.message });
      $('#summary').textContent = 'Stopped by an error.';
    } finally {
      clearInterval(tick);
      running = null;
      $('#run').disabled = false;
      $('#stop').disabled = true;
      $('#save').disabled = !lastLog;
    }
  }

  // Saves the run as Markdown (easy to read) and JSON (the raw data) in Downloads/elevix-agent-logs/
  async function saveLog() {
    if (!lastLog) return;
    const d = new Date(lastLog.started), two = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
    const slug = lastLog.query.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    const files = [
      [`${stamp}-${slug}.md`, ElevixAgent.logToMarkdown(lastLog), 'text/markdown'],
      [`${stamp}-${slug}.json`, JSON.stringify(lastLog, null, 2), 'application/json']
    ];
    for (const [name, text, type] of files) {
      const url = URL.createObjectURL(new Blob([text], { type }));
      await chrome.downloads.download({ url, filename: `elevix-agent-logs/${name}`, saveAs: false, conflictAction: 'uniquify' });
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
    $('#summary').textContent = `Saved to Downloads/elevix-agent-logs/${stamp}-${slug}.md (and .json)`;
  }

  for (const text of EXAMPLES) {
    const b = el('button', '', text);
    b.type = 'button';
    b.addEventListener('click', () => { $('#q').value = text; run(text); });
    $('#examples').append(b);
  }
  $('#form').addEventListener('submit', (e) => { e.preventDefault(); run($('#q').value); });
  $('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run($('#q').value); } });
  $('#stop').addEventListener('click', () => running && running.abort());
  $('#save').addEventListener('click', saveLog);
  showConfig();
})();
