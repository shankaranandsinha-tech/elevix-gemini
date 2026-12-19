/* Elevix – service worker: routes audio messages to the offscreen engine, badges, shortcuts. */

// The Elevix Agent's daily theme schedules (sun.js finds sunset times, schedule.js keeps the schedules)
importScripts("sun.js", "schedule.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function hasOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return ctx.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Process captured tab audio for the volume booster and equalizer.'
  });
}

async function toOffscreen(payload, retries = 8) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const r = await chrome.runtime.sendMessage({ target: 'offscreen', ...payload });
      if (r !== undefined) return r;
    } catch (e) {
      lastErr = e;
    }
    await sleep(120);
  }
  if (lastErr) throw lastErr;
  return undefined;
}

async function closeIfEmpty(count) {
  if (count === 0) {
    try { await chrome.offscreen.closeDocument(); } catch (e) { /* already closed */ }
  }
}

/* ------------------------------------------------------------------ badge */

function badgeText(s) {
  if (!s) return '';
  if (s.boost !== 100) return `${s.boost}%`;
  if (s.eqOn && (s.bands.some((b) => b !== 0) || s.preamp !== 0)) return 'EQ';
  return 'ON';
}

async function setBadge(tabId, settings) {
  const text = badgeText(settings);
  await chrome.storage.session.set({ ['badge' + tabId]: text });
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#7c3aed' });
    await chrome.action.setBadgeTextColor?.({ tabId, color: '#ffffff' });
    await chrome.action.setBadgeText({ tabId, text });
  } catch (e) { /* tab gone */ }
}

async function clearBadge(tabId) {
  await chrome.storage.session.remove('badge' + tabId);
  try { await chrome.action.setBadgeText({ tabId, text: '' }); } catch (e) { /* tab gone */ }
}

chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== 'loading' && info.status !== 'complete') return;
  const key = 'badge' + tabId;
  const r = await chrome.storage.session.get(key);
  if (r[key]) {
    try { await chrome.action.setBadgeBackgroundColor({ tabId, color: '#7c3aed' }); await chrome.action.setBadgeText({ tabId, text: r[key] }); } catch (e) { /* ignore */ }
  }
});

/* ---------------------------------------------------------------- messages */

async function handle(m, sender) {
  switch (m.type) {
    case 'notify': {
      // Lets Clip Studio tell you a clip is ready while you're on another tab.
      if (!sender || !sender.tab) return { ok: false };
      const id = 'clip-' + Date.now();
      await chrome.storage.session.set({ ['notif' + id]: { tabId: sender.tab.id, windowId: sender.tab.windowId } });
      await chrome.notifications.create(id, {
        type: 'basic', iconUrl: 'icons/icon128.png', title: String(m.title || 'Elevix').slice(0, 80),
        message: String(m.message || '').slice(0, 200), priority: 1
      });
      return { ok: true };
    }
    case 'audio:start': {
      await ensureOffscreen();
      const r = await toOffscreen({ type: 'start', tabId: m.tabId, streamId: m.streamId, settings: m.settings });
      if (r && r.ok) await setBadge(m.tabId, r.settings);
      else await closeIfEmpty(r ? r.count : 0);
      return r;
    }
    case 'audio:update': {
      if (!(await hasOffscreen())) return { ok: false, active: false };
      const r = await toOffscreen({ type: 'update', tabId: m.tabId, settings: m.settings });
      if (r && r.ok) await setBadge(m.tabId, r.settings);
      return r;
    }
    case 'audio:status': {
      if (!(await hasOffscreen())) return { ok: true, active: false };
      return await toOffscreen({ type: 'status', tabId: m.tabId });
    }
    case 'audio:stop':
    case 'audio:ended': {
      await clearBadge(m.tabId);
      if (!(await hasOffscreen())) return { ok: true, active: false };
      const r = m.type === 'audio:stop' ? await toOffscreen({ type: 'stop', tabId: m.tabId }) : { count: m.count };
      await closeIfEmpty(r ? r.count : undefined);
      return { ok: true, active: false };
    }
    case 'open-tab': {
      if (typeof m.url === 'string' && /^https:\/\//i.test(m.url)) await chrome.tabs.create({ url: m.url, active: true });
      return { ok: true };
    }
    case 'download-url': {
      // A plain video file on the page (not a stream): Chrome downloads it itself, with your cookies.
      if (!sender || !sender.tab || typeof m.url !== 'string' || !/^https?:\/\//i.test(m.url)) return { ok: false, error: 'Not a downloadable address.' };
      const name = String(m.filename || 'video.mp4').replace(/[\\/:*?"<>|~\u0000-\u001f]+/g, '-').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 150) || 'video.mp4';
      const id = await chrome.downloads.download({ url: m.url, filename: name, conflictAction: 'uniquify' });
      return { ok: true, id };
    }
    default:
      return { ok: false, error: 'Unknown message' };
  }
}

chrome.notifications.onClicked.addListener(async (id) => {
  const key = 'notif' + id;
  const r = await chrome.storage.session.get(key);
  await chrome.storage.session.remove(key);
  chrome.notifications.clear(id);
  if (!r[key]) return;
  try {
    await chrome.windows.update(r[key].windowId, { focused: true });
    await chrome.tabs.update(r[key].tabId, { active: true });
  } catch (e) { /* tab was closed */ }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'background') return false;
  handle(msg, sender).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await chrome.storage.session.remove('badge' + tabId);
  if (!(await hasOffscreen())) return;
  try {
    const r = await toOffscreen({ type: 'stop', tabId }, 2);
    await closeIfEmpty(r ? r.count : undefined);
  } catch (e) { /* ignore */ }
});

/* --------------------------------------------------------------- shortcuts */

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-theme') return;
  const { appearance = {} } = await chrome.storage.local.get('appearance');
  if (appearance.mode && appearance.mode !== 'off') {
    await chrome.storage.local.set({ appearance: { ...appearance, lastMode: appearance.mode, mode: 'off' } });
  } else {
    await chrome.storage.local.set({ appearance: { ...appearance, mode: appearance.lastMode || 'dark' } });
  }
});

/* ------------------------------------------- Elevix Agent: daily theme schedules */

chrome.alarms.onAlarm.addListener(async (alarm) => {
  const s = await ElevixSchedule.fire(alarm.name);
  if (!s) return;
  try {
    await chrome.notifications.create("sched-" + Date.now(), {
      type: "basic", iconUrl: "icons/icon128.png", title: "Elevix",
      message: ElevixSchedule.MODE_NAMES[s.mode] + " mode is on now (" + ElevixSchedule.describe(s) + ").", priority: 0
    });
  } catch (e) { /* notifications off */ }
});

chrome.runtime.onStartup.addListener(() => { ElevixSchedule.rearmAll().catch(() => {}); });

/* ------------------------------------------------- inject into open tabs */

chrome.runtime.onInstalled.addListener(async () => {
  ElevixSchedule.rearmAll().catch(() => {});
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  for (const t of tabs) {
    try {
      // The data tap goes into the page's own world; it only sees videos that start loading from now on,
      // so a clip of an already-playing video asks for one refresh.
      await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['hook.js'], world: 'MAIN' });
      await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js', 'fastcut.js', 'clip.js', 'dl.js'] });
    } catch (e) { /* restricted page */ }
  }
});
