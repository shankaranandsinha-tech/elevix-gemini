/* Elevix – settings for Ask Elevix: the Gemini API key and model. */
(async () => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const key = $('#key'), model = $('#model'), msg = $('#msg');
  const say = (text, cls) => { msg.textContent = text; msg.className = cls; };

  const { ai = {} } = await chrome.storage.local.get('ai');
  key.value = ai.key || '';
  model.value = ai.model || ElevixAI.DEFAULT_MODEL;

  async function save() {
    // a pasted key can carry spaces, line breaks or quotes around it: drop those (Google's keys have none)
    const k = key.value.replace(/\s+/g, '').replace(/^["'`]+|["'`]+$/g, ''), m = model.value.trim() || ElevixAI.DEFAULT_MODEL;
    key.value = k;
    if (!k) { say('Paste your Gemini API key first.', 'err'); return null; }
    if (k.length < 20) { say('That key looks too short. Copy the whole key from Google AI Studio and paste it again.', 'err'); return null; }
    const next = { ...ai, key: k, model: m };
    await chrome.storage.local.set({ ai: next });
    Object.assign(ai, next);
    model.value = m;
    return next;
  }

  $('#show').addEventListener('click', () => {
    key.type = key.type === 'password' ? 'text' : 'password';
    $('#show').textContent = key.type === 'password' ? 'Show' : 'Hide';
  });
  $('#save').addEventListener('click', async () => { if (await save()) say('Saved. Open the Elevix popup and try Ask Elevix.', 'ok'); });
  $('#clear').addEventListener('click', async () => {
    delete ai.key;
    await chrome.storage.local.set({ ai });
    key.value = '';
    say('Key removed from Elevix.', 'ok');
  });
  $('#test').addEventListener('click', async () => {
    const s = await save();
    if (!s) return;
    $('#test').disabled = true;
    // a counter, so a slow model doesn't look frozen
    const t0 = Date.now();
    let streaming = false, asking = s.model;
    const waiting = () => { if (!streaming) say(`Asking Gemini (${asking}): “turn on dark mode”… ${Math.round((Date.now() - t0) / 1000)} s`, 'wait'); };
    waiting();
    const tick = setInterval(waiting, 1000);
    try {
      const r = await ElevixAI.ask({
        apiKey: s.key, model: s.model, base: s.base, text: 'turn on dark mode', state: {},
        onText: (raw) => { streaming = true; say('Streaming…\n' + raw, 'wait'); },
        onBackup: (m) => { asking = `${s.model} was busy, trying backup ${m}`; waiting(); }
      });
      clearInterval(tick);
      if (!r.ok) say('Gemini answered, but the answer failed the schema check:\n' + r.errors.join('\n') + '\n\n' + r.raw, 'err');
      else say(`It works! (${(r.totalMs / 1000).toFixed(1)} s, first words after ${(r.ttftMs / 1000).toFixed(1)} s, model ${r.modelVersion || s.model})\n` +
        (r.backup ? `(${s.model} was busy, so the backup model ${r.backup} answered. That’s fine: Elevix does this by itself.)\n` : '') +
        `Gemini said: “${r.data.reply}”\nSettings it chose: theme=${r.data.theme}, volume=${r.data.volume}, equalizer=${r.data.eqPreset}, open=${r.data.open}`, 'ok');
    } catch (e) {
      say(e.message || String(e), 'err');
    } finally {
      clearInterval(tick);
      $('#test').disabled = false;
    }
  });
})();
