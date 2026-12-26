/* Elevix Agent – the side panel: runs the agent (agent.js) and shows every step as it happens. */
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const EXAMPLES = [
    'Watch 0:30 to 0:55 of this video, save it to my clip library with a good title and tags, and show me the library.',
    'Show me my clip library.',
    'Delete clip C-999 from my library.',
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

  // This panel belongs to one tab (ask.js). It shows which page that is, and when the tab moves to another
  // page or video, the steps and answer of the old page go away.
  const tabId = Number(new URLSearchParams(location.search).get('tab'));
  let page = null, pageOfRun = null;
  function pageKey(url) { // the same page with another #part or ?t= is still the same page
    try { const u = new URL(url); return u.origin + u.pathname + (u.searchParams.get('v') || ''); } catch (e) { return ''; }
  }
  function showPage(tab) {
    page = pageKey(tab.url);
    $('#page').hidden = false;
    $('#page').textContent = `Page: ${tab.title || tab.url}`;
    clearOldPage();
  }
  function clearOldPage() {
    if (running || pageOfRun === null || pageOfRun === page) return;
    pageOfRun = null;
    $('#steps').textContent = '';
    $('#q').value = '';
    $('#summary').textContent = lastLog ? 'New page. Save log still saves your last run.' : 'New page.';
  }
  if (tabId) {
    chrome.tabs.get(tabId).then(showPage, () => {});
    chrome.tabs.onUpdated.addListener((id, change, tab) => { if (id === tabId && (change.url || change.title)) showPage(tab); });
  }

  // Is the clip server running? Asked when the panel opens, and every few seconds while nothing runs.
  async function showServer() {
    if (running) return;
    const box = $('#srv');
    try {
      const list = await ElevixMcp.listTools({ readOnly: $('#readonly').checked });
      box.className = 'on';
      box.textContent = `Clip server connected · ${list.length} tools${$('#readonly').checked ? ' · read-only' : ''} · `;
      const a = el('a', '', 'open library');
      a.href = `${ElevixMcp.SITE}/library`;
      a.target = '_blank';
      box.append(a);
    } catch (e) {
      box.className = '';
      box.textContent = e instanceof ElevixMcp.ServerOff ? 'Clip server is off: double-click start-clip-server.bat in the elevix-clips folder' : e.message;
    }
  }

  // The Approve / Decline card. Resolves to true only when the person clicks Approve.
  const ASK = { save_clip: 'save a clip in your library', update_clip: 'change a clip in your library', delete_clip: 'DELETE a clip from your library' };
  function approve(name, args) {
    return new Promise((resolve) => {
      const card = el('div', 'ask');
      card.append(el('b', '', `The agent wants to ${ASK[name] || `run ${name}`}`));
      const dl = el('dl');
      for (const [k, v] of Object.entries(args)) dl.append(el('dt', '', k.replace(/_/g, ' ')), el('dd', '', Array.isArray(v) ? v.join(', ') : String(v)));
      const row = el('div', 'row'), yes = el('button', 'yes', 'Approve'), no = el('button', 'no', 'Decline');
      yes.type = no.type = 'button';
      const answer = (ok) => {
        running.signal.removeEventListener('abort', stopped);
        row.remove();
        card.classList.add('done');
        card.append(el('div', 'res-title', ok ? '✅ You approved this' : '⛔ You declined this: nothing was changed'));
        resolve(ok);
      };
      const stopped = () => answer(false);
      yes.addEventListener('click', () => answer(true));
      no.addEventListener('click', () => answer(false));
      running.signal.addEventListener('abort', stopped, { once: true });
      row.append(yes, no);
      card.append(dl, row);
      const w = current.querySelector('.wait');
      if (w) w.textContent = 'Waiting for your answer…';
      current.append(card);
      card.scrollIntoView({ block: 'center' });
    });
  }

  // The agent used show_clip_library: open the Prefab screen in a tab (or go to the tab that has it)
  async function openLibrary(result) {
    const m = result.match(/http:\/\/127\.0\.0\.1:8765\/library[^\s"\\]*/);
    if (!m) return;
    const [tab] = await chrome.tabs.query({ url: `http://127.0.0.1/library*` });
    if (tab) await chrome.tabs.update(tab.id, { active: true, url: m[0] });
    else await chrome.tabs.create({ url: m[0] });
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
    } else if (ev.type === 'approval') {
      const w = current.querySelector('.wait');
      if (w) w.textContent = 'Running the tool…';
    } else if (ev.type === 'tool-result') {
      const w = current.querySelector('.wait');
      if (w) w.remove();
      const isErr = /^\{"error"/.test(ev.result);
      current.append(el('div', 'res-title', isErr ? `Tool error (${ev.seconds} s): the agent will read it and try to fix it` : `Tool result (${ev.seconds} s)`));
      current.append(el('pre', isErr ? 'err' : '', pretty(ev.result)));
      if (ev.name === 'show_clip_library' && !isErr) openLibrary(ev.result);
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
    pageOfRun = page;
    $('#run').disabled = true;
    $('#stop').disabled = false;
    $('#save').disabled = true;
    $('#readonly').disabled = true;
    $('#steps').textContent = '';
    current = null;
    const q = el('div', 'it');
    q.append(el('h3', '', 'Your request'), document.createTextNode(query));
    $('#steps').append(q);
    $('#summary').textContent = 'Running…';
    const t0 = Date.now();
    try {
      lastLog = await ElevixAgent.runAgent(query, { onStep, signal: running.signal, approve, readOnly: $('#readonly').checked });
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
      $('#readonly').disabled = false;
      showServer();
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
  $('#readonly').addEventListener('change', showServer);
  showConfig();
  showServer();
  setInterval(showServer, 5000);
})();
