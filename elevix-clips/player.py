# The small player inside the dashboard. It plays only the saved part of a video: its slider starts at the
# clip's first second and ends at its last one. The video itself still comes from YouTube's own player.
import json

PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Clip player</title><meta name="referrer" content="strict-origin-when-cross-origin">
<style>
  html, body { margin: 0; height: 100%; background: #000; color: #eef0fa; font: 13px system-ui, sans-serif; overflow: hidden; }
  body { display: flex; flex-direction: column; }
  #video { flex: 1; min-height: 0; position: relative; } #video iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
  #bar { display: flex; align-items: center; gap: 10px; padding: 7px 12px; background: #12121f; }
  button { background: none; border: 0; color: inherit; font-size: 16px; line-height: 1; padding: 4px; cursor: pointer; }
  #seek { flex: 1; min-width: 0; accent-color: #8b5cf6; cursor: pointer; } #time { font-variant-numeric: tabular-nums; white-space: nowrap; color: #c9cce0; }
  #note { position: absolute; inset: 0; display: grid; place-items: center; text-align: center; padding: 20px; background: #12121f; } #note[hidden] { display: none; }
</style></head><body>
<div id="video"><div id="yt"></div><div id="note" hidden></div></div>
<div id="bar">
  <button id="play" aria-label="Play or pause">▶</button>
  <input id="seek" type="range" min="0" step="0.1" value="0" aria-label="Position in the clip">
  <span id="time"></span>
  <button id="mute" aria-label="Sound on or off">🔊</button>
  <button id="full" aria-label="Full screen">⛶</button>
</div>
<script>
  const CLIP = __CLIP__;
  const $ = (id) => document.getElementById(id), length = CLIP.end - CLIP.start;
  const clock = (s) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
  const note = (text) => { $('note').textContent = text; $('note').hidden = false; };
  const others = new BroadcastChannel('elevix-player'); // only one clip plays at a time
  // When the agent saves a clip, the dashboard redraws its cards. The clip that was playing then goes on from where it was.
  const PLACE = CLIP.video + CLIP.start + '-' + CLIP.end;
  let resume = 0;
  try { const p = JSON.parse(sessionStorage.getItem('place')); if (CLIP.auto && p.clip === PLACE && Date.now() - p.at < 3000) resume = Math.floor(p.t); } catch (e) { /* nothing was playing */ }
  let player, ready = false, dragging = false;

  function show(t) { if (!dragging) $('seek').value = t; $('time').textContent = clock(t) + ' / ' + clock(length); }
  const go = (t) => { player.seekTo(CLIP.start + t, true); show(t); };
  const playing = () => ready && player.getPlayerState() === 1;

  window.onYouTubeIframeAPIReady = () => {
    player = new YT.Player('yt', {
      host: 'https://www.youtube-nocookie.com', videoId: CLIP.video, width: '100%', height: '100%',
      playerVars: { start: CLIP.start + resume, end: CLIP.end, controls: 0, disablekb: 1, fs: 0, rel: 0, playsinline: 1, autoplay: CLIP.auto ? 1 : 0, origin: location.origin },
      events: {
        onReady: () => { ready = true; if (CLIP.auto) player.playVideo(); },
        onStateChange: (e) => { $('play').textContent = e.data === 1 ? '⏸' : '▶'; if (e.data === 1) others.postMessage('playing'); },
        onError: () => note('YouTube does not allow this video to play here. Use “Open in YouTube”.')
      }
    });
  };
  // Stay inside the clip: at its end, stop and go back to its first second
  setInterval(() => {
    if (!playing() || dragging) return;
    const t = player.getCurrentTime() - CLIP.start;
    if (t >= length - 0.1) { player.pauseVideo(); go(0); sessionStorage.removeItem('place'); } else if (t < -1.5) go(0); else {
      show(Math.max(0, t));
      if (CLIP.auto) sessionStorage.setItem('place', JSON.stringify({ clip: PLACE, t: Math.max(0, t), at: Date.now() }));
    }
  }, 100);

  $('play').onclick = () => {
    if (!ready) return;
    if (playing()) return player.pauseVideo();
    const t = player.getCurrentTime() - CLIP.start;
    if (t < 0 || t >= length - 0.3) go(0); // YouTube forgets the start and end once a clip is over
    player.playVideo();
  };
  $('seek').max = length;
  $('seek').oninput = () => { dragging = true; $('time').textContent = clock(+$('seek').value) + ' / ' + clock(length); };
  $('seek').onchange = () => { dragging = false; if (ready) go(Math.min(+$('seek').value, length - 0.5)); };
  $('mute').onclick = () => { if (!ready) return; const off = !player.isMuted(); off ? player.mute() : player.unMute(); $('mute').textContent = off ? '🔇' : '🔊'; };
  $('full').onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch(() => {});
  others.onmessage = () => { if (playing()) player.pauseVideo(); };
  show(resume);
</script>
<script src="https://www.youtube.com/iframe_api" onerror="note('Could not reach YouTube. Check your internet connection.')"></script>
</body></html>"""


def player_page(clip: dict, auto: bool) -> str:
    data = json.dumps({"video": clip["video_id"], "start": clip["start"], "end": clip["end"], "auto": auto}).replace("<", "\\u003c")
    return PAGE.replace("__CLIP__", data)
