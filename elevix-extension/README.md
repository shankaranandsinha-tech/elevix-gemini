# Elevix

*Elevate the user experience.* A Manifest V3 Chrome extension: dark modes, a sound booster and equalizer, instant video clips, and video / live-stream downloads. (It was called Lumisonic before version 1.4; the folder keeps that name so an installed copy keeps working.)

**Appearance** – Dark, Extra Dark (true black) and Warm (blue-light filter) on almost any site, with brightness / contrast / warmth / dimming sliders, a per-site on/off switch and automatic "skip sites that are already dark". Shortcut: `Alt+Shift+D` toggles the last used mode.

**Sound Booster** – 0–200 % volume for the current tab, live output meter, soft limiter to keep loud boosts clean.

**Advanced sound options** – 10-band equalizer (32 Hz – 16 kHz, ±12 dB) with live spectrum, draggable handles, preamp, 16 presets (Flat, Bass Boost, Treble Boost, Vocal, Rock, Pop, Hip-Hop, Electronic, Dance, Jazz, Classical, Acoustic, Loudness, Podcast, Cinema, Bass Reducer) and your own saved presets.

**Clip Studio** – a **Clip** button appears right on the video (inside YouTube's control bar, or floating on the video's top-right corner on other sites). It opens a timeline editor: drag the handles to choose the section (or drag the whole selection), scroll to zoom, type exact times, press `I` / `O` to set start / end at the playhead, preview, then **Create clip**. The clip is cut straight from the video the player has already downloaded, so it's ready in **seconds**, with no playing or recording. When it's done you can download it, use the system Share sheet, or jump to X, Facebook, Instagram, TikTok, WhatsApp, Reddit, LinkedIn or Telegram (the clip is saved and the upload page opens – drag the file in).

**Live streams** (YouTube Live, Twitch, Kick and other players built on Media Source Extensions) – the same Clip button opens a live editor. The timeline ends at **LIVE** and keeps growing, times read as "-0:30" (how long ago), and **Last 10 s / 30 s / 1 min / 2 min / 5 min** chips keep the selection glued to the live moment, so one click clips "what just happened". The stream keeps playing while the clip is cut, and live clips are named after the time they happened.

**Download** – a **Download** button sits next to the Clip button (in YouTube's control bar, or floating on the video beside Clip elsewhere; the popup has a button and an on/off switch too). Pick a quality and Elevix saves the whole video as an **MP4** (or the sound alone as **M4A**). On YouTube you get every quality the video has, from 144p to 4K, with YouTube's own file sizes, and **the download runs in the background**: your video keeps playing, and you can pause, seek or even open another video in the same tab while it works (a 10:34 video took 40 s in testing). Elsewhere you get the quality the player streams, smaller re-encoded sizes, and audio only. The panel shows progress, size, speed and time left. Its ⌄ button hides it into a small pill ("34 % · 120 MB") that keeps counting while you browse the page; click the pill to bring the panel back.

**Live stream recording** – on a live stream the same panel records. **Start from**: *Stream start* (as far back as the stream can be rewound, fetched at full speed until it catches up with live), *Since you opened it* (everything Elevix has kept; not on YouTube, which has *Stream start*), or *Now*. On YouTube and Twitch the recording runs in the background, so you can keep watching, pause or rewind without affecting it. On Twitch you also get all of Twitch's qualities (Source / 1080p60 down to 160p, and audio only), copied as they are. **Stop**: *When the stream ends*, *At the live point* (just up to the moment you pressed Start), or *After 15 min – 6 hours*. The stop rule can be changed while it records. **Save so far** saves a copy without stopping; **Stop & save** ends it. While recording, the pill reads "● REC 12:34 · 450 MB".

**Preview** – videos get the same preview section as live streams (below). It sits above the timeline and shows exactly your selection while the video on the page stays paused where it was. Dragging a handle or typing a time shows that exact frame, and Play (or `Space`) plays just the clip, looping, with sound. A part the player hasn't loaded yet is loaded first (at download speed, the same way a clip is cut), then played. Moving or playing the page's own video still works: the preview follows where you moved it, and stops when the page's video plays. Plain video files (a page playing an .mp4 directly) are previewed from a second copy of the file. Players whose video Elevix can't read keep the old preview, which plays the clip in the page's player.

**Live preview** – the live editor has its own preview player, like Twitch's clip editor. It plays your selection with sound from the video Elevix has kept, so the stream behind it is never paused or rewound (only muted while the preview plays). Dragging a handle or typing a time shows that exact frame. Play/pause (or `Space`) loops the clip, and you can scrub inside it, turn the loop off or mute it. Starting a preview on a "Last N" selection freezes it, so the clip you watch is the clip you get. On YouTube, a part older than what's kept shows **Load this part**, which fetches it from the stream's rewind first.

## Install

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and pick this `lumisonic` folder
4. Pin the extension from the puzzle-piece menu

Already-open tabs get the theme engine automatically; if a page says "Reload page", refresh it once.

## Notes

* The booster/EQ uses Chrome's `tabCapture` API, so it works on anything that makes sound in a tab (YouTube, Spotify Web, Netflix, Meet…). Chrome shows its "tab is being captured" indicator while it is on – that is expected.
* Audio is per tab: open the popup on the tab you want and move the slider (or flip the Sound Booster switch). Switch it off to hand audio back to Chrome untouched.
* Chrome internal pages (`chrome://`, the Web Store) can't be themed or captured.
* Dark modes use CSS filters with images/video/background photos re-inverted, which is what makes it work on so many sites. Sites with an exotic layout may look slightly different – use the **This site** switch to exclude them.

* **How fast cutting works:**
  * Streaming sites play video by feeding small pieces of the file to the browser (Media Source Extensions). `hook.js` runs in the page and keeps a copy of each piece as the player loads it.
  * `fastcut.js` reads those pieces (fragmented MP4 and WebM; H.264, VP9, AV1, HEVC video; AAC and Opus audio). It decodes just your section and re-encodes it to an **MP4 (H.264 + AAC)** using Chrome's built-in hardware codecs (WebCodecs).
  * A 10-second 480p YouTube clip took about 1.2 s in testing.
  * The thin cyan strip above the timeline shows what is already downloaded. If your section isn't, the editor says so. Elevix then has the player fetch it at full download speed: it jumps the player along, muted and paused, and puts it back afterwards. This takes about a second per 20 seconds of video, and waits out YouTube ads.
  * Plain video files (`<video src="…mp4">`) are cut from the file itself, fetching only the part you picked.
  * Clips can be up to 30 minutes. Long clips at Original size use a lot of memory while they're cut; pick a file size to keep them light.
* **How live clipping works:**
  * Elevix keeps everything the stream has played since you opened the page (up to about 640 MB, dropping the oldest first). Anything in that window can be clipped instantly; the cyan strip shows it.
  * **YouTube Live** keeps up to 12 hours you can rewind. Picking an older part makes the player jump back, fetch it at download speed, and then return to live.
  * A streamer can turn rewinding off. YouTube's seek bar still spans the whole stream then, so Elevix asks YouTube's player instead: on such a stream it offers only **Now** and says why. If a rewind ever brings nothing, the recording switches to the live moment after about 12 seconds and says so, instead of waiting.
  * **Twitch and Kick** run their player inside a background worker (the Amazon IVS player). `hook.js` wraps that worker at page start so its video data can be read too. These players can't rewind, so you can clip what's been playing since you opened the page.
  * On Twitch, ad breaks are left out of the timeline.
  * If the page was open before Elevix was installed or updated, the editor switches to **Record from now**. You pick a length, and it records the next N seconds as they play, without pausing or seeking the stream. Refresh once to get instant clipping.
* **How downloading works:**
  * It uses the same copied video pieces as clipping. **Original quality is not re-encoded**: the pieces are put into a standard MP4 as they are, so a download is as sharp as the stream and is limited only by download speed. In testing, a 30-second test video saved in about 9 seconds.
  * The file is written as it goes and kept in Chrome's disk-backed storage, not memory, so long videos and many-hour live recordings are fine. Files over 4 GB use 64-bit MP4 offsets.
  * **YouTube (videos and live streams):** YouTube's servers send video only to a player, and only around the spot where it's playing; a session that asks for far more is told to wait. So Elevix opens a **second, hidden copy of the watch page** in the same tab. Its player is always silent. For a video it **plays at 2×** (the fastest speed in YouTube's own speed menu, set only in that hidden page, not in your settings) and is hopped ahead in short jumps as soon as 2 s have come in: YouTube's server sends a playing player much more per request than a paused one. In testing this method reached about **40–50× real time**, against 3–35× for the paused-player hopping used before 1.4.5: a 3-hour video at 360p ran at about 30× (3× before), a 2:35 song saved as **Audio only** in about 6 s, and in 1080p60 in about 9 s. For **Audio only**, the hidden player first drops to its lowest picture quality to save data; since 1.4.6 the download waits for the player to report the video's length again after that switch (before, it could miss it and stay at 0% even with the whole file fetched). When everything is in, the hidden player pauses so YouTube's autoplay doesn't move on. A live stream's earlier part is still fetched with a paused player in short jumps (the first 10 minutes of a 4-hour live stream in about 40 s). Your own player is never paused, seeked or switched.
    * It switches only the hidden player to the quality you picked, so the whole file is in that quality, and then puts YouTube's saved quality setting back.
    * The hidden page sits through YouTube's ads like any player; the panel says so while it waits. An ad no longer counts against the 2-minute start-up limit (up to 10 minutes of ads), so a long ad before the video doesn't end the download any more.
    * The hidden page is a real YouTube page view, so it may show in your watch history.
    * It's closed when the download finishes. It lives in the tab, so closing or reloading the tab ends it (Chrome asks first).
  * **Twitch live streams:** Twitch's player can't rewind a live stream, but most channels save the broadcast while it's running: a video that grows about 10–20 s behind live. Its pieces sit on Twitch's video servers (the ones its player loads to show a past broadcast). Depending on the channel they are MP4 fragments or MPEG-TS (`.ts`) files; Elevix reads both, H.264 picture with AAC sound. Elevix reads that saved copy directly, a few pieces at a time, and writes them into the MP4 as they come. It keeps following it until the stream ends, then saves on its own.
    * Speed is set by your connection: in testing, a 2 h 7 min stream at 160p caught up in about 30 s, and 1080p60 ran at 82 Mbit/s (about 11× real time on that line).
    * It doesn't use the player at all, so ads, pausing, switching quality or even moving to another channel in the same tab don't affect the file, and Twitch's ad breaks aren't in it.
    * **Stop & save** waits a few seconds (the saved copy is a little behind what you see), so the file runs right up to the moment you pressed it.
    * A channel that doesn't save its broadcasts, or keeps them for subscribers only, can't be fetched from its start: the panel says so, and recording works from the player as before (*Since you opened it* or *Now*).
  * **Videos on other sites:** Elevix walks the page's player through the video (paused and muted, or playing muted at 4× for players that only load while playing), then puts it back where you were.
  * **Lower sizes** on other sites are re-encoded to H.264 with Chrome's hardware encoder; the sound is always copied untouched. A video in a format MP4 can't hold is re-encoded too.
  * If the player switches quality part way through (other sites), the file holds both formats and plays straight through.
  * **Live recordings:** a stretch the stream never sent (a stall or reconnect) is closed up so picture and sound stay in sync; Twitch's stitched-in ads are left out. A recording ends by itself when the stream ends (or nothing arrives for 45 seconds while it's playing).
  * Keep the tab open while it works (closing or leaving it asks first); you can switch to other tabs. On sites other than YouTube, opening another video in the same tab stops the download and saves what it has.
  * Plain video files (`<video src="…mp4">`) are handed straight to Chrome's own downloader.
* **Refresh once after installing or updating.** Elevix has to be on the page before the player starts loading. On a tab that was already open, the editor offers **Refresh page** (or real-time recording instead).
* **Real-time recording is only a fallback.** It's used when the video data can't be read (e.g. a video file on another server that blocks reading it), for browsers without WebCodecs, or when you choose **Record instead**. It plays the part muted and captures it, carries on if the page pauses it, and can pop the video into a mini player so you can switch tabs.
* **DRM-protected video** (Netflix, Prime, Disney+ etc.) is refused; its data is encrypted.
* Respect the video owner's rights when you share clips. Downloading from YouTube is against YouTube's Terms of Service.
* **File size:** choose Original, 100 MB, 25 MB, 20 MB or 10 MB in the clip editor; it remembers your last choice.
  * It sets the bitrate and, when needed, the resolution (e.g. 1080p → 480p) and frame rate (60 → 30 fps) so the picture stays as sharp as possible.
  * If the first pass lands over the limit, Elevix re-encodes a bit smaller automatically. That only takes seconds, because nothing is re-played.
  * Very long clips at 10 MB will look rough, and the editor tells you so.
  * **Original** keeps the source resolution and frame rate.
  * The clip can only be as sharp as what the player loaded. On YouTube, pick a higher quality in the ⚙ menu first, and the editor reminds you when the source is below 720p.
* **Uploading:** the sites' real upload APIs need a registered developer app per platform, so Elevix opens each site's upload page with the clip already saved instead of logging in for you.
* After updating the extension, click the reload icon on `chrome://extensions` and refresh open tabs. Until a tab is refreshed, the new version takes over its YouTube **Clip** and **Download** buttons (an older copy still downloading keeps its button until it's done), and the popup shows **Waiting…** while a busy page is slow to answer instead of getting stuck on "Loading".

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Extension manifest |
| `content.js` | Theme engine injected in pages |
| `hook.js` | Runs in the page itself (main world): copies the video pieces the player loads, including inside player workers (Twitch/Kick); reads YouTube's qualities and sizes and sets its quality for downloads; keeps the hidden download page silent |
| `fastcut.js` | Fast-cut engine: keeps those pieces, parses MP4/WebM, decodes and re-encodes with WebCodecs, writes the MP4; the live editor's preview player; the download / live-recording engine (streaming MP4 writer); opens and runs YouTube's hidden download page; reads Twitch's saved copy of a live broadcast |
| `icons/` | The Elevix logo at 16, 32, 48 and 128 px (the toolbar icon and the popup header) |
| `clip.js` | Clip button, timeline editor, real-time fallback recorder, share panel |
| `dl.js` | Download button, quality picker, live recording options, progress panel and hide/show pill |
| `background.js` | Service worker: audio routing, badge, shortcut, opening upload pages, handing plain video files to Chrome's downloader |
| `offscreen.html/js` | Web Audio graph (boost, EQ, limiter, analyser) |
| `popup.html/css/js` | The UI |
| `shared.js` | EQ bands and presets shared by popup and engine |
