/* Elevix – the "Ask Elevix" box in the popup. The Gemini call itself is in ask-core.js. */
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const form = $('#askForm'), input = $('#askInput'), go = $('#askGo'), out = $('#askOut'), note = $('#askNote');
  let busy = false;

  const openSettings = () => chrome.runtime.openOptionsPage();
  $('#askSettings').addEventListener('click', openSettings);
  // Elevix Agent opens in Chrome's side panel, which stays open while the agent works step by step.
  // It belongs to this tab only: Chrome hides it on other tabs and shows it again when you come back.
  // (sidePanel.open must run straight from the click, so the tab id is looked up in advance)
  let tabId = null;
  chrome.tabs.query({ active: true, currentWindow: true }).then(([t]) => { tabId = t && t.id; });
  $('#askAgent').addEventListener('click', () => {
    chrome.sidePanel.setOptions({ tabId, path: `sidepanel.html?tab=${tabId}`, enabled: true });
    chrome.sidePanel.open({ tabId }).then(() => window.close(), (e) => { show('Could not open the side panel: ' + e.message, 'err'); });
  });

  function show(text, cls) {
    out.hidden = false;
    out.className = 'ask-out' + (cls ? ' ' + cls : '');
    out.textContent = text;
  }

  chrome.storage.local.get('ai').then(({ ai }) => {
    if (!ai || !ai.key) {
      note.innerHTML = 'First add your free Gemini API key in <a href="#" id="askSetup">Settings</a>.';
      $('#askSetup').addEventListener('click', (e) => { e.preventDefault(); openSettings(); });
    }
  });

  const ready = new Promise((r) => (window.ElevixPopup ? r() : window.addEventListener('elevix-popup-ready', r, { once: true })));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || busy) return;
    const { ai } = await chrome.storage.local.get('ai');
    if (!ai || !ai.key) { show('Add your Gemini API key in Settings first.', 'err'); return; }
    await ready;
    busy = true; go.disabled = true; go.textContent = '…';
    // a seconds counter while nothing has arrived yet, so a slow model doesn't look frozen
    const t0 = Date.now();
    let streaming = false, status = 'Thinking…';
    show(status, 'wait');
    const tick = setInterval(() => { if (!streaming) show(`${status} ${Math.round((Date.now() - t0) / 1000)} s`, 'wait'); }, 1000);
    try {
      const r = await ElevixAI.ask({
        apiKey: ai.key, model: ai.model, base: ai.base, text,
        state: ElevixPopup.state(),
        // streaming: the reply appears as Gemini writes it
        onText: (raw, reply) => { if (reply) { streaming = true; show(reply, 'live'); } },
        // the chosen model is overloaded or out of free requests: a backup model is asked instead
        onBackup: (m) => { status = `That model is busy, trying ${m}…`; show(status, 'wait'); },
        // the first answer failed the schema check: it's sent back once with the error
        onRetry: () => show('The answer didn’t match the format, asking Gemini to fix it…', 'wait')
      });
      if (!r.ok) {
        show('Gemini’s answer didn’t pass the check, even after one retry, so nothing was changed: ' + r.errors.slice(0, 2).join('; '), 'err');
        return;
      }
      const done = ElevixPopup.apply(r.data);
      show(r.data.reply, '');
      note.textContent = (done.length ? 'Done: ' + done.join(' · ') : 'Nothing changed.') + ` (${(r.totalMs / 1000).toFixed(1)} s${r.retried ? ', fixed on retry' : ''}${r.backup ? ', answered by backup model ' + r.backup : ''})`;
      input.value = '';
    } catch (err) {
      show(err && err.message ? err.message : 'Couldn’t reach Gemini. Check your internet connection.', 'err');
    } finally {
      clearInterval(tick);
      busy = false; go.disabled = false; go.textContent = 'Ask';
    }
  });
})();
