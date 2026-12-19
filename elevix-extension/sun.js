/* Elevix Agent – sunrise / sunset helper, shared by the agent's tools (side panel) and the
   theme scheduler (background.js loads it with importScripts).

   Data comes from Open-Meteo (open-meteo.com): free, no API key, made for programs to use. */
(function (root) {
  'use strict';

  const GEO_URL = 'https://geocoding-api.open-meteo.com/v1/search';
  const SUN_URL = 'https://api.open-meteo.com/v1/forecast';

  async function getJson(url) {
    let res;
    try {
      res = await fetch(url);
    } catch (e) {
      throw new Error('Could not reach the Open-Meteo weather service. Check the internet connection and try again.');
    }
    if (!res.ok) throw new Error(`The Open-Meteo weather service answered with error ${res.status}. Try again in a minute.`);
    return res.json();
  }

  // "Paris" or "Paris, France" or "Paris, FR" -> one place
  async function findCity(text) {
    const parts = String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) throw new Error('No city given. Pass a city name, for example "Mumbai" or "Paris, France".');
    const [name, country] = parts;
    const data = await getJson(`${GEO_URL}?name=${encodeURIComponent(name)}&count=10&language=en&format=json`);
    let hits = data.results || [];
    if (country) {
      const c = country.toLowerCase();
      const narrowed = hits.filter((h) => (h.country || '').toLowerCase() === c || (h.country_code || '').toLowerCase() === c || (h.admin1 || '').toLowerCase() === c);
      if (narrowed.length) hits = narrowed;
    }
    if (!hits.length) throw new Error(`No place called "${text}" was found. Check the spelling, or add the country, for example "Paris, France".`);
    const h = hits[0];
    return { name: h.name, region: h.admin1 || '', country: h.country || h.country_code || '', latitude: h.latitude, longitude: h.longitude, timezone: h.timezone };
  }

  // Open-Meteo gives local times like "2026-12-19T17:58" plus the city's UTC offset: turn them into real moments.
  const toMs = (local, offsetSec) => Date.parse(local + ':00Z') - offsetSec * 1000;

  // Sunrise / sunset for today and the next 2 days at a place (from findCity).
  async function sunDays(place) {
    const d = await getJson(`${SUN_URL}?latitude=${place.latitude}&longitude=${place.longitude}&daily=sunrise,sunset&current=is_day&timezone=auto&forecast_days=3`);
    if (!d.daily || !d.daily.sunrise) throw new Error('The Open-Meteo weather service sent no sunrise / sunset data. Try again in a minute.');
    const off = d.utc_offset_seconds || 0;
    return {
      offsetSec: off,
      isDay: d.current ? d.current.is_day === 1 : null,
      days: d.daily.time.map((date, i) => ({ date, sunrise: toMs(d.daily.sunrise[i], off), sunset: toMs(d.daily.sunset[i], off) }))
    };
  }

  // The next sunrise or sunset (which = 'sunrise' | 'sunset') after now, as a moment in ms.
  async function nextSunEvent(place, which, after = Date.now()) {
    const s = await sunDays(place);
    const hit = s.days.map((d) => d[which]).find((t) => t > after + 30 * 1000);
    if (!hit) throw new Error(`Could not work out the next ${which}.`);
    return hit;
  }

  // Shows a moment as the local clock time in a city ("17:58").
  function clockIn(ms, offsetSec) {
    const d = new Date(ms + offsetSec * 1000);
    return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
  }

  // The next time the computer's own clock shows HH:MM.
  function nextClockTime(hhmm, after = Date.now()) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm).trim());
    if (!m || +m[1] > 23 || +m[2] > 59) throw new Error(`"${hhmm}" is not a time. Use 24-hour HH:MM, for example "23:00" or "07:30", or "sunset" / "sunrise".`);
    const t = new Date(after);
    t.setHours(+m[1], +m[2], 0, 0);
    if (t.getTime() <= after + 30 * 1000) t.setDate(t.getDate() + 1);
    return t.getTime();
  }

  root.ElevixSun = { findCity, sunDays, nextSunEvent, clockIn, nextClockTime };
})(typeof self !== 'undefined' ? self : this);
