/* Elevix Agent – daily theme schedules ("Warm mode every day at sunset in Mumbai").
   Shared by the agent's tools (side panel) and background.js, which switches the theme when an alarm rings.
   Needs sun.js. Schedules are kept in chrome.storage.local under "themeSchedules"; each one has a Chrome
   alarm named "elevix-sched:<id>" set for its next run. */
(function (root) {
  'use strict';

  const KEY = 'themeSchedules';
  const PREFIX = 'elevix-sched:';
  const MODE_NAMES = { off: 'Off (normal page)', dark: 'Dark', xdark: 'Extra Dark', warm: 'Warm' };
  const DAY = 24 * 60 * 60 * 1000;

  async function list() {
    const r = await chrome.storage.local.get(KEY);
    return Array.isArray(r[KEY]) ? r[KEY] : [];
  }
  const save = (all) => chrome.storage.local.set({ [KEY]: all });

  function describe(s) {
    const when = s.place ? `${s.at} in ${s.place.name}` : s.at;
    return `${MODE_NAMES[s.mode] || s.mode} every day at ${when}`;
  }

  // The next run after "after": the next sunset / sunrise at the place, or the next time the clock shows HH:MM.
  function nextRun(s, after = Date.now()) {
    if (s.at === 'sunset' || s.at === 'sunrise') return root.ElevixSun.nextSunEvent(s.place, s.at, after);
    return Promise.resolve(root.ElevixSun.nextClockTime(s.at, after));
  }

  async function arm(s, after) {
    s.next = await nextRun(s, after);
    await chrome.alarms.create(PREFIX + s.id, { when: s.next });
    return s;
  }

  async function add(mode, at, place) {
    const all = await list();
    // the same mode at the same moment replaces the old one instead of adding a copy
    const old = all.find((s) => s.mode === mode && s.at === at && (s.place && s.place.name) === (place && place.name));
    const s = { id: old ? old.id : String(Date.now()).slice(-6), mode, at, place: place || null };
    await arm(s);
    await save(all.filter((x) => x.id !== s.id).concat(s));
    return { schedule: s, replaced: !!old };
  }

  async function remove(id) {
    const all = await list();
    const gone = id === 'all' ? all : all.filter((s) => s.id === String(id));
    for (const s of gone) await chrome.alarms.clear(PREFIX + s.id);
    await save(all.filter((s) => !gone.includes(s)));
    return gone;
  }

  // Switches the theme on every page, the same way the popup does.
  async function applyMode(mode) {
    const { appearance = {} } = await chrome.storage.local.get('appearance');
    const next = { ...appearance, mode };
    if (mode === 'off' && appearance.mode && appearance.mode !== 'off') next.lastMode = appearance.mode;
    await chrome.storage.local.set({ appearance: next });
  }

  // Called by background.js when an alarm rings.
  async function fire(alarmName) {
    if (!alarmName.startsWith(PREFIX)) return null;
    const id = alarmName.slice(PREFIX.length);
    const all = await list();
    const s = all.find((x) => x.id === id);
    if (!s) return null;
    await applyMode(s.mode);
    try {
      await arm(s, Date.now());
    } catch (e) { // offline at sunset: try again same time tomorrow
      s.next = Date.now() + DAY;
      await chrome.alarms.create(PREFIX + s.id, { when: s.next });
    }
    await save(all.map((x) => (x.id === s.id ? s : x)));
    return s;
  }

  // After Chrome restarts: make sure every schedule still has an alarm in the future.
  async function rearmAll() {
    const all = await list();
    for (const s of all) {
      const alarm = await chrome.alarms.get(PREFIX + s.id);
      if (alarm && alarm.scheduledTime > Date.now()) continue;
      try { await arm(s); } catch (e) { s.next = Date.now() + DAY; await chrome.alarms.create(PREFIX + s.id, { when: s.next }); }
    }
    await save(all);
  }

  root.ElevixSchedule = { list, add, remove, fire, rearmAll, applyMode, describe, MODE_NAMES };
})(typeof self !== 'undefined' ? self : this);
