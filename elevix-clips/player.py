# The clip preview: a player that looks like the preview in Elevix's clip editor and plays only the saved part.
# Its bar starts at the clip's first second and ends at its last one. The picture and sound come from YouTube's
# own player, because the library keeps the link and the times, not a copy of the video.
import json

PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Clip preview</title><meta name="referrer" content="strict-origin-when-cross-origin">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: #0c0b18; color: #e7e9f6; font: 13px "Segoe UI", system-ui, sans-serif; overflow: hidden; }
  body { display: flex; flex-direction: column; }
  #stage { flex: 1; min-height: 0; position: relative; background: #000; }
  #stage iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
  #cover { position: absolute; inset: 0; background: #000 center/cover; cursor: pointer; border: 0; padding: 0; width: 100%; }
  #cover::before { content: ""; position: absolute; inset: 0; background: rgba(10,9,20,.35); } #cover[hidden] { display: none; }
  #big { position: absolute; left: 50%; top: 50%; width: 68px; height: 68px; margin: -34px 0 0 -34px; border-radius: 50%; display: grid; place-items: center; color: #fff;
    background: rgba(15,12,30,.6); border: 1px solid rgba(255,255,255,.28); backdrop-filter: blur(6px); box-shadow: 0 8px 24px rgba(0,0,0,.5); transition: transform .2s, background .2s; }
  #cover:hover #big { transform: scale(1.07); background: rgba(139,92,246,.7); }
  .wait #big svg { display: none; } .wait #big::after { content: ""; width: 26px; height: 26px; border-radius: 50%; border: 3px solid rgba(255,255,255,.25); border-top-color: #22d3ee; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(1turn); } }
  #bar { display: flex; align-items: center; gap: 10px; height: 46px; padding: 0 12px; background: #12121f; }
  #bar button { width: 30px; height: 30px; border-radius: 8px; display: grid; place-items: center; color: #e7e9f6; background: none; border: 0; padding: 0; cursor: pointer; flex: none; }
  #bar button:hover { background: rgba(255,255,255,.14); color: #fff; } #bar button.on { color: #22d3ee; } #bar button.off { color: #7d8299; }
  #time { font-weight: 650; color: #fff; font-variant-numeric: tabular-nums; white-space: nowrap; }
  #seek { -webkit-appearance: none; appearance: none; flex: 1; min-width: 0; height: 14px; margin: 0; background: none; cursor: pointer; }
  #seek::-webkit-slider-runnable-track { height: 4px; border-radius: 3px; background: linear-gradient(90deg,#22d3ee,#a78bfa) 0/var(--at,0%) 100% no-repeat, rgba(255,255,255,.22); }
  #seek::-webkit-slider-thumb { -webkit-appearance: none; width: 12px; height: 12px; margin-top: -4px; border-radius: 50%; background: #fff; box-shadow: 0 0 8px rgba(167,139,250,.9); }
  svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; } svg.fill { fill: currentColor; stroke: none; } #big svg { width: 28px; height: 28px; margin-left: 4px; }
  #note { position: absolute; inset: 0; display: grid; place-items: center; text-align: center; padding: 24px; background: #12121f; font-size: 14px; } #note[hidden] { display: none; }
</style></head><body>
<div id="stage"><div id="yt"></div>
  <button id="cover" aria-label="Play this clip"><span id="big"><svg class="fill" viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg></span></button>
  <div id="note" hidden></div></div>
<div id="bar">
  <button id="play" title="Play / pause (Space)" aria-label="Play or pause"></button>
  <span id="time"></span>
  <input id="seek" type="range" min="0" step="0.1" value="0" aria-label="Position in the clip">
  <button id="loop" class="off" title="Loop" aria-label="Loop"><svg viewBox="0 0 24 24"><path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/></svg></button>
  <button id="mute" title="Sound on / off" aria-label="Sound on or off"></button>
  <button id="full" title="Full screen" aria-label="Full screen"><svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg></button>
</div>
<script>
  const CLIP = __CLIP__;
  const $ = (id) => document.getElementById(id), length = CLIP.end - CLIP.start;
  const PLAY = '<svg class="fill" viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg>', PAUSE = '<svg class="fill" viewBox="0 0 24 24"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
  const SOUND = '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 9a4 4 0 0 1 0 6"/></svg>', SILENT = '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 10l4 4M21 10l-4 4"/></svg>';
  const clock = (s) => Math.floor(s / 60) + ':' + (s % 60 < 9.95 ? '0' : '') + (Math.floor(s % 60 * 10) / 10).toFixed(1);
  const note = (text) => { $('note').textContent = text; $('note').hidden = false; };
  let player, ready = false, wanted = CLIP.auto, dragging = false, loop = false, patience;

  function show(t) {
    if (!dragging) $('seek').value = t;
    $('seek').style.setProperty('--at', 100 * $('seek').value / length + '%');
    $('time').textContent = clock(+$('seek').value) + ' / ' + clock(length);
  }
  const at = () => player.getCurrentTime() - CLIP.start;
  const go = (t) => { player.seekTo(CLIP.start + t, true); show(t); };
  const playing = () => ready && player.getPlayerState() === 1;
  const waiting = (on) => $('stage').classList.toggle('wait', on);

  function start() {
    wanted = true;
    waiting(true);
    clearTimeout(patience); // never leave a cover in front of a question or message from YouTube
    patience = setTimeout(() => { if (!playing()) { waiting(false); $('cover').hidden = true; } }, 8000);
    if (!ready) return; // onReady starts it
    if (at() < -0.5 || at() >= length - 0.3) go(0);
    player.playVideo();
  }
  function toggle() { if (playing()) { wanted = false; player.pauseVideo(); } else start(); }
  function finish() { // the end of the clip, not of the video
    go(0);
    if (loop) return;
    wanted = false;
    player.pauseVideo();
    $('cover').hidden = false;
  }

  window.onYouTubeIframeAPIReady = () => {
    player = new YT.Player('yt', {
      host: 'https://www.youtube-nocookie.com', videoId: CLIP.video, width: '100%', height: '100%',
      playerVars: { start: CLIP.start, controls: 0, disablekb: 1, fs: 0, rel: 0, playsinline: 1, origin: location.origin },
      events: {
        onReady: () => { ready = true; if (wanted) start(); },
        onStateChange: (e) => {
          $('play').innerHTML = e.data === 1 ? PAUSE : PLAY;
          if (e.data === 1) { clearTimeout(patience); waiting(false); $('cover').hidden = true; }
          if (e.data === 0) finish();
        },
        onError: () => note('The owner of this video does not allow it to play outside YouTube. Use “Open in YouTube” below.')
      }
    });
  };
  setInterval(() => {
    if (!playing() || dragging) return;
    const t = at();
    if (t >= length - 0.05) finish(); else if (t < -1.5) go(0); else show(Math.max(0, t));
  }, 60);

  $('cover').onclick = start;
  $('play').onclick = toggle;
  $('seek').max = length;
  $('seek').oninput = () => { dragging = true; show(); };
  $('seek').onchange = () => { dragging = false; if (ready) go(Math.min(+$('seek').value, length - 0.3)); };
  $('loop').onclick = () => { loop = !loop; $('loop').className = loop ? 'on' : 'off'; };
  $('mute').onclick = () => { if (!ready) return; const off = !player.isMuted(); off ? player.mute() : player.unMute(); $('mute').innerHTML = off ? SILENT : SOUND; };
  $('full').onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen().catch(() => {});
  addEventListener('keydown', (e) => { if (e.key === ' ') { e.preventDefault(); toggle(); }
    if (e.key === 'Escape' && parent !== window) parent.document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); // closes the preview window
  });
  $('cover').style.backgroundImage = 'url(https://i.ytimg.com/vi/' + CLIP.video + '/hqdefault.jpg)';
  $('play').innerHTML = PLAY;
  $('mute').innerHTML = SOUND;
  waiting(CLIP.auto);
  show(0);
</script>
<script src="https://www.youtube.com/iframe_api" onerror="note('Could not reach YouTube. Check your internet connection.')"></script>
</body></html>"""


def player_page(clip: dict, auto: bool) -> str:
    data = json.dumps({"video": clip["video_id"], "start": clip["start"], "end": clip["end"], "auto": auto}).replace("<", "\\u003c")
    return PAGE.replace("__CLIP__", data)
