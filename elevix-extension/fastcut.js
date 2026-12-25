/* Elevix – Fast Cut engine (content-script world).
   Keeps the video pieces the player already downloaded (sent by hook.js), and turns a chosen section into
   an MP4 (H.264 + AAC) with the browser's hardware video decoder/encoder (WebCodecs). A clip is ready
   in seconds: nothing is re-played or screen-recorded. Exposes window.ElevixCut for clip.js. */
(() => {
  'use strict';
  // Also runs in one kind of frame: the hidden copy of a YouTube page that a download uses (see frameAgent).
  const DLF = window.top !== window && /^elevixdl:[\w-]{20,}$/.test(window.name || '') && location.origin === 'https://www.youtube.com' &&
    !!location.ancestorOrigins && location.ancestorOrigins.length === 1 && location.ancestorOrigins[0] === 'https://www.youtube.com';
  if ((window.top !== window && !DLF) || window.ElevixCut) return;

  const LIMIT = 640 * 1024 * 1024;           // memory budget for kept video data
  const td = new TextDecoder();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmtClock = (t) => {
    t = Math.max(0, Math.floor(t || 0));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  };
  const u16 = (b, o) => (b[o] << 8) | b[o + 1];
  const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const i32 = (b, o) => (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
  const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
  const cc4 = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  const hex2 = (n) => n.toString(16).padStart(2, '0');
  const pad2 = (n) => String(n).padStart(2, '0');
  const toU8 = (x) => (ArrayBuffer.isView(x) ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength) : new Uint8Array(x)).slice();
  const cancelErr = () => Object.assign(new Error('cancel'), { cancel: true });

  /* ------------------------------------------------------------------ byte queue */

  class ByteQueue {
    constructor() { this.c = []; this.len = 0; this.off = 0; this.pos = 0; }
    push(u) { if (u.length) { this.c.push(u); this.len += u.length; } }
    peek(n, at = 0) {
      if (n < 0 || at + n > this.len) return null;
      if (n === 0) return new Uint8Array(0);
      let i = 0, o = this.off + at;
      while (o >= this.c[i].length) { o -= this.c[i].length; i++; }
      if (o + n <= this.c[i].length) return this.c[i].subarray(o, o + n);
      const out = new Uint8Array(n);
      let w = 0;
      while (w < n) {
        const ch = this.c[i], k = Math.min(n - w, ch.length - o);
        out.set(ch.subarray(o, o + k), w);
        w += k; i++; o = 0;
      }
      return out;
    }
    take(n) { const out = this.peek(n); this.skip(n); return out; }
    skip(n) {
      n = Math.min(n, this.len);
      this.len -= n; this.pos += n;
      let o = this.off + n;
      while (this.c.length && o >= this.c[0].length) { o -= this.c[0].length; this.c.shift(); }
      this.off = this.c.length ? o : 0;
    }
  }

  /* ------------------------------------------------------------- codec strings */

  function av1String(c) {
    if (!c || c.length < 4) return 'av01.0.08M.08';
    const prof = c[1] >> 5, lvl = c[1] & 31, tier = c[2] >> 7 ? 'H' : 'M';
    const depth = (c[2] >> 5) & 1 ? 12 : (c[2] >> 6) & 1 ? 10 : 8;
    return `av01.${prof}.${pad2(lvl)}${tier}.${pad2(depth)}`;
  }
  function vp9String(c) { // vpcC payload (full box)
    if (!c || c.length < 7) return 'vp09.00.41.08';
    return `vp09.${pad2(c[4])}.${pad2(c[5] || 41)}.${pad2((c[6] >> 4) || 8)}`;
  }
  function vp9FromFrame(d) {
    const b = d[0];
    if (b >> 6 !== 2) return 'vp09.00.41.08';
    const p = ((b >> 5) & 1) | (((b >> 4) & 1) << 1);
    return p >= 2 ? `vp09.0${p}.41.10` : `vp09.0${p}.41.08`;
  }
  function hevcString(f, h) {
    if (!h || h.length < 13) return null;
    const b1 = h[1];
    let compat = u32(h, 2), rev = 0;
    for (let i = 0; i < 32; i++) { rev = (rev << 1) | (compat & 1); compat >>>= 1; }
    rev >>>= 0;
    const cons = Array.from(h.subarray(6, 12));
    while (cons.length && !cons[cons.length - 1]) cons.pop();
    return `${f}.${['', 'A', 'B', 'C'][b1 >> 6]}${b1 & 31}.${rev.toString(16)}.${b1 & 32 ? 'H' : 'L'}${h[12]}${cons.length ? '.' + cons.map((x) => x.toString(16)).join('.') : ''}`;
  }
  function parseEsds(b) { // esds full-box payload
    const out = { codec: 'mp4a.40.2', asc: null };
    let o = 4;
    const len = () => { let n = 0; for (let i = 0; i < 4; i++) { const x = b[o++]; n = (n << 7) | (x & 127); if (!(x & 128)) break; } return n; };
    while (o < b.length) {
      const tag = b[o++], l = len(), end = o + l;
      if (tag === 3) { o += 2; const fl = b[o++]; if (fl & 128) o += 2; if (fl & 64) o += 1 + b[o]; if (fl & 32) o += 2; continue; }
      if (tag === 4) { const oti = b[o]; if (oti === 0x6b || oti === 0x69) out.codec = 'mp3'; o += 13; continue; }
      if (tag === 5 && out.codec !== 'mp3') {
        out.asc = b.slice(o, end);
        let aot = out.asc[0] >> 3;
        if (aot === 31 && out.asc.length > 1) aot = 32 + (((out.asc[0] & 7) << 3) | (out.asc[1] >> 5));
        out.codec = 'mp4a.40.' + aot;
      }
      o = end;
    }
    return out;
  }
  function opusHeadFromDops(d) {
    const ch = d[1], fam = d[10], extra = fam ? 2 + ch : 0;
    const h = new Uint8Array(19 + extra);
    h.set([79, 112, 117, 115, 72, 101, 97, 100]);
    h[8] = 1; h[9] = ch;
    h[10] = d[3]; h[11] = d[2];
    h[12] = d[7]; h[13] = d[6]; h[14] = d[5]; h[15] = d[4];
    h[16] = d[9]; h[17] = d[8]; h[18] = fam;
    if (extra) h.set(d.subarray(11, 11 + extra), 19);
    return h;
  }
  function opusDur(p) {
    if (!p || !p.length) return 0;
    const toc = p[0], c = toc >> 3;
    const fd = c < 12 ? [10, 20, 40, 60][c & 3] : c < 16 ? [10, 20][c & 1] : [2.5, 5, 10, 20][c & 3];
    const k = toc & 3, n = k === 0 ? 1 : k === 3 ? (p[1] & 63) : 2;
    return (fd * n) / 1000;
  }

  /* ---------------------------------------------------------------- MP4 parsing */

  function boxes(b, start, end, cb) {
    let o = start;
    while (o + 8 <= end) {
      let size = u32(b, o), hdr = 8;
      const type = cc4(b, o + 4);
      if (size === 1) { if (o + 16 > end) break; size = u64(b, o + 8); hdr = 16; }
      else if (size === 0) size = end - o;
      if (size < hdr || o + size > end) break;
      if (cb(type, o + hdr, o + size, o) === false) break;
      o += size;
    }
  }
  function findBox(b, start, end, path) {
    let cur = [start, end];
    for (const p of path) {
      let hit = null;
      boxes(b, cur[0], cur[1], (t, s, e) => { if (t === p) { hit = [s, e]; return false; } return true; });
      if (!hit) return null;
      cur = hit;
    }
    return cur;
  }

  function sampleEntry(b, type, s, e, handler) {
    const c = { kind: handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : 'other', encrypted: false };
    let child;
    if (c.kind === 'video') { c.width = u16(b, s + 24); c.height = u16(b, s + 26); child = s + 78; }
    else if (c.kind === 'audio') {
      const ver = u16(b, s + 8);
      c.channels = u16(b, s + 16);
      c.sampleRate = u32(b, s + 24) >>> 16;
      child = s + 28 + (ver === 1 ? 16 : ver === 2 ? 36 : 0);
    } else return c;
    let fmt = type;
    if (type === 'encv' || type === 'enca') c.encrypted = true;
    const box = {};
    boxes(b, child, e, (t, cs, ce) => {
      if (t === 'sinf') { c.encrypted = true; const fr = findBox(b, cs, ce, ['frma']); if (fr) fmt = cc4(b, fr[0]); }
      else box[t] = b.slice(cs, ce);
      return true;
    });
    if ((fmt === 'avc1' || fmt === 'avc3') && box.avcC) { c.codec = 'avc1.' + hex2(box.avcC[1]) + hex2(box.avcC[2]) + hex2(box.avcC[3]); c.description = box.avcC; }
    else if ((fmt === 'hvc1' || fmt === 'hev1') && box.hvcC) { c.codec = hevcString(fmt, box.hvcC); c.description = box.hvcC; }
    else if (fmt === 'vp09') { c.codec = vp9String(box.vpcC); if (box.vpcC) c.vpcC = box.vpcC; }
    else if (fmt === 'vp08') c.codec = 'vp8';
    else if (fmt === 'av01') { c.codec = av1String(box.av1C); if (box.av1C) c.description = box.av1C; }
    else if (fmt === 'mp4a' && box.esds) { const r = parseEsds(box.esds); c.codec = r.codec; if (r.asc) c.description = r.asc; }
    else if (fmt === 'Opus' && box.dOps) { c.codec = 'opus'; c.description = opusHeadFromDops(box.dOps); }
    else if (fmt === '.mp3') c.codec = 'mp3';
    else c.codec = null;
    c.format = fmt;
    return c;
  }

  function parseTrak(b, s, e) {
    const tk = findBox(b, s, e, ['tkhd']);
    const md = findBox(b, s, e, ['mdia']);
    if (!tk || !md) return null;
    const id = u32(b, tk[0] + (b[tk[0]] === 1 ? 20 : 12));
    const mh = findBox(b, md[0], md[1], ['mdhd']);
    const hd = findBox(b, md[0], md[1], ['hdlr']);
    const ts = mh ? u32(b, mh[0] + (b[mh[0]] === 1 ? 20 : 12)) : 90000;
    const handler = hd ? cc4(b, hd[0] + 8) : '';
    const sd = findBox(b, md[0], md[1], ['minf', 'stbl', 'stsd']);
    let cfg = null;
    if (sd) boxes(b, sd[0] + 8, sd[1], (t, cs, ce) => { cfg = sampleEntry(b, t, cs, ce, handler); return false; });
    let shift = 0;
    const el = findBox(b, s, e, ['edts', 'elst']);
    if (el && u32(b, el[0] + 4) > 0) {
      const v1 = b[el[0]] === 1;
      const mt = v1 ? u64(b, el[0] + 16) : i32(b, el[0] + 12);
      if (mt > 0 && mt < 2 ** 40) shift = mt / ts;
    }
    return { id, timescale: ts || 90000, handler, cfg, stbl: findBox(b, md[0], md[1], ['minf', 'stbl']), buf: b, shift };
  }

  function parseMoov(b, s, e) {
    const tracks = new Map(), trex = new Map();
    boxes(b, s, e, (t, cs, ce) => {
      if (t === 'trak') { const tr = parseTrak(b, cs, ce); if (tr) tracks.set(tr.id, tr); }
      else if (t === 'mvex') boxes(b, cs, ce, (t2, s2) => {
        if (t2 === 'trex') trex.set(u32(b, s2 + 4), { dur: u32(b, s2 + 12), size: u32(b, s2 + 16), flags: u32(b, s2 + 20) });
        return true;
      });
      return true;
    });
    for (const [id, tr] of tracks) tr.trex = trex.get(id) || { dur: 0, size: 0, flags: 0 };
    return tracks;
  }

  function parseMoof(b, s, e, moofStart, tracks, nextDts) {
    const out = [];
    let prevEnd = null;
    boxes(b, s, e, (t, cs, ce) => {
      if (t !== 'traf') return true;
      let tf = null, tfdt = null;
      const truns = [];
      boxes(b, cs, ce, (t2, s2, e2) => {
        if (t2 === 'tfhd') {
          const fl = u32(b, s2) & 0xffffff;
          let o = s2 + 4;
          tf = { fl, id: u32(b, o) }; o += 4;
          if (fl & 1) o += 8;
          if (fl & 2) o += 4;
          if (fl & 8) { tf.dur = u32(b, o); o += 4; }
          if (fl & 16) { tf.size = u32(b, o); o += 4; }
          if (fl & 32) { tf.flags = u32(b, o); o += 4; }
        } else if (t2 === 'tfdt') tfdt = b[s2] === 1 ? u64(b, s2 + 4) : u32(b, s2 + 4);
        else if (t2 === 'trun') truns.push(s2);
        return true;
      });
      if (!tf) return true;
      const tr = tracks.get(tf.id);
      if (!tr) return true;
      const dDur = tf.dur != null ? tf.dur : tr.trex.dur;
      const dSize = tf.size != null ? tf.size : tr.trex.size;
      const dFlags = tf.flags != null ? tf.flags : tr.trex.flags;
      const base = (tf.fl & 0x20000) || prevEnd == null ? moofStart : prevEnd;
      let dts = tfdt != null ? tfdt : (nextDts.get(tf.id) || 0);
      let pos = null;
      for (const rs of truns) {
        const ver = b[rs], fl = u32(b, rs) & 0xffffff;
        let o = rs + 4;
        const n = u32(b, o); o += 4;
        if (fl & 1) { pos = base + i32(b, o); o += 4; } else if (pos == null) pos = base;
        let first = null;
        if (fl & 4) { first = u32(b, o); o += 4; }
        for (let i = 0; i < n; i++) {
          let dur = dDur, size = dSize, flags = i === 0 && first != null ? first : dFlags, cto = 0;
          if (fl & 0x100) { dur = u32(b, o); o += 4; }
          if (fl & 0x200) { size = u32(b, o); o += 4; }
          if (fl & 0x400) { flags = u32(b, o); o += 4; }
          if (fl & 0x800) { cto = ver === 0 ? u32(b, o) : i32(b, o); if (cto > 0x7fffffff) cto -= 4294967296; o += 4; }
          out.push({ id: tf.id, off: pos, size, dts, pts: dts + cto, dur, key: !((flags >> 16) & 1) });
          pos += size; dts += dur;
        }
      }
      nextDts.set(tf.id, dts);
      prevEnd = pos;
      return true;
    });
    return out;
  }

  class Mp4Stream {
    constructor(onFrame) { this.q = new ByteQueue(); this.tracks = new Map(); this.pending = []; this.nextDts = new Map(); this.onFrame = onFrame; }
    reset() { this.q = new ByteQueue(); this.pending = []; }
    push(u, ctx) {
      this.q.push(u);
      for (;;) {
        const h = this.q.peek(8);
        if (!h) return;
        let size = u32(h, 0), hdr = 8;
        const type = cc4(h, 4);
        if (size === 1) { const h2 = this.q.peek(16); if (!h2) return; size = u64(h2, 8); hdr = 16; }
        if (size < hdr || size > 1.5e9 || !/^[\x20-\x7e]{4}$/.test(type)) { this.reset(); return; }
        if (this.q.len < size) return;
        const start = this.q.pos;
        const box = this.q.take(size);
        if (type === 'moov') this.tracks = parseMoov(box, hdr, size);
        else if (type === 'moof') this.pending = parseMoof(box, hdr, size, start, this.tracks, this.nextDts);
        else if (type === 'mdat') this.emit(box, start + hdr, start + size, hdr, ctx);
      }
    }
    emit(box, payStart, payEnd, hdr, ctx) {
      for (const s of this.pending) {
        if (s.off < payStart || s.off + s.size > payEnd) continue;
        const tr = this.tracks.get(s.id);
        if (!tr || !tr.cfg) continue;
        const ts = tr.timescale, at = s.off - payStart + hdr;
        this.onFrame(tr.cfg, { pts: s.pts / ts, dts: s.dts / ts, dur: s.dur / ts, key: tr.cfg.kind === 'audio' || s.key, data: box.subarray(at, at + s.size) }, ctx);
      }
      this.pending = [];
    }
  }

  /* --------------------------------------------------------------- WebM parsing */

  const SEGMENT = 0x18538067, CLUSTER = 0x1F43B675, INFO = 0x1549A966, TRACKS = 0x1654AE6B;
  const TIMECODE = 0xE7, SIMPLEBLOCK = 0xA3, BLOCKGROUP = 0xA0;

  function vint(b, o, keepMarker) {
    const x = b[o];
    if (x === undefined) return null;
    let len = 1, mask = 0x80;
    while (len <= 8 && !(x & mask)) { len++; mask >>= 1; }
    if (len > 8) return [-1, 1, false];
    if (o + len > b.length) return null;
    let v = keepMarker ? x : x & (mask - 1);
    let ones = (x & (mask - 1)) === mask - 1;
    for (let i = 1; i < len; i++) { v = v * 256 + b[o + i]; if (b[o + i] !== 255) ones = false; }
    return [v, len, ones];
  }
  function ebml(b, s, e, cb) {
    let o = s;
    while (o < e) {
      const id = vint(b, o, true);
      if (!id || id[0] < 0) break;
      const sz = vint(b, o + id[1], false);
      if (!sz || sz[0] < 0) break;
      const ds = o + id[1] + sz[1], de = sz[2] ? e : Math.min(e, ds + sz[0]);
      if (cb(id[0], ds, de) === false) break;
      o = de;
    }
  }
  const ebUint = (b, s, e) => { let v = 0; for (let i = s; i < e; i++) v = v * 256 + b[i]; return v; };
  const ebFloat = (b, s, e) => { const dv = new DataView(b.buffer, b.byteOffset + s, e - s); return e - s === 4 ? dv.getFloat32(0) : e - s === 8 ? dv.getFloat64(0) : 0; };
  const ebStr = (b, s, e) => td.decode(b.subarray(s, e)).replace(/\0+$/, '');

  function webmTracks(b) {
    const out = new Map();
    ebml(b, 0, b.length, (id, cs, ce) => {
      if (id !== 0xAE) return true;
      const t = { num: 0, type: 0, codecId: '', priv: null, defDur: 0, enc: false, w: 0, h: 0, sr: 0, ch: 0 };
      ebml(b, cs, ce, (id2, s2, e2) => {
        if (id2 === 0xD7) t.num = ebUint(b, s2, e2);
        else if (id2 === 0x83) t.type = ebUint(b, s2, e2);
        else if (id2 === 0x86) t.codecId = ebStr(b, s2, e2);
        else if (id2 === 0x63A2) t.priv = b.slice(s2, e2);
        else if (id2 === 0x23E383) t.defDur = ebUint(b, s2, e2);
        else if (id2 === 0x6D80) ebml(b, s2, e2, (i3, s3, e3) => { if (i3 === 0x6240) ebml(b, s3, e3, (i4) => { if (i4 === 0x5035) t.enc = true; return true; }); return true; });
        else if (id2 === 0xE0) ebml(b, s2, e2, (i3, s3, e3) => {
          if (i3 === 0xB0) t.w = ebUint(b, s3, e3);
          else if (i3 === 0xBA) t.h = ebUint(b, s3, e3);
          else if (i3 === 0x55B0) { // Colour: the container's word on range/matrix wins over a silent bitstream
            t.color = {};
            ebml(b, s3, e3, (i4, s4, e4) => {
              const k = { 0x55B1: 'mc', 0x55B9: 'range', 0x55BA: 'tc', 0x55BB: 'cp' }[i4];
              if (k) t.color[k] = ebUint(b, s4, e4);
              return true;
            });
          }
          return true;
        });
        else if (id2 === 0xE1) ebml(b, s2, e2, (i3, s3, e3) => { if (i3 === 0xB5) t.sr = ebFloat(b, s3, e3); else if (i3 === 0x9F) t.ch = ebUint(b, s3, e3); return true; });
        return true;
      });
      out.set(t.num, t);
      return true;
    });
    return out;
  }
  function webmCfg(t) {
    const c = { kind: t.type === 1 ? 'video' : t.type === 2 ? 'audio' : 'other', encrypted: t.enc, width: t.w, height: t.h, sampleRate: Math.round(t.sr) || 48000, channels: t.ch || 2, codec: null, defDur: t.defDur ? t.defDur / 1e9 : 0 };
    const col = t.color;
    if (c.kind === 'video' && col) c.color = col;
    if (c.kind === 'video' && col && (col.range === 1 || col.range === 2)) {
      const cs = { fullRange: col.range === 2 };
      const P = { 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020', 12: 'smpte432' }[col.cp];
      const T = { 1: 'bt709', 6: 'smpte170m', 8: 'linear', 13: 'iec61966-2-1', 16: 'pq', 18: 'hlg' }[col.tc];
      const M = { 0: 'rgb', 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020-ncl' }[col.mc];
      if (P) cs.primaries = P;
      if (T) cs.transfer = T;
      if (M) cs.matrix = M;
      c.colorSpace = cs;
    }
    const p = t.priv;
    switch (t.codecId) {
      case 'V_VP9': c.vp9 = true; break;
      case 'V_VP8': c.codec = 'vp8'; break;
      case 'V_AV1': c.codec = av1String(p); if (p) c.description = p; break;
      case 'V_MPEG4/ISO/AVC': if (p) { c.codec = 'avc1.' + hex2(p[1]) + hex2(p[2]) + hex2(p[3]); c.description = p; } break;
      case 'V_MPEGH/ISO/HEVC': if (p) { c.codec = hevcString('hvc1', p); c.description = p; } break;
      case 'A_OPUS': c.codec = 'opus'; if (p) c.description = p; break;
      case 'A_VORBIS': c.codec = 'vorbis'; if (p) c.description = p; break;
      case 'A_AAC': c.codec = p ? 'mp4a.40.' + (p[0] >> 3) : 'mp4a.40.2'; if (p) c.description = p; break;
      default: break;
    }
    return c;
  }

  class WebmStream {
    constructor(onFrame) { this.q = new ByteQueue(); this.cfgs = new Map(); this.scale = 1e6; this.cluster = 0; this.onFrame = onFrame; }
    reset() { this.q = new ByteQueue(); }
    resync() {
      const all = this.q.peek(this.q.len);
      for (let i = 1; i + 4 <= all.length; i++) {
        if ((all[i] === 0x1F && all[i + 1] === 0x43 && all[i + 2] === 0xB6 && all[i + 3] === 0x75) ||
            (all[i] === 0x1A && all[i + 1] === 0x45 && all[i + 2] === 0xDF && all[i + 3] === 0xA3)) { this.q.skip(i); return true; }
      }
      this.q.skip(Math.max(0, all.length - 3));
      return false;
    }
    push(u, ctx) {
      this.q.push(u);
      for (;;) {
        const h = this.q.peek(Math.min(12, this.q.len));
        if (!h || h.length < 2) return;
        const id = vint(h, 0, true);
        if (!id) return;
        if (id[0] < 0 || id[1] > 4) { if (!this.resync()) return; continue; }
        const sz = vint(h, id[1], false);
        if (!sz || sz[0] < 0) { if (h.length >= 12) { if (!this.resync()) return; continue; } return; }
        const hdr = id[1] + sz[1], tag = id[0];
        if (tag === SEGMENT || tag === CLUSTER) { this.q.skip(hdr); continue; }
        if (sz[2]) { this.q.skip(hdr); continue; }
        if (sz[0] > 256 * 1024 * 1024) { if (!this.resync()) return; continue; }
        if (this.q.len < hdr + sz[0]) return;
        if (tag === SIMPLEBLOCK || tag === BLOCKGROUP || tag === TIMECODE || tag === INFO || tag === TRACKS) {
          this.element(tag, this.q.take(hdr + sz[0]).subarray(hdr), ctx);
        } else this.q.skip(hdr + sz[0]);
      }
    }
    element(tag, b, ctx) {
      if (tag === TIMECODE) this.cluster = ebUint(b, 0, b.length);
      else if (tag === INFO) ebml(b, 0, b.length, (id, s, e) => { if (id === 0x2AD7B1) this.scale = ebUint(b, s, e) || 1e6; return true; });
      else if (tag === TRACKS) { this.cfgs = new Map(); for (const [n, t] of webmTracks(b)) this.cfgs.set(n, webmCfg(t)); }
      else if (tag === SIMPLEBLOCK) this.block(b, null, ctx);
      else {
        let blk = null, ref = false, dur = null;
        ebml(b, 0, b.length, (id, s, e) => { if (id === 0xA1) blk = b.subarray(s, e); else if (id === 0xFB) ref = true; else if (id === 0x9B) dur = ebUint(b, s, e); return true; });
        if (blk) this.block(blk, { key: !ref, dur }, ctx);
      }
    }
    block(b, grp, ctx) {
      const tn = vint(b, 0, false);
      if (!tn || b.length < tn[1] + 3) return;
      const cfg = this.cfgs.get(tn[0]);
      if (!cfg) return;
      let o = tn[1];
      const rel = ((b[o] << 8) | b[o + 1]) << 16 >> 16, flags = b[o + 2];
      o += 3;
      const key = grp ? grp.key : !!(flags & 0x80);
      const lacing = (flags >> 1) & 3;
      let frames;
      if (!lacing) frames = [b.subarray(o)];
      else {
        const n = b[o++] + 1, sizes = [];
        if (lacing === 1) {
          for (let i = 0; i < n - 1; i++) { let s = 0, x; do { x = b[o++]; s += x; } while (x === 255 && o < b.length); sizes.push(s); }
        } else if (lacing === 3) {
          const each = Math.floor((b.length - o) / n);
          for (let i = 0; i < n - 1; i++) sizes.push(each);
        } else {
          const f = vint(b, o, false); if (!f) return;
          o += f[1]; sizes.push(f[0]);
          let last = f[0];
          for (let i = 1; i < n - 1; i++) {
            const d = vint(b, o, false); if (!d) return;
            o += d[1]; last += d[0] - (Math.pow(2, 7 * d[1] - 1) - 1); sizes.push(last);
          }
        }
        frames = [];
        for (const s of sizes) { frames.push(b.subarray(o, o + s)); o += s; }
        frames.push(b.subarray(o));
      }
      let t = ((this.cluster + rel) * this.scale) / 1e9;
      const gd = grp && grp.dur != null && frames.length === 1 ? (grp.dur * this.scale) / 1e9 : 0;
      for (const d of frames) {
        const dur = cfg.defDur || (cfg.codec === 'opus' ? opusDur(d) : 0) || gd;
        if (cfg.vp9 && !cfg.codec && key) cfg.codec = vp9FromFrame(d);
        this.onFrame(cfg, { pts: t, dts: t, dur, key: cfg.kind === 'audio' || key, data: d }, ctx);
        t += dur;
      }
    }
  }

  /* ---------------------------------------------------------------------- store */

  const store = { ms: new Map(), sb: new Map(), bytes: 0, gen: 0, ver: 0, act: 0, tapped: false, early: null, workers: 0, listeners: new Set(), protect: null, adr: new Map() };
  const isYT = /(^|\.)youtube\.com$/.test(location.hostname);
  const isTwitch = /(^|\.)twitch\.tv$/.test(location.hostname);

  function contentKey(href) {
    try {
      const u = new URL(href || location.href);
      if (/(^|\.)youtube\.com$/.test(u.hostname)) {
        const id = u.searchParams.get('v') || (u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/) || [])[1];
        if (id) return 'yt:' + id;
      }
      u.hash = '';
      return 'pg:' + u.href;
    } catch (e) { return 'pg:' + location.href; }
  }
  const adNow = () => !!document.querySelector('#movie_player.ad-showing');

  function msRec(id, href) {
    let m = store.ms.get(id);
    if (!m) { m = { id, key: contentKey(href), url: null, dur: NaN, sbs: [], ad: false, encrypted: false, seen: false, worker: false, last: 0 }; store.ms.set(id, m); }
    return m;
  }

  // Twitch stitches ads into the live stream itself: note which stretches of the stream played as ads,
  // so clips leave them out. (YouTube ads come as a separate stream and are skipped per MediaSource.)
  const TWITCH_AD = '[data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"]';
  if (isTwitch) {
    setInterval(() => {
      if (!store.tapped || !document.querySelector(TWITCH_AD)) return;
      const v = [...document.querySelectorAll('video')].find((x) => x.srcObject && !x.paused);
      if (!v) return;
      const key = contentKey(location.href), t = v.currentTime;
      const list = store.adr.get(key) || [];
      list.push([t - 0.6, t + 0.6]);
      store.adr.set(key, mergeRanges(list, 0.7));
      store.ver++;
    }, 400);
  }

  function makeParser(rec, mime, first) {
    const onFrame = (cfg, f, ctx) => addFrame(rec, cfg, f, ctx);
    const isWebm = /webm|matroska/i.test(mime || '') ||
      (!mime && first && first.length >= 4 && ((first[0] === 0x1A && first[1] === 0x45) || (first[0] === 0x1F && first[1] === 0x43)));
    return isWebm ? new WebmStream(onFrame) : new Mp4Stream(onFrame);
  }

  function addFrame(rec, cfg, f, ctx) {
    if (cfg.kind !== 'video' && cfg.kind !== 'audio') return;
    f.pts += ctx.tso; f.dts += ctx.tso;
    if (f.pts < ctx.aws - 1e-3 || f.pts >= ctx.awe) return;
    if (cfg.encrypted) rec.ms.encrypted = true;
    const k = cfg.kind;
    const tr = rec.kinds[k] || (rec.kinds[k] = { kind: k, gops: [], cur: null, fdur: k === 'audio' ? 0.02 : 1 / 30, last: null });
    if (tr.last && f.pts > tr.last.pts && f.pts - tr.last.pts < 0.5) tr.fdur = tr.fdur * 0.8 + (f.pts - tr.last.pts) * 0.2;
    if (!(f.dur > 0)) f.dur = tr.fdur;
    let g = tr.cur;
    // pictures missing in the middle (the player skipped some): what follows can't be decoded until the next keyframe
    const hole = k === 'video' && g && tr.last && f.dts - tr.last.dts > Math.max(0.35, tr.fdur * 4);
    const disc = !g || hole || g.cfg !== cfg || f.pts < g.start - 0.5 || f.pts > g.end + (k === 'audio' ? 0.25 : 2.5);
    const split = k === 'video' ? f.key : g && g.end - g.start >= 1;
    if (disc || split) {
      if (k === 'video' && !f.key) { tr.cur = null; return; } // a GOP has to begin with its keyframe
      const prev = !disc ? g : null;
      g = { cfg, kind: k, frames: [], start: f.pts, end: f.pts + f.dur, gen: ++store.gen, bytes: 0, ms: rec.ms, prevG: prev, w: cfg.width || 0, h: cfg.height || 0 };
      tr.gops.push(g);
      tr.cur = g;
    }
    g.frames.push(f);
    if (f.pts + f.dur > g.end) g.end = f.pts + f.dur;
    g.bytes += f.data.length;
    store.bytes += f.data.length;
    tr.last = f;
    store.ver++;
  }

  function evict() {
    if (store.bytes <= LIMIT) return;
    const curKey = contentKey(location.href), all = [];
    for (const r of store.sb.values()) for (const tr of Object.values(r.kinds)) for (const g of tr.gops) all.push([g, tr]);
    all.sort((a, b) => ((a[0].ms.key === curKey) - (b[0].ms.key === curKey)) || (a[0].gen - b[0].gen));
    const p = store.protect, q = store.dlProtect;
    for (const [g, tr] of all) {
      if (store.bytes <= LIMIT * 0.85) break;
      if (g === tr.cur) continue;
      if (p && g.ms.key === p.key && g.end > p.s - 5 && g.start < p.e + 5) continue;
      if (q && g.ms.key === q.key && g.end > q.s && g.start < q.e) continue; // a download hasn't saved it yet
      const i = tr.gops.indexOf(g);
      if (i >= 0) tr.gops.splice(i, 1);
      store.bytes -= g.bytes;
      g.frames = []; g.dead = true;
    }
    store.ver++;
  }

  function onTap(m) {
    if (m.t === 'reply') { const fn = calls.get(m.id); if (fn) { calls.delete(m.id); fn(m.res); } return; }
    if (m.t === 'boot') { store.early = !!m.early; store.ver++; return; }
    if (m.t === 'worker') { store.workers++; store.ver++; return; }
    store.tapped = true;
    if (m.t === 'ms') { const r = msRec(m.ms, m.href); if (m.worker) r.worker = true; return; }
    if (m.t === 'url') { msRec(m.ms).url = m.url; return; }
    if (m.t === 'sb') {
      const ms = m.ms ? msRec(m.ms) : msRec('orphan:' + contentKey(location.href), location.href);
      const rec = { id: m.sb, ms, mime: m.mime, parser: null, kinds: {} };
      ms.sbs.push(rec);
      store.sb.set(m.sb, rec);
      return;
    }
    const rec = store.sb.get(m.sb);
    if (!rec) return;
    if (m.t === 'data') {
      const u = new Uint8Array(m.buf);
      const ms = rec.ms;
      if (!ms.seen) { ms.seen = true; ms.key = String(ms.id).startsWith('orphan:') ? ms.key : contentKey(m.href); ms.ad = adNow(); }
      if (m.dur > 0) ms.dur = m.dur;
      ms.last = ++store.act;
      if (!rec.parser) rec.parser = makeParser(rec, rec.mime, u);
      try { rec.parser.push(u, { tso: m.tso || 0, aws: m.aws || 0, awe: m.awe == null ? Infinity : m.awe }); }
      catch (e) { rec.parser.reset(); }
      evict();
      for (const fn of [...store.listeners]) fn();
    } else if (m.t === 'abort') {
      if (rec.parser) rec.parser.reset();
      for (const tr of Object.values(rec.kinds)) tr.cur = null;
    } else if (m.t === 'ctype') {
      rec.mime = m.mime;
      rec.parser = null;
      for (const tr of Object.values(rec.kinds)) tr.cur = null;
    }
  }

  // Hand hook.js (page world) a private channel. Done once; hook.js says hello in case it loads after us.
  // The same channel carries a few questions only the page's world can answer (YouTube's quality menu).
  let handed = false, tapPort = null, callSeq = 0;
  const calls = new Map();
  function handPort() {
    if (handed) return;
    handed = true;
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => { try { onTap(e.data); } catch (err) { /* ignore */ } };
    tapPort = ch.port1;
    window.postMessage({ __elevix: 'tap-port' }, '*', [ch.port2]);
  }
  function pageCall(cmd, args, ms = 2500) {
    return new Promise((res) => {
      if (!tapPort) return res(null);
      const id = ++callSeq;
      const to = setTimeout(() => { calls.delete(id); res(null); }, ms); // an older hook.js doesn't answer
      calls.set(id, (r) => { clearTimeout(to); res(r); });
      try { tapPort.postMessage({ cmd, id, args: args || {} }); } catch (e) { clearTimeout(to); calls.delete(id); res(null); }
    });
  }
  addEventListener('message', (e) => { if (e.source === window && e.data && e.data.__elevix === 'tap-hello') handPort(); });
  handPort();

  /* ------------------------------------------------------------ range maths */

  function mergeRanges(list, tol = 0.3) {
    list.sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [a, b] of list) {
      const l = out[out.length - 1];
      if (l && a <= l[1] + tol) l[1] = Math.max(l[1], b);
      else out.push([a, b]);
    }
    return out;
  }
  function intersect(A, B) {
    const out = [];
    let i = 0, j = 0;
    while (i < A.length && j < B.length) {
      const a = Math.max(A[i][0], B[j][0]), b = Math.min(A[i][1], B[j][1]);
      if (b > a) out.push([a, b]);
      if (A[i][1] < B[j][1]) i++; else j++;
    }
    return out;
  }
  function subtract(base, cut) {
    let out = base.map((r) => r.slice());
    for (const [a, b] of cut) {
      const next = [];
      for (const [x, y] of out) {
        if (b <= x || a >= y) { next.push([x, y]); continue; }
        if (a > x) next.push([x, a]);
        if (b < y) next.push([b, y]);
      }
      out = next;
    }
    return out;
  }
  const inWin = (win, t) => win.some(([a, b]) => t >= a - 1e-6 && t < b);

  /* ---------------------------------------------------- element → kept data */

  // A worker-fed player (Twitch, Kick) shows its video through a MediaSourceHandle instead of a blob: URL.
  const isHandle = (v) => !!(v && v.srcObject && ((typeof MediaSourceHandle !== 'undefined' && v.srcObject instanceof MediaSourceHandle) ||
    (v.srcObject.constructor && v.srcObject.constructor.name === 'MediaSourceHandle')));

  function groupFor(v) {
    const src = (v && (v.currentSrc || v.src)) || '';
    const all = [...store.ms.values()];
    if (isHandle(v)) {
      // The handle can't be matched to its MediaSource from here: use the busiest worker stream of this page.
      const key = contentKey(location.href);
      const ws = all.filter((m) => m.worker && m.seen && !m.ad).sort((a, b) => b.last - a.last);
      const cur = ws.find((m) => m.key === key) || (ws[0] && store.act - ws[0].last < 400 ? ws[0] : null);
      return cur ? { cur, list: [cur] } : null;
    }
    const cur = all.find((m) => m.url && m.url === src);
    const d = v ? v.duration : NaN;
    if (cur) {
      // A live stream keeps one timeline per MediaSource, so only a VOD may merge several (quality switches).
      if (isLive(v)) return { cur, list: [cur] };
      const list = all.filter((m) => m === cur || (!m.ad && m.key === cur.key && (!(m.dur > 0) || !(d > 0) || Math.abs(m.dur - d) < 1.5)));
      return { cur, list };
    }
    const key = contentKey(location.href);
    const orphans = all.filter((m) => String(m.id).startsWith('orphan:') && m.key === key);
    return orphans.length ? { cur: null, list: orphans } : null;
  }
  const tracksOf = (g, kind) => g.list.flatMap((m) => m.sbs.map((r) => r.kinds[kind]).filter(Boolean));

  function coverage(tracks) {
    const list = [];
    for (const tr of tracks) for (const g of tr.gops) list.push([g.start, g.end]);
    return mergeRanges(list);
  }

  function fpsOf(g) {
    if (!g || g.frames.length < 3) return 30;
    const p = g.frames.map((f) => f.pts).sort((a, b) => a - b);
    const d = [];
    for (let i = 1; i < p.length; i++) if (p[i] - p[i - 1] > 1e-4) d.push(p[i] - p[i - 1]);
    if (!d.length) return 30;
    d.sort((a, b) => a - b);
    return Math.min(120, Math.max(5, 1 / d[d.length >> 1]));
  }

  // Picks, for every moment of [s,e), the sharpest (then newest) piece of video kept, and returns decode runs.
  function choose(tracks, s, e) {
    const cands = [];
    for (const tr of tracks) for (const g of tr.gops) if (g.end > s && g.start < e && g.frames.length) cands.push(g);
    cands.sort((a, b) => (b.w * b.h - a.w * a.h) || (b.gen - a.gen));
    const taken = [], acc = [];
    for (const g of cands) {
      const free = subtract([[Math.max(g.start, s), Math.min(g.end, e)]], taken).filter(([a, b]) => b - a > 1e-3);
      if (!free.length) continue;
      acc.push({ g, win: free });
      taken.push(...free);
      taken.sort((a, b) => a[0] - b[0]);
    }
    acc.sort((a, b) => a.g.start - b.g.start);
    const segs = [];
    for (const x of acc) {
      const l = segs[segs.length - 1];
      if (l && x.g.prevG === l.gops[l.gops.length - 1] && x.g.cfg === l.cfg) { l.gops.push(x.g); l.win.push(...x.win); }
      else segs.push({ cfg: x.g.cfg, gops: [x.g], win: x.win.slice() });
    }
    return { segs, covered: mergeRanges(taken.map((r) => r.slice()), 0.25) };
  }

  // A blob: URL we never saw being made for a MediaSource is either a plain file (readable) or a
  // MediaSource made before Elevix loaded (needs a refresh). Find out once, in the background.
  const blobKind = new Map();
  function probeBlob(src) {
    if (blobKind.has(src)) return blobKind.get(src);
    blobKind.set(src, 'probing');
    fetch(src, { headers: { Range: 'bytes=0-15' } })
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject()))
      .then(() => 'file', () => 'reload')
      .then((k) => { blobKind.set(src, k); store.ver++; });
    return 'probing';
  }

  /* ------------------------------------------------------------- live streams */

  // YouTube gives a live stream a large, growing duration instead of Infinity; its player marks it as live.
  function isLive(v) {
    if (!v) return false;
    if (v.duration === Infinity) return true;
    return isYT && !!document.querySelector('#movie_player .ytp-time-display.ytp-live');
  }

  const lastEnd = (r) => { let x = -Infinity; for (let i = 0; i < r.length; i++) x = Math.max(x, r.end(i)); return x; };

  // How far back the player itself can still rewind this live stream (DVR), in the video's own time.
  // YouTube's seek bar counts in the stream's clock. At the live head its end matches the newest buffered
  // moment, which gives a steady offset; its "now" value lags seconds behind a seek, so it's only a fallback.
  const ytOff = { src: '', off: NaN };
  // Whether YouTube lets this live stream be rewound at all: its streamer can turn that off, and then the
  // seek bar still spans the whole stream although the player can't go back. Asked from the page's world.
  const ytDvr = new Map(); // video id → true / false
  let ytDvrAsk = 0;
  const ytVid = () => { const k = contentKey(location.href); return k.startsWith('yt:') ? k.slice(3) : ''; };
  function noteYtDvr(info) { if (info && info.id && typeof info.dvr === 'boolean') ytDvr.set(info.id, info.dvr); }
  function dvrWindow(v) {
    if (isYT) {
      const id = ytVid();
      if (id && ytDvr.get(id) === false) return null;
      if (id && !ytDvr.has(id) && Date.now() - ytDvrAsk > 2000) { ytDvrAsk = Date.now(); pageCall('yt:info').then(noteYtDvr); }
      const mp = document.querySelector('#movie_player');
      const pb = mp && mp.querySelector('.ytp-progress-bar');
      if (!pb) return null;
      const lo = parseFloat(pb.getAttribute('aria-valuemin')), hi = parseFloat(pb.getAttribute('aria-valuemax'));
      const now = parseFloat(pb.getAttribute('aria-valuenow'));
      if (!(hi - lo > 60) || !isFinite(now)) return null;
      const newest = Math.max(v.buffered.length ? lastEnd(v.buffered) : 0, v.currentTime);
      const src = v.currentSrc || v.src || '';
      if (mp.querySelector('.ytp-live-badge.ytp-live-badge-is-livehead')) { ytOff.src = src; ytOff.off = hi - newest; }
      const off = ytOff.src === src && isFinite(ytOff.off) ? ytOff.off : now - v.currentTime;
      return [lo - off + 15, Math.max(hi - off, newest)]; // 15 s spare: the bar moves in steps of several seconds
    }
    const s = v.seekable;
    if (!s || !s.length) return null;
    const a = s.start(s.length - 1), b = s.end(s.length - 1);
    if (!(b - a > 30 && b - a < 86400)) return null; // IVS players report 0…2^30: not a real window
    // With no window set by the player (hls.js etc. set one), Chrome reports 0…end of buffer for an infinite
    // duration — that's only what's already buffered, not something the player can fetch again.
    if (a < 0.5 && v.buffered.length && Math.abs(b - lastEnd(v.buffered)) < 1) return null;
    return [a, b];
  }

  // Everything the clip editor needs to show a live stream: its newest moment, the oldest one
  // that can be clipped (kept by Elevix or still rewindable in the player), and the rewind window.
  function liveInfo(v) {
    if (!isLive(v)) return { live: false };
    const st = status(v);
    const got = st.ok && st.ranges.length ? [st.ranges[0][0], st.ranges[st.ranges.length - 1][1]] : null;
    const buf = v.buffered && v.buffered.length ? lastEnd(v.buffered) : -Infinity;
    const edge = Math.max(got ? got[1] : -Infinity, buf, v.currentTime || 0);
    const dvr = dvrWindow(v);
    const lo = Math.min(got ? got[0] : edge, dvr ? dvr[0] : edge);
    return { live: true, edge, lo, dvr, got, atEdge: edge - v.currentTime < 15 };
  }

  // Back to the live moment (after rewinding to fetch an older part).
  function goLive(v) {
    const b = isYT && document.querySelector('#movie_player .ytp-live-badge');
    if (b && !b.classList.contains('ytp-live-badge-is-livehead') && !b.disabled) { b.click(); return; }
    const d = dvrWindow(v);
    const end = d ? d[1] : (v.buffered.length ? lastEnd(v.buffered) : v.currentTime);
    if (end - v.currentTime > 3) v.currentTime = Math.max(0, end - 1.5);
  }

  let cache = { ver: -1, v: null, src: '', st: null };
  function status(v) {
    if (!v) return { ok: false, reason: 'none' };
    const src = v.currentSrc || v.src || '';
    if (cache.v === v && cache.ver === store.ver && cache.src === src) return cache.st;
    let st;
    const g = groupFor(v);
    if (!g) {
      // Worker-fed player we have no data for: we either arrived after it started (refresh) or can't reach it.
      if (isHandle(v)) st = { ok: false, reason: store.early ? 'blocked' : 'reload' };
      // A blob: URL can be a whole file (fast cut can read it) or a MediaSource opened before Elevix was
      // loaded (needs one refresh); probeBlob tells them apart and reports 'probing' for the few ms it takes.
      else st = { ok: false, reason: !src ? 'none' : !src.startsWith('blob:') ? 'file' : probeBlob(src) };
    } else {
      const vt = tracksOf(g, 'video'), at = tracksOf(g, 'audio');
      if (!vt.length) st = { ok: false, reason: g.cur ? 'empty' : 'reload' };
      else {
        let ranges = at.length ? intersect(coverage(vt), coverage(at)) : coverage(vt);
        const ads = g.cur && store.adr.get(g.cur.key);
        if (ads) ranges = subtract(ranges, ads).filter(([a, b]) => b - a > 0.05);
        let best = null;
        for (const tr of vt) for (const x of tr.gops) if (!best || x.gen > best.gen) best = x;
        st = { ok: true, ranges, hasAudio: at.length > 0, encrypted: g.list.some((m) => m.encrypted), w: best ? best.w : 0, h: best ? best.h : 0, fps: fpsOf(best), codec: best && best.cfg.codec };
      }
    }
    cache = { ver: store.ver, v, src, st };
    return st;
  }

  // Source picture size and frame rate of the data that will be used for [s,e).
  function sourceInfo(v, s, e) {
    const g = groupFor(v);
    if (!g) return null;
    let best = null;
    for (const tr of tracksOf(g, 'video')) for (const x of tr.gops) if (x.end > s && x.start < e && x.frames.length && (!best || x.w * x.h > best.w * best.h || (x.w * x.h === best.w * best.h && x.gen > best.gen))) best = x;
    return best ? { w: best.w, h: best.h, fps: fpsOf(best), codec: best.cfg.codec } : null;
  }

  function missing(v, s, e) {
    const st = status(v);
    if (!st.ok) return [[s, e]];
    return subtract([[s, e]], st.ranges).filter(([a, b]) => b - a > 0.25);
  }

  function waitData(ms) {
    return new Promise((res) => {
      let done = false;
      const fin = (x) => { if (done) return; done = true; store.listeners.delete(fn); clearTimeout(to); res(x); };
      const fn = () => fin(true);
      const to = setTimeout(() => fin(false), ms);
      store.listeners.add(fn);
    });
  }

  // Gets the player to download any part of [s,e) it hasn't yet, at network speed (no real-time playback).
  async function prepare(v, s, e, o = {}) {
    const cancelled = o.cancelled || (() => false), onProgress = o.onProgress || (() => {});
    let miss = missing(v, s, e);
    if (!miss.length) return;
    const li = liveInfo(v);
    if (li.live && !(li.dvr && miss.every(([a, b]) => a >= li.dvr[0] - 1 && b <= li.dvr[1] + 1))) {
      throw new Error(li.dvr
        ? 'That part is older than this stream can be rewound. Pick a part inside the timeline’s cyan strip.'
        : 'Part of that wasn’t kept — this player can’t rewind, so Elevix only has the stream since you opened it (and not while it was paused). Pick a part inside the cyan strip.');
    }
    const total = miss.reduce((a, [x, y]) => a + y - x, 0);
    const t0 = v.currentTime, wasPaused = v.paused, wasMuted = v.muted;
    store.protect = { key: contentKey(location.href), s, e };
    let best = total, lastGain = Date.now(), lastData = Date.now(), kicked = 0;
    try {
      v.muted = true;
      v.currentTime = Math.max(0, miss[0][0] - 0.5);
      for (;;) {
        if (cancelled()) throw cancelErr();
        while (adNow()) { if (cancelled()) throw cancelErr(); await sleep(300); lastGain = lastData = Date.now(); }
        if (await waitData(500)) lastData = Date.now();
        miss = missing(v, s, e);
        const left = miss.reduce((a, [x, y]) => a + y - x, 0);
        onProgress(Math.max(0, Math.min(1, 1 - left / total)));
        if (!miss.length) break;
        if (left < best - 0.05) { best = left; lastGain = Date.now(); }
        // The player stops once its buffer goal is reached: move it to the edge of what's missing.
        if (Date.now() - lastData > 800) {
          const edge = Math.max(0, miss[0][0] - 0.5);
          if (Math.abs(v.currentTime - edge) > 0.4) v.currentTime = edge;
          else if (kicked < 3 && v.paused) { kicked++; v.play().catch(() => {}); setTimeout(() => { if (!cancelled()) v.pause(); }, 1500); }
          lastData = Date.now();
        }
        if (Date.now() - lastGain > 15000) throw new Error('The player stopped loading that part of the video. Press play for a moment, then try again.');
      }
    } finally {
      try {
        if (li.live && li.atEdge) { goLive(v); if (!wasPaused) v.play().catch(() => {}); } // a live viewer goes back to live
        else { v.pause(); v.currentTime = t0; if (!wasPaused) v.play().catch(() => {}); }
        v.muted = wasMuted;
      } catch (err) { /* ignore */ }
    }
  }

  function jobFromPlayer(v, s, e) {
    const g = groupFor(v);
    if (!g) throw new Error('No video data kept for this player yet.');
    if (g.list.some((m) => m.encrypted)) throw new Error('This video is protected (DRM), so it can’t be clipped.');
    const vc = choose(tracksOf(g, 'video'), s, e);
    const at = tracksOf(g, 'audio');
    const ac = at.length ? choose(at, s - 0.12, e) : null;
    if (!vc.segs.length) throw new Error('No video data for this part yet.');
    store.protect = { key: contentKey(location.href), s, e };
    const info = sourceInfo(v, s, e) || { w: 1280, h: 720, fps: 30 };
    return { s, e, segs: vc.segs, audio: ac ? ac.segs : null, w: info.w, h: info.h, fps: info.fps, src: 'player' };
  }

  /* --------------------------------------------------------- progressive files */

  function fileError(msg) { return Object.assign(new Error(msg || 'This site doesn’t let its video file be read directly.'), { fallback: true }); }

  function makeFetcher(url) {
    let whole = null;
    return async function get(a, b) {
      if (whole) return whole.subarray(a, b + 1);
      let r;
      try { r = await fetch(url, { headers: { Range: `bytes=${a}-${b}` }, cache: 'force-cache' }); }
      catch (e) { throw fileError(); }
      if (!r.ok) throw fileError();
      if (r.status === 200) {
        const n = +r.headers.get('content-length') || 0;
        if (n > 700e6) throw fileError('This video file is too large to read directly.');
        whole = new Uint8Array(await r.arrayBuffer());
        return whole.subarray(a, b + 1);
      }
      return new Uint8Array(await r.arrayBuffer());
    };
  }

  function stblSamples(tr) {
    if (!tr.stbl) return null;
    const b = tr.buf, box = {};
    boxes(b, tr.stbl[0], tr.stbl[1], (t, s, e) => { box[t] = s; return true; });
    if ((box.stsz == null && box.stz2 == null) || box.stsc == null || (box.stco == null && box.co64 == null) || box.stts == null) return null;
    let sizes;
    if (box.stsz != null) {
      const s = box.stsz, fixed = u32(b, s + 4), n = u32(b, s + 8);
      sizes = new Array(n);
      for (let i = 0; i < n; i++) sizes[i] = fixed || u32(b, s + 12 + i * 4);
    } else {
      const s = box.stz2, fs = b[s + 7], n = u32(b, s + 8);
      sizes = new Array(n);
      for (let i = 0; i < n; i++) sizes[i] = fs === 16 ? u16(b, s + 12 + i * 2) : fs === 8 ? b[s + 12 + i] : (i & 1 ? b[s + 12 + (i >> 1)] & 15 : b[s + 12 + (i >> 1)] >> 4);
    }
    const n = sizes.length, co = [];
    if (box.stco != null) { const s = box.stco, c = u32(b, s + 4); for (let i = 0; i < c; i++) co.push(u32(b, s + 8 + i * 4)); }
    else { const s = box.co64, c = u32(b, s + 4); for (let i = 0; i < c; i++) co.push(u64(b, s + 8 + i * 8)); }
    const cs = box.stsc, ce = u32(b, cs + 4), stsc = [];
    for (let i = 0; i < ce; i++) stsc.push([u32(b, cs + 8 + i * 12), u32(b, cs + 12 + i * 12)]);
    const offs = new Array(n);
    let si = 0;
    for (let k = 0; k < stsc.length && si < n; k++) {
      const first = stsc[k][0] - 1, spc = stsc[k][1], last = k + 1 < stsc.length ? stsc[k + 1][0] - 1 : co.length;
      for (let c = first; c < last && si < n; c++) { let o = co[c]; for (let j = 0; j < spc && si < n; j++) { offs[si] = o; o += sizes[si]; si++; } }
    }
    const dts = new Array(n), durs = new Array(n);
    { const s = box.stts, c = u32(b, s + 4); let t = 0, i = 0;
      for (let k = 0; k < c; k++) { const cnt = u32(b, s + 8 + k * 8), d = u32(b, s + 12 + k * 8); for (let j = 0; j < cnt && i < n; j++) { dts[i] = t; durs[i] = d; t += d; i++; } }
      for (; i < n; i++) { dts[i] = t; durs[i] = 0; } }
    const cto = new Array(n).fill(0);
    if (box.ctts != null) {
      const s = box.ctts, ver = b[s], c = u32(b, s + 4);
      let i = 0;
      for (let k = 0; k < c; k++) { const cnt = u32(b, s + 8 + k * 8); let off = ver ? i32(b, s + 12 + k * 8) : u32(b, s + 12 + k * 8); if (off > 0x7fffffff) off -= 4294967296; for (let j = 0; j < cnt && i < n; j++) cto[i++] = off; }
    }
    let key = null;
    if (box.stss != null) { key = new Uint8Array(n); const s = box.stss, c = u32(b, s + 4); for (let k = 0; k < c; k++) { const x = u32(b, s + 8 + k * 4) - 1; if (x < n) key[x] = 1; } }
    const ts = tr.timescale, sh = tr.shift || 0, out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = { off: offs[i], size: sizes[i], dts: dts[i] / ts - sh, pts: (dts[i] + cto[i]) / ts - sh, dur: durs[i] / ts, key: key ? !!key[i] : true };
    return out;
  }

  async function loadSamples(get, list, cancelled, onProgress) {
    const order = list.slice().sort((a, b) => a.off - b.off);
    const groups = [];
    for (const smp of order) {
      const l = groups[groups.length - 1];
      if (l && smp.off - l.end < 512 * 1024 && smp.off + smp.size - l.start < 24e6) { l.end = Math.max(l.end, smp.off + smp.size); l.items.push(smp); }
      else groups.push({ start: smp.off, end: smp.off + smp.size, items: [smp] });
    }
    const total = groups.reduce((a, g) => a + g.end - g.start, 0) || 1;
    let got = 0;
    for (const g of groups) {
      if (cancelled()) throw cancelErr();
      const buf = await get(g.start, g.end - 1);
      for (const smp of g.items) smp.data = buf.subarray(smp.off - g.start, smp.off - g.start + smp.size);
      got += g.end - g.start;
      onProgress(got / total);
    }
  }

  function gopsFrom(samples, cfg) {
    const gops = [];
    let g = null;
    for (const f of samples) {
      if (f.key || !g) { g = { cfg, kind: cfg.kind, frames: [], start: f.pts, end: f.pts + f.dur, prevG: g, w: cfg.width, h: cfg.height }; gops.push(g); }
      g.frames.push(f);
      g.end = Math.max(g.end, f.pts + f.dur);
    }
    return gops;
  }

  async function jobFromFile(url, s, e, o = {}) {
    const cancelled = o.cancelled || (() => false), onProgress = o.onProgress || (() => {});
    if (!window.VideoDecoder) throw fileError();
    const get = makeFetcher(url);
    const head = await get(0, 65535);
    const isWebm = head[0] === 0x1A && head[1] === 0x45 && head[2] === 0xDF && head[3] === 0xA3;
    if (isWebm) return webmFile(url, s, e, cancelled, onProgress);
    let off = 0, moov = null;
    for (let i = 0; i < 64; i++) {
      const hb = off + 16 <= head.length ? head.subarray(off, off + 16) : await get(off, off + 15);
      if (!hb || hb.length < 8) break;
      let size = u32(hb, 0);
      const type = cc4(hb, 4);
      if (size === 1) size = u64(hb, 8);
      if (type === 'moov') { moov = off + size <= head.length ? head.subarray(off, off + size) : await get(off, off + size - 1); break; }
      if (size < 8) break;
      off += size;
    }
    if (!moov) throw fileError('Couldn’t read this video file.');
    const hdr = u32(moov, 0) === 1 ? 16 : 8;
    const tracks = [...parseMoov(moov, hdr, moov.length).values()];
    const vt = tracks.find((t) => t.cfg && t.cfg.kind === 'video'), at = tracks.find((t) => t.cfg && t.cfg.kind === 'audio');
    if (!vt) throw fileError('This file has no video track.');
    if (vt.cfg.encrypted || (at && at.cfg.encrypted)) throw new Error('This video is protected (DRM), so it can’t be clipped.');
    const vs = stblSamples(vt);
    if (!vs || !vs.length) throw fileError('Couldn’t read this video file.');
    let k0 = 0;
    for (let i = 0; i < vs.length; i++) { if (vs[i].pts > s + 1e-6) break; if (vs[i].key) k0 = i; }
    const vPick = [];
    for (let i = k0; i < vs.length; i++) { const f = vs[i]; if (f.dts > e + 0.6 && f.pts > e + 0.6) break; vPick.push(f); }
    let aPick = [];
    if (at) { const as = stblSamples(at); if (as) aPick = as.filter((f) => f.pts + f.dur > s - 0.12 && f.pts < e); }
    await loadSamples(get, vPick.concat(aPick), cancelled, onProgress);
    const vg = gopsFrom(vPick, vt.cfg);
    const job = { s, e, segs: [{ cfg: vt.cfg, gops: vg, win: [[s, e]] }], audio: null, w: vt.cfg.width, h: vt.cfg.height, fps: fpsOf(vg[0]), src: 'file' };
    if (aPick.length) job.audio = [{ cfg: at.cfg, gops: [{ cfg: at.cfg, frames: aPick }], win: [[s - 0.12, e]] }];
    return job;
  }

  async function webmFile(url, s, e, cancelled, onProgress) {
    let r;
    try { r = await fetch(url, { cache: 'force-cache' }); } catch (err) { throw fileError(); }
    if (!r.ok || !r.body) throw fileError();
    const tracks = { video: [], audio: [] }, cfgs = { video: null, audio: null };
    let locked = false;
    const p = new WebmStream((cfg, f) => {
      if (cfg.kind !== 'video' && cfg.kind !== 'audio') return;
      if (cfg.encrypted) locked = true;
      if (!(f.dur > 0)) f.dur = cfg.kind === 'audio' ? 0.02 : 1 / 30;
      cfgs[cfg.kind] = cfg;
      tracks[cfg.kind].push(f);
    });
    const reader = r.body.getReader();
    let lastPts = 0;
    try {
      for (;;) {
        if (cancelled()) throw cancelErr();
        const { value, done } = await reader.read();
        if (done) break;
        p.push(value, { tso: 0, aws: 0, awe: Infinity });
        if (locked) throw new Error('This video is protected (DRM), so it can’t be clipped.');
        const vf = tracks.video;
        if (vf.length) lastPts = vf[vf.length - 1].pts;
        // keep memory down: drop everything before the keyframe that precedes the start
        if (vf.length > 600) { let k = -1; for (let i = 0; i < vf.length; i++) { if (vf[i].pts > s) break; if (vf[i].key) k = i; } if (k > 0) vf.splice(0, k); }
        const af = tracks.audio; if (af.length > 3000) { const cut = af.findIndex((f) => f.pts > s - 0.2); if (cut > 0) af.splice(0, cut); }
        onProgress(Math.min(0.99, lastPts / e));
        if (lastPts > e + 1.5) break;
      }
    } finally { try { reader.cancel(); } catch (err) { /* ignore */ } }
    const vc = cfgs.video;
    if (!vc) throw fileError('This file has no video track.');
    let k0 = 0;
    const vf = tracks.video;
    for (let i = 0; i < vf.length; i++) { if (vf[i].pts > s + 1e-6) break; if (vf[i].key) k0 = i; }
    const vPick = vf.slice(k0).filter((f) => f.pts < e + 0.6);
    if (!vPick.length || !vPick[0].key) throw fileError('Couldn’t read this video file.');
    const gops = gopsFrom(vPick, vc);
    const job = { s, e, segs: [{ cfg: vc, gops, win: [[s, e]] }], audio: null, w: vc.width, h: vc.height, fps: fpsOf(gops[0]), src: 'file' };
    const aPick = tracks.audio.filter((f) => f.pts + f.dur > s - 0.12 && f.pts < e);
    if (aPick.length) job.audio = [{ cfg: cfgs.audio, gops: [{ cfg: cfgs.audio, frames: aPick }], win: [[s - 0.12, e]] }];
    return job;
  }

  /* ---------------------------------------------------------------- decoding */

  async function decoderConfig(cfg, kind) {
    if (cfg.encrypted) throw new Error('This video is protected (DRM), so it can’t be clipped.');
    let c;
    if (kind === 'video') {
      c = { codec: cfg.codec || (cfg.vp9 ? 'vp09.00.41.08' : ''), optimizeForLatency: false };
      if (cfg.description) c.description = cfg.description;
      if (cfg.width) { c.codedWidth = cfg.width; c.codedHeight = cfg.height; }
      if (cfg.colorSpace) c.colorSpace = cfg.colorSpace;
    } else {
      c = { codec: cfg.codec, sampleRate: cfg.sampleRate || 48000, numberOfChannels: cfg.channels || 2 };
      if (cfg.description) c.description = cfg.description;
    }
    if (!c.codec) throw new Error('This video uses a format Elevix can’t read.');
    const Ctor = kind === 'video' ? VideoDecoder : AudioDecoder;
    const test = async () => { try { return (await Ctor.isConfigSupported(c)).supported; } catch (e) { return false; } };
    let ok = await test();
    if (!ok && kind === 'video' && /^vp09/.test(c.codec)) {
      for (const alt of ['vp09.00.10.08', 'vp09.02.10.10', 'vp09.01.10.08']) { c.codec = alt; if ((ok = await test())) break; }
    }
    if (!ok && kind === 'video' && c.description && /^av01/.test(c.codec)) { delete c.description; ok = await test(); }
    if (!ok) throw new Error(`Your browser can’t decode this ${kind} format (${c.codec}).`);
    return c;
  }

  function waitQueue(obj, prop, max) {
    if (obj[prop] <= max) return null;
    return new Promise((res) => {
      const done = () => { clearTimeout(t); obj.removeEventListener('dequeue', check); res(); };
      const check = () => { if (obj[prop] <= max || obj.state !== 'configured') done(); };
      const t = setTimeout(done, 1000);
      obj.addEventListener('dequeue', check);
    });
  }

  /* --------------------------------------------------------------- encoding */

  function avcLevel(w, h, fps) {
    const mbs = Math.ceil(w / 16) * Math.ceil(h / 16), rate = mbs * fps;
    const L = [[0x1f, 3600, 108000], [0x20, 5120, 216000], [0x28, 8192, 245760], [0x2a, 8704, 522240], [0x32, 22080, 589824], [0x33, 36864, 983040], [0x34, 36864, 2073600]];
    for (const [id, fs, r] of L) if (mbs <= fs && rate <= r) return hex2(id);
    return '34';
  }

  async function videoEncoderConfig(W, H, fps, vbps, strict) {
    const lvl = avcLevel(W, H, fps);
    for (const codec of [`avc1.6400${lvl}`, `avc1.4d00${lvl}`, `avc1.4200${lvl}`]) {
      for (const bitrateMode of strict ? ['constant', 'variable'] : ['variable']) {
        const c = { codec, width: W, height: H, bitrate: Math.round(vbps), framerate: Math.round(fps * 100) / 100, bitrateMode, latencyMode: 'quality', avc: { format: 'avc' } };
        try { if ((await VideoEncoder.isConfigSupported(c)).supported) return c; } catch (e) { /* next */ }
      }
    }
    throw new Error('Your browser can’t encode H.264 video at this size.');
  }

  // AAC first (what X, Instagram & co. expect). Some platform AAC encoders (Windows) only take
  // 96/128/160/192 kbps, so try the nearest of those before falling back to Opus.
  const encOk = {};
  async function audioCodecFor(sr, ch, abps) {
    const tries = [['mp4a.40.2', abps], ...[96e3, 128e3, 160e3, 192e3].filter((b) => b !== abps).sort((a, b) => Math.abs(a - abps) - Math.abs(b - abps)).map((b) => ['mp4a.40.2', b]), ['opus', abps]];
    for (const [codec, bitrate] of tries) {
      const k = codec + sr + ch + bitrate;
      if (encOk[k] == null) {
        try { encOk[k] = (await AudioEncoder.isConfigSupported({ codec, sampleRate: sr, numberOfChannels: ch, bitrate })).supported; }
        catch (e) { encOk[k] = false; }
      }
      if (encOk[k]) return { codec, bitrate };
    }
    return null;
  }

  async function runVideo(job, plan, enc, onP, cancelled) {
    const { s, e } = job;
    const W = plan.outW, H = plan.outH;
    const minGap = plan.fps < job.fps - 1 ? 1 / plan.fps - 0.004 : 0;
    let canvas = null, ctx = null, err = null, win = null, lastT = -1e9, lastKey = -1e9, dec = null, decCfg = null;
    const out = (frame) => {
      try {
        const t = frame.timestamp / 1e6;
        if (t < s - 1e-4 || t >= e - 1e-4 || !inWin(win, t) || t < lastT + minGap) { frame.close(); return; }
        // The first frame is stamped 0 so it covers any small gap before it: the muxer starts the video
        // at its first frame, and a late first frame would otherwise slide the picture ahead of the sound.
        const ts = lastT < -1e8 ? 0 : Math.max(0, Math.round((t - s) * 1e6));
        lastT = t;
        let f2;
        if (frame.displayWidth !== W || frame.displayHeight !== H) {
          if (!canvas) { canvas = new OffscreenCanvas(W, H); ctx = canvas.getContext('2d', { alpha: false }); }
          ctx.drawImage(frame, 0, 0, W, H);
          frame.close();
          f2 = new VideoFrame(canvas, { timestamp: ts });
        } else {
          f2 = new VideoFrame(frame, { timestamp: ts });
          frame.close();
        }
        const key = ts - lastKey >= 2e6;
        if (key) lastKey = ts;
        enc.encode(f2, { keyFrame: key });
        f2.close();
        onP((t - s) / (e - s));
      } catch (x) { err = err || x; try { frame.close(); } catch (y) { /* ignore */ } }
    };
    try {
      for (const seg of job.segs) {
        win = seg.win;
        if (seg.cfg !== decCfg || !dec) {
          if (dec) dec.close();
          dec = new VideoDecoder({ output: out, error: (x) => { err = err || x; } });
          dec.configure(await decoderConfig(seg.cfg, 'video'));
          decCfg = seg.cfg;
        }
        for (let gi = 0; gi < seg.gops.length; gi++) {
          const g = seg.gops[gi], first = g.frames[0];
          for (const f of g.frames) {
            if (err) throw err;
            if (cancelled()) throw cancelErr();
            if (f.dts > e + 0.6 && f.pts > e + 0.6) break;
            if (gi === 0 && f !== first && f.pts < g.start - 1e-6) continue; // leading frames of an open GOP
            dec.decode(new EncodedVideoChunk({ type: f === first ? 'key' : 'delta', timestamp: Math.round(f.pts * 1e6), duration: Math.round(f.dur * 1e6), data: f.data }));
            const w1 = waitQueue(dec, 'decodeQueueSize', 8); if (w1) await w1;
            const w2 = waitQueue(enc, 'encodeQueueSize', 8); if (w2) await w2;
          }
        }
        await dec.flush();
        if (err) throw err;
      }
    } finally { if (dec && dec.state !== 'closed') dec.close(); }
  }

  async function runAudio(job, plan, onP, cancelled) {
    const { s, e } = job;
    const frames = [];
    for (const seg of job.audio) for (const g of seg.gops) for (const f of g.frames) if (inWin(seg.win, f.pts)) frames.push({ f, cfg: g.cfg });
    if (!frames.length) return null;
    frames.sort((a, b) => a.f.pts - b.f.pts);

    let enc = null, sr = 0, chOut = 0, pos = 0, codec = null, bitrate = 0, desc = null, err = null, setup = null;
    const chunks = [], backlog = [];
    const total = () => Math.round((e - s) * sr);

    const write = (planes, n) => {
      if (n <= 0) return;
      const data = new Float32Array(n * chOut);
      for (let c = 0; c < chOut; c++) data.set(planes[c].subarray(0, n), c * n);
      const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: chOut, timestamp: Math.round((pos / sr) * 1e6), data });
      enc.encode(ad);
      ad.close();
      pos += n;
    };
    const silence = (n) => { while (n > 0) { const k = Math.min(n, sr); write(Array.from({ length: chOut }, () => new Float32Array(k)), k); n -= k; } };

    const handle = (ad) => {
      const rate = ad.sampleRate, n = ad.numberOfFrames, t0 = ad.timestamp / 1e6, chIn = ad.numberOfChannels;
      const i0 = Math.max(0, Math.ceil((s - t0) * rate - 1e-6)), i1 = Math.min(n, Math.floor((e - t0) * rate + 1e-6));
      if (i1 <= i0) { ad.close(); return; }
      const k = i1 - i0, src = [];
      for (let c = 0; c < chIn; c++) { const p = new Float32Array(k); ad.copyTo(p, { planeIndex: c, frameOffset: i0, frameCount: k, format: 'f32-planar' }); src.push(p); }
      ad.close();
      let planes;
      if (chIn <= 2) planes = chOut === 1 ? [src[0]] : [src[0], src[1] || src[0]];
      else { // simple fold-down of surround to stereo
        const L = new Float32Array(k), R = new Float32Array(k), C = src[2], SL = src[4], SR = src[5];
        for (let i = 0; i < k; i++) {
          const c = C ? C[i] * 0.707 : 0;
          L[i] = (src[0][i] + c + (SL ? SL[i] * 0.5 : 0)) * 0.6;
          R[i] = (src[1][i] + c + (SR ? SR[i] * 0.5 : 0)) * 0.6;
        }
        planes = [L, R];
      }
      if (rate !== sr) { // linear resample (rare: only when the encoder can't take the source rate)
        const m = Math.max(1, Math.round((k * sr) / rate));
        planes = planes.map((p) => { const o = new Float32Array(m); for (let i = 0; i < m; i++) { const x = (i * rate) / sr, j = Math.floor(x), f = x - j; o[i] = (p[j] || 0) * (1 - f) + (p[Math.min(j + 1, k - 1)] || 0) * f; } return o; });
      }
      let at = Math.round((t0 + i0 / rate - s) * sr), len = planes[0].length;
      if (at > pos + Math.round(sr * 0.004)) silence(at - pos);
      else if (at < pos) { const d = Math.min(len, pos - at); planes = planes.map((p) => p.subarray(d)); len -= d; }
      const room = total() - pos;
      write(planes, Math.min(len, room));
      onP(pos / total());
    };

    const init = async (rate, chIn) => {
      chOut = Math.min(2, chIn);
      sr = rate;
      let pick = (rate === 44100 || rate === 48000) ? await audioCodecFor(rate, chOut, plan.abps) : null;
      if (!pick || (pick.codec === 'opus' && rate !== 48000)) { sr = 48000; pick = await audioCodecFor(48000, chOut, plan.abps); }
      if (!pick) throw new Error('Your browser can’t encode audio.');
      codec = pick.codec; bitrate = pick.bitrate;
      enc = new AudioEncoder({
        output: (chunk, meta) => {
          if (meta && meta.decoderConfig && meta.decoderConfig.description) desc = toU8(meta.decoderConfig.description);
          const d = new Uint8Array(chunk.byteLength); chunk.copyTo(d);
          chunks.push({ ts: chunk.timestamp, dur: chunk.duration, data: d });
        },
        error: (x) => { err = err || x; }
      });
      enc.configure({ codec, sampleRate: sr, numberOfChannels: chOut, bitrate });
    };

    const onData = (ad) => {
      if (err) { ad.close(); return; }
      if (!enc) {
        backlog.push(ad);
        if (!setup) setup = init(ad.sampleRate, ad.numberOfChannels).then(() => { for (const x of backlog.splice(0)) { try { handle(x); } catch (y) { err = err || y; } } }, (x) => { err = err || x; backlog.splice(0).forEach((y) => y.close()); });
        return;
      }
      if (backlog.length) { backlog.push(ad); return; }
      try { handle(ad); } catch (x) { err = err || x; }
    };

    let dec = null, decCfg = null;
    try {
      for (const { f, cfg } of frames) {
        if (err) throw err;
        if (cancelled()) throw cancelErr();
        if (cfg !== decCfg) {
          if (dec) { await dec.flush(); dec.close(); }
          dec = new AudioDecoder({ output: onData, error: (x) => { err = err || x; } });
          dec.configure(await decoderConfig(cfg, 'audio'));
          decCfg = cfg;
        }
        dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(f.pts * 1e6), duration: Math.round(f.dur * 1e6), data: f.data }));
        const w = waitQueue(dec, 'decodeQueueSize', 24); if (w) await w;
      }
      if (dec) await dec.flush();
      if (setup) await setup;
      if (err) throw err;
      if (!enc) return null;
      if (pos < total() && total() - pos < sr * 2) silence(total() - pos);
      await enc.flush();
      if (err) throw err;
      return { codec: codec === 'opus' ? 'opus' : 'aac', sr, ch: chOut, desc, chunks, bytes: chunks.reduce((a, c) => a + c.data.length, 0) };
    } finally {
      if (dec && dec.state !== 'closed') dec.close();
      if (enc && enc.state !== 'closed') enc.close();
    }
  }

  async function encode(job, plan, o = {}) {
    const cancelled = o.cancelled || (() => false), onProgress = o.onProgress || (() => {});
    if (!window.VideoEncoder) throw new Error('This browser has no video encoder (needs Chrome 94+).');
    const W = plan.outW, H = plan.outH;
    const vcfg = await videoEncoderConfig(W, H, plan.fps, plan.vbps, !!plan.target);
    const vChunks = [];
    let avcC = null, encErr = null;
    const enc = new VideoEncoder({
      output: (chunk, meta) => {
        if (meta && meta.decoderConfig && meta.decoderConfig.description) avcC = toU8(meta.decoderConfig.description);
        const d = new Uint8Array(chunk.byteLength); chunk.copyTo(d);
        vChunks.push({ ts: chunk.timestamp, key: chunk.type === 'key', data: d });
      },
      error: (x) => { encErr = encErr || x; }
    });
    enc.configure(vcfg);
    let vp = 0, ap = job.audio ? 0 : 1;
    const prog = () => onProgress(Math.min(0.99, vp * 0.9 + ap * 0.1));
    try {
      const [, audio] = await Promise.all([
        runVideo(job, plan, enc, (p) => { vp = p; prog(); }, cancelled),
        job.audio ? runAudio(job, plan, (p) => { ap = p; prog(); }, cancelled) : Promise.resolve(null)
      ]);
      await enc.flush();
      if (encErr) throw encErr;
      if (!vChunks.length || !avcC) throw new Error('The video encoder produced nothing.');
      const blob = muxMp4({ w: W, h: H, avcC, codec: vcfg.codec, chunks: vChunks, fps: plan.fps }, audio, job.e - job.s);
      onProgress(1);
      return { blob, width: W, height: H, fps: plan.fps, audio: audio ? audio.codec : null, audioBytes: audio ? audio.bytes : 0, videoBytes: vChunks.reduce((a, c) => a + c.data.length, 0) };
    } finally { if (enc.state !== 'closed') enc.close(); }
  }

  /* ------------------------------------------------------------------ MP4 mux */

  const b32 = (x) => new Uint8Array([(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255]);
  const b16 = (x) => new Uint8Array([(x >> 8) & 255, x & 255]);
  const by = (...a) => new Uint8Array(a);
  const zeros = (n) => new Uint8Array(n);
  const s4 = (s) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));
  function cat(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const o = new Uint8Array(n);
    let i = 0;
    for (const p of parts) { o.set(p, i); i += p.length; }
    return o;
  }
  const box = (type, ...parts) => { const body = cat(parts.flat()); return cat([b32(body.length + 8), s4(type), body]); };
  const fbox = (type, ver, flags, ...parts) => box(type, by(ver, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...parts);
  function u32list(vals) { const o = new Uint8Array(vals.length * 4), dv = new DataView(o.buffer); for (let i = 0; i < vals.length; i++) dv.setUint32(i * 4, vals[i] >>> 0); return o; }
  const MATRIX = cat([0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].map(b32));
  function desc(tag, ...parts) {
    const body = cat(parts.flat()), n = body.length;
    return cat([by(tag, 0x80 | ((n >> 21) & 0x7f), 0x80 | ((n >> 14) & 0x7f), 0x80 | ((n >> 7) & 0x7f), n & 0x7f), body]);
  }

  function stts(durs) {
    const runs = [];
    for (const d of durs) { const l = runs[runs.length - 1]; if (l && l[1] === d) l[0]++; else runs.push([1, d]); }
    return fbox('stts', 0, 0, b32(runs.length), u32list(runs.flat()));
  }

  function trak(id, t, durMs, offsets) {
    const isV = t.kind === 'video';
    const tkhd = fbox('tkhd', 0, 3, b32(0), b32(0), b32(id), b32(0), b32(durMs), zeros(8), b16(0), b16(0), b16(isV ? 0 : 0x0100), b16(0), MATRIX, b32(isV ? t.w * 65536 : 0), b32(isV ? t.h * 65536 : 0));
    const mdhd = fbox('mdhd', 0, 0, b32(0), b32(0), b32(t.timescale), b32(t.total), b16(0x55c4), b16(0));
    const hdlr = fbox('hdlr', 0, 0, b32(0), s4(isV ? 'vide' : 'soun'), zeros(12), s4(isV ? 'VideoHandler' : 'SoundHandler'), by(0));
    const head = isV ? fbox('vmhd', 0, 1, zeros(8)) : fbox('smhd', 0, 0, b16(0), b16(0));
    const dinf = box('dinf', fbox('dref', 0, 0, b32(1), fbox('url ', 0, 1)));
    let entry;
    if (isV) {
      entry = box('avc1', zeros(6), b16(1), zeros(16), b16(t.w), b16(t.h), b32(0x00480000), b32(0x00480000), b32(0), b16(1), zeros(32), b16(0x0018), b16(0xffff), box('avcC', t.avcC));
    } else if (t.codec === 'aac') {
      const asc = t.desc || ascFor(t.sr, t.ch);
      const esds = fbox('esds', 0, 0, desc(3, b16(1), by(0), desc(4, by(0x40, 0x15), zeros(3), b32(t.bitrate), b32(t.bitrate), desc(5, asc)), desc(6, by(2))));
      entry = box('mp4a', zeros(6), b16(1), zeros(8), b16(t.ch), b16(16), b16(0), b16(0), b32(t.sr * 65536), esds);
    } else {
      const dOps = box('dOps', by(0, t.ch), b16(312), b32(t.sr), b16(0), by(0));
      entry = box('Opus', zeros(6), b16(1), zeros(8), b16(t.ch), b16(16), b16(0), b16(0), b32(48000 * 65536), dOps);
    }
    const tables = [fbox('stsd', 0, 0, b32(1), entry), stts(t.durs)];
    if (isV) {
      const keys = [];
      t.samples.forEach((smp, i) => { if (smp.key) keys.push(i + 1); });
      if (keys.length < t.samples.length) tables.push(fbox('stss', 0, 0, b32(keys.length), u32list(keys)));
      if (t.ctts) tables.push(fbox('ctts', 1, 0, b32(t.ctts.length / 2), u32list(t.ctts)));
    }
    tables.push(fbox('stsc', 0, 0, b32(1), b32(1), b32(1), b32(1)));
    tables.push(fbox('stsz', 0, 0, b32(0), b32(t.samples.length), u32list(t.samples.map((x) => x.data.length))));
    tables.push(fbox('stco', 0, 0, b32(offsets.length), u32list(offsets)));
    return box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', head, dinf, box('stbl', ...tables))));
  }

  function ascFor(sr, ch) {
    const idx = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000].indexOf(sr);
    return by((2 << 3) | ((idx >> 1) & 7), ((idx & 1) << 7) | (ch << 3));
  }

  function muxMp4(video, audio, lenSec) {
    // video track: timescale 90 kHz, decode order = output order
    const vs = video.chunks;
    const vts = vs.map((c) => Math.round((c.ts * 90000) / 1e6));
    const sorted = vts.slice().sort((a, b) => a - b);
    const base = sorted[0] || 0;
    const dts = sorted.map((x) => x - base);
    const frameDur = Math.round(90000 / (video.fps || 30));
    const vdurs = dts.map((d, i) => (i + 1 < dts.length ? Math.max(1, dts[i + 1] - d) : frameDur));
    let ctts = null;
    if (vts.some((x, i) => x - base !== dts[i])) { ctts = []; vts.forEach((x, i) => { ctts.push(1, (x - base - dts[i]) >>> 0); }); }
    const V = { kind: 'video', w: video.w, h: video.h, avcC: video.avcC, timescale: 90000, samples: vs, durs: vdurs, ctts, total: vdurs.reduce((a, b) => a + b, 0) };

    let A = null;
    if (audio && audio.chunks.length) {
      const per = audio.codec === 'aac' ? 1024 : null;
      const ad = audio.chunks.map((c) => per || Math.max(1, Math.round(((c.dur || 20000) * audio.sr) / 1e6)));
      const br = Math.round((audio.bytes * 8) / Math.max(0.1, lenSec));
      A = { kind: 'audio', codec: audio.codec, sr: audio.sr, ch: audio.ch, desc: audio.desc, timescale: audio.sr, samples: audio.chunks, durs: ad, total: ad.reduce((a, b) => a + b, 0), bitrate: br };
    }

    // interleave samples by time into one mdat
    const order = [];
    vs.forEach((c, i) => { order.push({ t: dts[i] / 90000, tr: 0, i }); });
    if (A) { let acc = 0; A.samples.forEach((c, i) => { order.push({ t: acc / A.sr, tr: 1, i }); acc += A.durs[i]; }); }
    order.sort((a, b) => a.t - b.t || a.tr - b.tr);

    const durMs = Math.round(Math.max(V.total / 90000, A ? A.total / A.sr : 0) * 1000);
    const ftyp = box('ftyp', s4('isom'), b32(0x200), s4('isom'), s4('iso2'), s4('avc1'), s4('mp41'));
    const build = (vOff, aOff) => {
      const traks = [trak(1, V, durMs, vOff)];
      if (A) traks.push(trak(2, A, durMs, aOff));
      const mvhd = fbox('mvhd', 0, 0, b32(0), b32(0), b32(1000), b32(durMs), b32(0x00010000), b16(0x0100), zeros(10), MATRIX, zeros(24), b32(A ? 3 : 2));
      return box('moov', mvhd, ...traks);
    };
    const vOff = new Array(vs.length).fill(0), aOff = A ? new Array(A.samples.length).fill(0) : [];
    const moovSize = build(vOff, aOff).length;
    let payload = 0;
    for (const o of order) payload += (o.tr ? A.samples[o.i] : vs[o.i]).data.length;
    let off = ftyp.length + moovSize + 8;
    if (payload + 8 > 0xffffffff) throw new Error('Clip too large.');
    for (const o of order) {
      const smp = o.tr ? A.samples[o.i] : vs[o.i];
      (o.tr ? aOff : vOff)[o.i] = off;
      off += smp.data.length;
    }
    const moov = build(vOff, aOff);
    const parts = [ftyp, moov, b32(payload + 8), s4('mdat')];
    for (const o of order) parts.push((o.tr ? A.samples[o.i] : vs[o.i]).data);
    return new Blob(parts, { type: 'video/mp4' });
  }

  /* --------------------------------------------------------------- preview */

  // The clip editor's own little player (like Twitch's clip editor): it plays a part of what was kept
  // straight from the stored frames, picture onto a canvas and sound through Web Audio, so a live stream's
  // player is never paused or moved. show(t) scrubs to one exact frame; play(s, e) plays the part once.
  function makePreview(v, canvas) {
    const g2d = canvas.getContext('2d', { alpha: false });
    const cfgs = new WeakMap();
    const cfgFor = (cfg, kind) => { if (!cfgs.has(cfg)) cfgs.set(cfg, decoderConfig(cfg, kind)); return cfgs.get(cfg); };
    const LEAD = 0.25; // head start for the decoders before the clock begins
    let run = 0, raf = 0, ac = null, gain = null, muted = false;
    let queue = [], decs = new Set(), srcs = new Set();
    let scrubDec = null, scrubCfg = null, want = null, scrubbing = false;
    const P = { time: NaN, playing: false, gap: false, s: 0, e: 0, onend: null, onchange: null, error: null };
    const changed = () => { try { if (P.onchange) P.onchange(P); } catch (e) { /* ignore */ } };

    function draw(fr) {
      const W = canvas.width, H = canvas.height, fw = fr.displayWidth, fh = fr.displayHeight;
      const k = Math.min(W / fw, H / fh), dw = Math.round(fw * k), dh = Math.round(fh * k);
      g2d.fillStyle = '#000';
      g2d.fillRect(0, 0, W, H);
      g2d.drawImage(fr, (W - dw) >> 1, (H - dh) >> 1, dw, dh);
    }
    function halt() {
      run++;
      cancelAnimationFrame(raf);
      for (const d of decs) { try { d.close(); } catch (e) { /* ignore */ } }
      decs.clear();
      for (const s of srcs) { try { s.stop(); } catch (e) { /* ignore */ } }
      srcs.clear();
      for (const f of queue) f.close();
      queue = [];
      if (P.playing) { P.playing = false; changed(); }
    }
    const tracks = (kind) => { const g = groupFor(v); return g ? tracksOf(g, kind) : []; };

    // --- one exact frame (scrubbing): decode from the keyframe before t up to t
    async function showOnce(t) {
      const { segs } = choose(tracks('video'), t, t + 0.04);
      const seg = segs[0], gop = seg && seg.gops[0];
      if (!gop || !gop.frames.length) { P.gap = true; P.time = t; changed(); return; }
      const cfg = await cfgFor(seg.cfg, 'video');
      let best = null;
      if (!scrubDec || scrubDec.state === 'closed' || scrubCfg !== seg.cfg) {
        if (scrubDec && scrubDec.state !== 'closed') scrubDec.close();
        scrubDec = new VideoDecoder({ output: (fr) => scrubDec.__out(fr), error: () => {} });
        scrubCfg = seg.cfg;
      } else scrubDec.reset();
      scrubDec.__out = (fr) => {
        const ft = fr.timestamp / 1e6;
        if (ft <= t + 1e-3 && (!best || ft >= best.timestamp / 1e6)) { if (best) best.close(); best = fr; }
        else if (!best) best = fr; else fr.close();
      };
      scrubDec.configure(cfg);
      const first = gop.frames[0];
      for (const f of gop.frames) {
        if (f !== first && f.pts < gop.start - 1e-6) continue;
        if (f.dts > t + 0.25 && f.pts > t + 0.25) break;
        scrubDec.decode(new EncodedVideoChunk({ type: f === first ? 'key' : 'delta', timestamp: Math.round(f.pts * 1e6), duration: Math.round(f.dur * 1e6), data: f.data }));
      }
      await scrubDec.flush();
      if (best) { draw(best); best.close(); }
      P.gap = !best; P.time = t; changed();
    }
    async function show(t) {
      if (P.playing) halt();
      want = t;
      if (scrubbing) return;
      scrubbing = true;
      try {
        while (want != null) { const x = want; want = null; try { await showOnce(x); } catch (e) { P.error = e; } }
      } finally { scrubbing = false; }
    }

    // --- playing a part
    async function play(s, e) {
      halt();
      const my = run;
      while (scrubbing) await sleep(10);
      if (my !== run) return;
      P.s = s; P.e = e; P.error = null;
      const vc = choose(tracks('video'), s, e);
      const at = tracks('audio'), acs = at.length ? choose(at, s, e) : null;
      if (!ac) {
        try { ac = new AudioContext(); gain = ac.createGain(); gain.connect(ac.destination); gain.gain.value = muted ? 0 : 1; } catch (err) { ac = null; }
      }
      if (ac && ac.state !== 'running') await Promise.race([ac.resume().catch(() => {}), sleep(300)]);
      if (my !== run) return;
      const useAc = !!(ac && ac.state === 'running');
      const acBase = useAc ? ac.currentTime + LEAD : 0, pfBase = performance.now() / 1000 + LEAD;
      const now = () => s + (useAc ? ac.currentTime - acBase : performance.now() / 1000 - pfBase);
      P.playing = true; P.time = s; changed();
      let vDone = false;

      // video: decode ahead into a short queue; the drawing loop shows each frame when its time comes
      (async () => {
        try {
          for (const seg of vc.segs) {
            const cfg = await cfgFor(seg.cfg, 'video');
            if (my !== run) return;
            const win = seg.win;
            const dec = new VideoDecoder({
              output: (fr) => {
                const ft = fr.timestamp / 1e6;
                if (my !== run || ft < s - 1e-4 || ft >= e || !inWin(win, ft)) { fr.close(); return; }
                queue.push(fr);
              },
              error: (x) => { P.error = x; }
            });
            decs.add(dec);
            dec.configure(cfg);
            for (let gi = 0; gi < seg.gops.length; gi++) {
              const gop = seg.gops[gi], first = gop.frames[0];
              for (const f of gop.frames) {
                if (my !== run) return;
                if (f.dts > e + 0.6 && f.pts > e + 0.6) break;
                if (gi === 0 && f !== first && f.pts < gop.start - 1e-6) continue;
                dec.decode(new EncodedVideoChunk({ type: f === first ? 'key' : 'delta', timestamp: Math.round(f.pts * 1e6), duration: Math.round(f.dur * 1e6), data: f.data }));
                // hardware decoders have few picture buffers: keep only a handful waiting to be shown
                while (my === run && dec.state === 'configured' && (dec.decodeQueueSize > 3 || queue.length > 6)) await sleep(8);
              }
            }
            if (dec.state === 'configured') await dec.flush().catch(() => {});
            decs.delete(dec);
            if (dec.state !== 'closed') dec.close();
          }
        } catch (x) { P.error = x; } finally { if (my === run) vDone = true; }
      })();

      // sound: decode about two seconds ahead and schedule each piece on the audio clock
      if (acs && useAc) {
        (async () => {
          const list = [];
          for (const seg of acs.segs) for (const gop of seg.gops) for (const f of gop.frames) if (inWin(seg.win, f.pts) && f.pts + f.dur > s && f.pts < e) list.push({ f, cfg: gop.cfg });
          list.sort((a, b) => a.f.pts - b.f.pts);
          const out = (ad) => {
            try {
              if (my !== run) return;
              const n = ad.numberOfFrames, ch = ad.numberOfChannels, p = ad.timestamp / 1e6;
              const buf = ac.createBuffer(ch, n, ad.sampleRate);
              for (let c = 0; c < ch; c++) { const tmp = new Float32Array(n); ad.copyTo(tmp, { planeIndex: c, format: 'f32-planar' }); buf.copyToChannel(tmp, c); }
              let off = Math.max(0, s - p), when = acBase + (p - s) + off;
              if (when < ac.currentTime) { off += ac.currentTime - when; when = ac.currentTime; }
              const dur = Math.min(buf.duration - off, e - (p + off));
              if (dur <= 0.001) return;
              const src = ac.createBufferSource();
              src.buffer = buf;
              src.connect(gain);
              src.onended = () => srcs.delete(src);
              srcs.add(src);
              src.start(when, off, dur);
            } catch (x) { /* a piece that can't be played is skipped */ } finally { ad.close(); }
          };
          let dec = null, decCfg = null;
          try {
            for (const { f, cfg } of list) {
              if (my !== run) return;
              if (cfg !== decCfg) {
                if (dec) { await dec.flush().catch(() => {}); dec.close(); decs.delete(dec); }
                const c = await cfgFor(cfg, 'audio');
                if (my !== run) return;
                dec = new AudioDecoder({ output: out, error: () => {} });
                decs.add(dec);
                dec.configure(c);
                decCfg = cfg;
              }
              dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(f.pts * 1e6), duration: Math.round(f.dur * 1e6), data: f.data }));
              while (my === run && f.pts - now() > 2) await sleep(60);
            }
            if (dec && dec.state === 'configured') await dec.flush().catch(() => {});
          } catch (x) { /* sound is optional for a preview */ }
        })();
      }

      const tick = () => {
        if (my !== run) return;
        const t = now();
        let pick = null;
        while (queue.length && queue[0].timestamp / 1e6 <= t + 0.008) { if (pick) pick.close(); pick = queue.shift(); }
        if (pick) { draw(pick); pick.close(); }
        P.time = Math.max(s, Math.min(t, e));
        P.gap = t >= s && !inWin(vc.covered, t) && !queue.length;
        if (t >= e && ((vDone && !queue.length) || t > e + 0.4)) {
          const end = P.onend;
          P.playing = false; // ended, not stopped: onend may start it again (looping) without a stop/start blip
          halt();
          P.time = e;
          if (end) end(P); else changed();
          return;
        }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    }

    return Object.assign(P, {
      show, play,
      stop() { halt(); changed(); },
      get muted() { return muted; },
      set muted(x) { muted = !!x; if (gain) gain.gain.value = muted ? 0 : 1; },
      // which parts can be shown: what was kept of [s,e)
      covered(s, e) { return choose(tracks('video'), s, e).covered; },
      destroy() {
        halt();
        if (scrubDec && scrubDec.state !== 'closed') scrubDec.close();
        if (ac) ac.close().catch(() => {});
        ac = null;
      }
    });
  }

  /* ------------------------------------------------ streaming MP4 writer (downloads) */

  // A regular MP4 (moov first), built from samples added one at a time. The sample bytes are folded into
  // Blobs every few MB as they come — Chrome moves big Blobs to disk — so hours of video don't sit in memory.
  // Codecs are stored as they are (H.264, HEVC, VP9, AV1, AAC, Opus, MP3): nothing is re-encoded.
  class Grow {
    constructor(T) { this.T = T; this.a = new T(1024); this.n = 0; }
    push(x) { if (this.n === this.a.length) { const b = new this.T(this.n * 2); b.set(this.a); this.a = b; } this.a[this.n++] = x; }
  }
  const b64 = (x) => cat([b32(Math.floor(x / 4294967296)), b32(x % 4294967296)]);
  function hashBytes(u) { let h = 0x811c9dc5; if (u) for (let i = 0; i < u.length; i++) { h ^= u[i]; h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
  // Two configs with the same key can share one MP4 sample entry (same format, size and decoder setup).
  function cfgKey(cfg) {
    if (!cfg.__dk) cfg.__dk = [cfg.kind, cfg.codec || (cfg.vp9 ? 'vp9' : '?'), cfg.width || 0, cfg.height || 0, cfg.sampleRate || 0, cfg.channels || 0, hashBytes(cfg.description), hashBytes(cfg.vpcC)].join('|');
    return cfg.__dk;
  }

  const VHEAD = (w, h) => [zeros(6), b16(1), zeros(16), b16(w), b16(h), b32(0x00480000), b32(0x00480000), b32(0), b16(1), zeros(32), b16(0x18), b16(0xffff)];
  const AHEAD = (ch, sr) => [zeros(6), b16(1), zeros(8), b16(ch), b16(16), b16(0), b16(0), b32(sr < 65536 ? sr * 65536 : 0)];
  function vpcFrom(cfg) {
    if (cfg.vpcC && cfg.vpcC.length >= 12) return cfg.vpcC;
    const m = /^vp09\.(\d+)\.(\d+)\.(\d+)/.exec(cfg.codec || '') || [0, 0, 41, 8];
    const prof = +m[1], depth = +m[3], c = cfg.color || {};
    return cat([by(1, 0, 0, 0), by(prof, +m[2], (depth << 4) | ((prof & 1 ? 3 : 0) << 1) | (c.range === 2 ? 1 : 0), c.cp || 2, c.tc || 2, c.mc != null ? c.mc : 2), b16(0)]);
  }
  function av1cFrom(cfg) {
    const d = cfg.description;
    if (d && d.length >= 4 && (d[0] & 0x80)) return d;
    const m = /^av01\.(\d)\.(\d+)([MH])\.(\d+)/.exec(cfg.codec || '') || [0, 0, 8, 'M', 8];
    const prof = +m[1], depth = +m[4], sub = prof === 1 ? 0 : 1;
    return by(0x81, (prof << 5) | (+m[2] & 31), ((m[3] === 'H' ? 1 : 0) << 7) | ((depth > 8 ? 1 : 0) << 6) | ((depth === 12 ? 1 : 0) << 5) | (sub << 3) | (sub << 2), 0);
  }
  function dOpsFrom(head, ch) {
    if (!head || head.length < 19 || cc4(head, 0) !== 'Opus') return cat([by(0, ch), b16(312), b32(48000), b16(0), by(0)]);
    const n = head[9], fam = head[18];
    const parts = [by(0, n), b16(head[10] | (head[11] << 8)), b32((head[12] | (head[13] << 8) | (head[14] << 16) | (head[15] << 24)) >>> 0), b16(head[16] | (head[17] << 8)), by(fam)];
    if (fam && head.length >= 21 + n) parts.push(head.subarray(19, 21 + n));
    return cat(parts);
  }
  function esdsFor(cfg) {
    const mp3 = cfg.codec === 'mp3';
    const dcd = mp3 ? desc(4, by(0x6b, 0x15), zeros(3), b32(0), b32(0))
      : desc(4, by(0x40, 0x15), zeros(3), b32(0), b32(0), desc(5, cfg.description || ascFor(cfg.sampleRate || 48000, cfg.channels || 2)));
    return fbox('esds', 0, 0, desc(3, b16(1), by(0), dcd, desc(6, by(2))));
  }
  // H.264 / HEVC: the parameter sets (SPS, PPS, VPS) from avcC / hvcC as length-prefixed NAL units.
  // Put in front of every keyframe, a file whose picture format changes part way (the player switched
  // quality) still decodes from any point: Chrome keeps the first format's settings otherwise.
  function paramPrefix(cfg) {
    if (cfg.__pp !== undefined) return cfg.__pp;
    let pp = null;
    try {
      const d = cfg.description, c = cfg.codec || '', nals = [];
      let n = 4, o;
      const take = () => { const L = (d[o] << 8) | d[o + 1]; o += 2; if (!L || o + L > d.length) throw new Error('bad'); nals.push(d.subarray(o, o + L)); o += L; };
      if (/^avc/.test(c) && d && d.length > 7) {
        n = (d[4] & 3) + 1; o = 5;
        for (let i = 0, ns = d[o++] & 31; i < ns; i++) take();
        for (let i = 0, np = d[o++]; i < np; i++) take();
      } else if (/^(hvc1|hev1)/.test(c) && d && d.length > 23) {
        n = (d[21] & 3) + 1; o = 23;
        for (let a = 0, na = d[22]; a < na; a++) {
          o++; // the array's NAL type
          const cnt = (d[o] << 8) | d[o + 1];
          o += 2;
          for (let i = 0; i < cnt; i++) take();
        }
      }
      if (nals.length) {
        pp = new Uint8Array(nals.reduce((s, x) => s + n + x.length, 0));
        let w = 0;
        for (const x of nals) { for (let k = n - 1, L = x.length; k >= 0; k--, L >>>= 8) pp[w + k] = L & 255; w += n; pp.set(x, w); w += x.length; }
      }
    } catch (x) { pp = null; }
    cfg.__pp = pp;
    return pp;
  }
  // The MP4 sample entry for a track config, or null when the format can't be stored in MP4 as it is.
  function entryFor(cfg) {
    if (cfg.__entry !== undefined) return cfg.__entry;
    const c = cfg.codec || '';
    let e = null;
    try {
      if (cfg.kind === 'video') {
        const H = VHEAD(cfg.width || 0, cfg.height || 0), d = cfg.description;
        if (/^avc[13]/.test(c) && d && d.length > 6) e = box(cfg.format === 'avc3' && !(d[5] & 31) ? 'avc3' : 'avc1', ...H, box('avcC', d));
        else if (/^(hvc1|hev1)/.test(c) && d) e = box(cfg.format === 'hev1' ? 'hev1' : 'hvc1', ...H, box('hvcC', d));
        else if (/^vp09/.test(c)) e = box('vp09', ...H, box('vpcC', vpcFrom(cfg)));
        else if (/^av01/.test(c)) e = box('av01', ...H, box('av1C', av1cFrom(cfg)));
      } else if (cfg.kind === 'audio') {
        const ch = cfg.channels || 2;
        if (/^mp4a/.test(c) || c === 'mp3') e = box('mp4a', ...AHEAD(ch, cfg.sampleRate || 48000), esdsFor(cfg));
        else if (c === 'opus') e = box('Opus', ...AHEAD(ch, 48000), box('dOps', dOpsFrom(cfg.description, ch)));
      }
    } catch (x) { e = null; }
    cfg.__entry = e;
    return e;
  }

  class Mp4Out {
    constructor() { this.tracks = []; this.blobs = []; this.pend = []; this.pendN = 0; this.pos = 0; this.last = -1; this.count = 0; }
    track(kind, ts) {
      this.tracks.push({
        kind, ts, entries: [], ekeys: new Map(), w: 0, h: 0, base: null, lastDts: -Infinity, nominal: 0, minCto: 0, anyCto: false,
        size: new Grow(Uint32Array), dts: new Grow(Float64Array), cto: new Grow(Int32Array), sync: new Grow(Uint32Array),
        cOff: new Grow(Float64Array), cN: new Grow(Uint32Array), cSd: new Grow(Uint16Array), cBytes: 0, sd: -1
      });
      return this.tracks.length - 1;
    }
    entry(ti, bytes, key, w, h) {
      const t = this.tracks[ti];
      let i = t.ekeys.get(key);
      if (i == null) { i = t.entries.length; t.entries.push(bytes); t.ekeys.set(key, i); if (!t.w && w) { t.w = w; t.h = h; } }
      return i;
    }
    // s: { dts, pts, dur (seconds, output timeline), key, data, sd (entry index) }
    sample(ti, s) {
      const t = this.tracks[ti];
      if (t.base == null) t.base = s.dts;
      let d = Math.round((s.dts - t.base) * t.ts);
      if (d <= t.lastDts) d = t.lastDts + 1;
      const c = Math.round((s.pts - t.base) * t.ts) - d;
      if (c) { t.anyCto = true; if (c < t.minCto) t.minCto = c; }
      t.dts.push(d); t.cto.push(c); t.size.push(s.data.length);
      t.lastDts = d;
      t.nominal = Math.max(1, Math.round((s.dur || 0) * t.ts));
      if (s.key) t.sync.push(t.size.n);
      if (this.last !== ti || t.sd !== s.sd || t.cBytes > 1 << 20) { t.cOff.push(this.pos); t.cN.push(0); t.cSd.push(s.sd); t.cBytes = 0; t.sd = s.sd; }
      t.cN.a[t.cN.n - 1]++;
      t.cBytes += s.data.length;
      this.last = ti;
      this.count++;
      this.pend.push(s.data); this.pendN += s.data.length; this.pos += s.data.length;
      if (this.pendN >= 8 << 20) this.flush();
    }
    flush() { if (this.pend.length) { this.blobs.push(new Blob(this.pend)); this.pend = []; this.pendN = 0; } }
    // Seconds of output written so far (the longest track).
    get duration() {
      let d = 0;
      for (const t of this.tracks) if (t.size.n) d = Math.max(d, t.base + (t.lastDts + t.nominal) / t.ts);
      return d;
    }
    // The finished file. Can be called while still writing (a "so far" copy): the pieces are immutable.
    finish() {
      this.flush();
      const hasV = this.tracks.some((t) => t.kind === 'video' && t.size.n);
      const ftyp = box('ftyp', s4('isom'), b32(0x200), s4('isom'), s4('iso2'), s4('avc1'), s4('mp41'));
      const big = this.pos + 8 > 0xffffffff;
      const mdatH = big ? cat([b32(1), s4('mdat'), b64(this.pos + 16)]) : cat([b32(this.pos + 8), s4('mdat')]);
      let co64 = false, moov = this.moov(0, false);
      if (ftyp.length + moov.length + mdatH.length + this.pos > 0xffffffff) { co64 = true; moov = this.moov(0, true); }
      moov = this.moov(ftyp.length + moov.length + mdatH.length, co64);
      return new Blob([ftyp, moov, mdatH, ...this.blobs], { type: hasV ? 'video/mp4' : 'audio/mp4' });
    }
    moov(base, co64) {
      const MTS = 1000, list = [];
      let movieMs = 0;
      for (const t of this.tracks) {
        const n = t.size.n;
        if (!n) continue;
        const D = t.dts.a, durs = new Array(n);
        for (let k = 0; k < n - 1; k++) durs[k] = Math.max(1, D[k + 1] - D[k]);
        durs[n - 1] = t.nominal || (n > 1 ? durs[n - 2] : 1);
        const mediaDur = D[n - 1] + durs[n - 1];
        // output time 0 is media time -base: trim a track that starts early, delay one that starts late
        const m0 = Math.round(-t.base * t.ts);
        let edits = null, presMs;
        if (m0 > 0) { presMs = Math.round(((mediaDur - m0) / t.ts) * MTS); edits = [[presMs, m0]]; }
        else if (m0 < 0) { const e0 = Math.round((-m0 / t.ts) * MTS), e1 = Math.round((mediaDur / t.ts) * MTS); edits = [[e0, -1], [e1, 0]]; presMs = e0 + e1; }
        else presMs = Math.round((mediaDur / t.ts) * MTS);
        movieMs = Math.max(movieMs, presMs);
        list.push({ t, n, durs, mediaDur, edits, presMs });
      }
      const traks = list.map((x, i) => this.trak(x, i + 1, base, co64));
      const mvhd = fbox('mvhd', 0, 0, b32(0), b32(0), b32(MTS), b32(movieMs), b32(0x00010000), b16(0x0100), zeros(10), MATRIX, zeros(24), b32(list.length + 1));
      return box('moov', mvhd, ...traks);
    }
    trak({ t, n, durs, mediaDur, edits, presMs }, id, base, co64) {
      const isV = t.kind === 'video';
      const tkhd = fbox('tkhd', 0, 3, b32(0), b32(0), b32(id), b32(0), b32(presMs), zeros(8), b16(0), b16(0), b16(isV ? 0 : 0x0100), b16(0), MATRIX, b32(isV ? t.w * 65536 : 0), b32(isV ? t.h * 65536 : 0));
      const mdhd = mediaDur > 0xffffffff ? fbox('mdhd', 1, 0, zeros(16), b32(t.ts), b64(mediaDur), b16(0x55c4), b16(0))
        : fbox('mdhd', 0, 0, b32(0), b32(0), b32(t.ts), b32(mediaDur), b16(0x55c4), b16(0));
      const hdlr = fbox('hdlr', 0, 0, b32(0), s4(isV ? 'vide' : 'soun'), zeros(12), s4(isV ? 'VideoHandler' : 'SoundHandler'), by(0));
      const head = isV ? fbox('vmhd', 0, 1, zeros(8)) : fbox('smhd', 0, 0, b16(0), b16(0));
      const dinf = box('dinf', fbox('dref', 0, 0, b32(1), fbox('url ', 0, 1)));
      const runs = (get) => { const r = []; for (let k = 0; k < n; k++) { const v = get(k), L = r.length; if (L && r[L - 1] === v) r[L - 2]++; else r.push(1, v); } return r; };
      const st = runs((k) => durs[k]);
      const tables = [fbox('stsd', 0, 0, b32(t.entries.length), ...t.entries), fbox('stts', 0, 0, b32(st.length / 2), u32list(st))];
      if (t.sync.n < n) tables.push(fbox('stss', 0, 0, b32(t.sync.n), u32list(t.sync.a.subarray(0, t.sync.n))));
      if (t.anyCto) { const ct = runs((k) => t.cto.a[k]); tables.push(fbox('ctts', t.minCto < 0 ? 1 : 0, 0, b32(ct.length / 2), u32list(ct))); }
      const cn = t.cN.n, sc = [];
      for (let j = 0; j < cn; j++) { const L = sc.length; if (!L || sc[L - 2] !== t.cN.a[j] || sc[L - 1] !== t.cSd.a[j] + 1) sc.push(j + 1, t.cN.a[j], t.cSd.a[j] + 1); }
      tables.push(fbox('stsc', 0, 0, b32(sc.length / 3), u32list(sc)));
      tables.push(fbox('stsz', 0, 0, b32(0), b32(n), u32list(t.size.a.subarray(0, n))));
      if (co64) {
        const o = new Uint8Array(cn * 8), dv = new DataView(o.buffer);
        for (let j = 0; j < cn; j++) { const x = base + t.cOff.a[j]; dv.setUint32(j * 8, Math.floor(x / 4294967296)); dv.setUint32(j * 8 + 4, x % 4294967296); }
        tables.push(fbox('co64', 0, 0, b32(cn), o));
      } else {
        const offs = new Array(cn);
        for (let j = 0; j < cn; j++) offs[j] = base + t.cOff.a[j];
        tables.push(fbox('stco', 0, 0, b32(cn), u32list(offs)));
      }
      const parts = [tkhd];
      if (edits) parts.push(box('edts', fbox('elst', 0, 0, b32(edits.length), ...edits.map(([d, m]) => cat([b32(d), b32(m < 0 ? 0xffffffff : m), b32(0x00010000)])))));
      parts.push(box('mdia', mdhd, hdlr, box('minf', head, dinf, box('stbl', ...tables))));
      return box('trak', ...parts);
    }
  }

  /* ------------------------------------------------------- streaming H.264 re-encode */

  // For a smaller download than the stream itself: decode each piece, scale it, encode to H.264 — as the
  // pieces come, at hardware speed. The sound is copied as it is.
  const decCfgs = new WeakMap();
  const decCfgFor = (cfg) => { if (!decCfgs.has(cfg)) decCfgs.set(cfg, decoderConfig(cfg, 'video')); return decCfgs.get(cfg); };
  function makeTranscoder(W, H, fps, vbps, onChunk) {
    let enc = null, dec = null, decCfg = null, canvas = null, g2 = null, err = null, avcC = null, lastKey = -1e15, lastTs = -1e15;
    const fail = (x) => { err = err || x; };
    const out = (frame) => {
      try {
        const ts = frame.timestamp;
        if (ts <= lastTs) { frame.close(); return; }
        lastTs = ts;
        let f2;
        if (frame.displayWidth !== W || frame.displayHeight !== H) {
          if (!canvas) { canvas = new OffscreenCanvas(W, H); g2 = canvas.getContext('2d', { alpha: false }); }
          g2.drawImage(frame, 0, 0, W, H);
          frame.close();
          f2 = new VideoFrame(canvas, { timestamp: ts });
        } else { f2 = new VideoFrame(frame, { timestamp: ts }); frame.close(); }
        const key = ts - lastKey >= 2e6;
        if (key) lastKey = ts;
        enc.encode(f2, { keyFrame: key });
        f2.close();
      } catch (x) { fail(x); try { frame.close(); } catch (y) { /* ignore */ } }
    };
    return {
      async init() {
        const c = await videoEncoderConfig(W, H, fps, vbps, false);
        enc = new VideoEncoder({
          output: (chunk, meta) => {
            try {
              if (meta && meta.decoderConfig && meta.decoderConfig.description) avcC = toU8(meta.decoderConfig.description);
              const d = new Uint8Array(chunk.byteLength); chunk.copyTo(d);
              onChunk({ ts: chunk.timestamp / 1e6, key: chunk.type === 'key', data: d, avcC });
            } catch (x) { fail(x); }
          },
          error: fail
        });
        enc.configure(c);
      },
      async gop(g, shift, skipLeading) {
        if (err) throw err;
        if (g.cfg !== decCfg || !dec || dec.state === 'closed') {
          if (dec && dec.state === 'configured') { await dec.flush().catch(fail); dec.close(); }
          dec = new VideoDecoder({ output: out, error: fail });
          dec.configure(await decCfgFor(g.cfg));
          decCfg = g.cfg;
        }
        const first = g.frames[0];
        for (const f of g.frames) {
          if (err) throw err;
          if (skipLeading && f !== first && f.pts < g.start - 1e-6) continue;
          dec.decode(new EncodedVideoChunk({ type: f === first ? 'key' : 'delta', timestamp: Math.round((f.pts - shift) * 1e6), duration: Math.round(f.dur * 1e6), data: f.data }));
          const w1 = waitQueue(dec, 'decodeQueueSize', 6); if (w1) await w1;
          const w2 = waitQueue(enc, 'encodeQueueSize', 6); if (w2) await w2;
        }
      },
      async flush() {
        try {
          if (dec && dec.state === 'configured') await dec.flush();
          if (enc && enc.state === 'configured') await enc.flush();
        } finally { this.close(); }
        if (err) throw err;
      },
      close() {
        try { if (dec && dec.state !== 'closed') dec.close(); } catch (e) { /* ignore */ }
        try { if (enc && enc.state !== 'closed') enc.close(); } catch (e) { /* ignore */ }
      }
    };
  }

  /* ---------------------------------------------------------------- downloads */

  // A whole video, or a live stream for as long as you like. Works on what the player downloads (the same
  // tap as fast clips): for a video, the player is walked through it at download speed; for a live stream,
  // it catches up from the oldest moment it can rewind to (or what was kept) and then follows the live edge.
  // Pieces are written to the MP4 as they arrive, in one quality; YouTube's quality is locked for the run.
  const LIVE_END_WAIT = 45000;
  let dlJob = null;

  const PLAY_RATE = 4; // how fast a player that only loads while playing is run through the video
  const NO_REWIND = 'This stream can’t be rewound, so the recording starts from the live moment.';
  function bufEnd(v, t) {
    const b = v.buffered;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.3 && b.end(i) > t) return b.end(i);
    return t;
  }
  function inBuf(v, t) { const b = v.buffered; for (let i = 0; i < b.length; i++) if (b.start(i) <= t && b.end(i) > t + 0.2) return true; return false; }

  function startDownload(v, o) {
    const q = o.quality;
    const job = {
      v, key: contentKey(location.href), live: !!o.live, dur: v.duration, q, stop: o.stop || { mode: 'end' }, from: o.from || 'now',
      lead: q.kind === 'audio' ? 'audio' : 'video', follow: false, lockKey: null, mode: q.kind === 'tx' ? 'tx' : 'remux',
      S: 0, T0: null, wt: 0, awt: 0, shift: 0, tol: 0.12, gapSecs: 0, firstGop: true, lastKey: null,
      ms: null, next: null, out: new Mp4Out(), vt: -1, at: -1, tx: null, txSd: -1,
      phase: 'prep', driving: false, drove: false, finishing: false, dead: false, restored: false, nav: false, ended: false, partial: false,
      t0: v.currentTime, wasPaused: v.paused, wasMuted: v.muted, ytPref: null, edge0: 0, label: q.label || '',
      lastData: Date.now(), lastAct: -1, holeSince: 0, sqWait: 0, lastSeek: 0, kicks: 0, bounces: 0, stuckSince: 0,
      aStarted: false, progAt: Date.now(), unsticks: 0, playMode: false, rate0: v.playbackRate || 1,
      speedLog: [], note: '', warn: '', error: null, result: null, onupdate: o.onUpdate || (() => {}),
      src: o.src || null, closeAt: 0 // src: a source other than the player (Twitch's saved broadcast)
    };
    dlJob = job;
    const src = job.src;
    let timer = 0, pumping = false, again = false, pumpP = Promise.resolve(), lastEmit = 0, emitTo = 0;

    // This video's streams: the one it plays now (its stated length may still be "unknown" from when it
    // started) and earlier ones of the same video (YouTube starts a new one for each quality).
    const sameKey = () => {
      const list = [...store.ms.values()].filter((m) => m.key === job.key && !m.ad && (!(m.dur > 0) || !(job.dur > 0) || Math.abs(m.dur - job.dur) < 1.5));
      const g = groupFor(v);
      if (g && g.cur && !g.cur.ad && !list.includes(g.cur)) list.push(g.cur);
      return list;
    };
    const kindTracks = (kind) => (job.live ? (job.ms ? [job.ms] : []) : sameKey()).flatMap((m) => m.sbs.map((r) => r.kinds[kind]).filter(Boolean));
    const leadTracks = () => kindTracks(job.lead);
    const outDur = () => (job.T0 == null ? 0 : Math.max(0, job.wt - job.T0 - job.gapSecs));
    // A video's length. A player switching streams has none for a moment (Audio only switches the hidden
    // player's picture first), and without it the download could never tell it's complete: pick it up later.
    const vodLen = () => { if (!job.live && !(job.dur > 0) && v.duration > 0 && isFinite(v.duration)) job.dur = v.duration; return job.dur; };
    const edgeNow = () => { if (src) return src.liveNow(); const li = liveInfo(v); return li.dvr ? Math.max(li.dvr[1], li.edge) : li.edge; };

    /* -- state for the panel */
    function state() {
      let p = null, eta = null, speed = null;
      const now = Date.now();
      job.speedLog.push([now, job.wt]);
      while (job.speedLog.length > 2 && now - job.speedLog[0][0] > 8000) job.speedLog.shift();
      const [t1, w1] = job.speedLog[0];
      if (now - t1 > 1500 && job.T0 != null) speed = (job.wt - w1) / ((now - t1) / 1000);
      if (job.phase === 'fetch' || job.phase === 'catchup') {
        const end = job.live ? edgeNow() : job.dur, tot = end - job.S;
        p = tot > 0 ? Math.max(0, Math.min(1, (job.T0 == null ? 0 : job.wt - job.S) / tot)) : 0;
        if (speed > 0.05) eta = (end - job.wt) / (job.live ? Math.max(0.05, speed - 1) : speed);
      }
      return {
        phase: job.phase, live: job.live, p, eta, speed, bytes: job.out.pos, dur: outDur(), label: job.label, mode: job.mode,
        behind: job.live && (job.T0 != null || src) && job.phase !== 'prep' ? Math.max(0, edgeNow() - (job.T0 != null ? job.wt : job.S)) : 0, stop: job.stop, gaps: job.gapSecs,
        note: job.note, skipped: job.skipNote || '', warn: job.warn, error: job.error, partial: job.partial, ended: job.ended, nav: job.nav, result: job.result,
        bg: !!src
      };
    }
    function emit(force) {
      const now = Date.now();
      if (!force && now - lastEmit < 250) { if (!emitTo) emitTo = setTimeout(() => { emitTo = 0; emit(true); }, 260); return; }
      lastEmit = now;
      try { job.onupdate(state()); } catch (e) { /* the panel's problem */ }
    }

    /* -- finding the next piece to save */
    function better(a, b) {
      const ka = cfgKey(a.cfg) === job.lastKey, kb = cfgKey(b.cfg) === job.lastKey;
      if (ka !== kb) return ka;
      if (a.w * a.h !== b.w * b.h) return a.w * a.h > b.w * b.h;
      if (Math.abs(a.end - b.end) > 1e-3) return a.end > b.end;
      return a.gen > b.gen;
    }
    // Has the player loaded the video's last part? (its stated length can run a little past the real end)
    function atTail() {
      if (job.live || !v.buffered.length) return false;
      const le = lastEnd(v.buffered), quiet = Date.now() - job.lastData;
      return (le >= job.dur - 0.5 && quiet > 1500) || (job.dur - le < 2.5 && quiet > 4000);
    }
    function findLead() {
      const ads = job.live && !src ? store.adr.get(job.key) : null; // (a saved broadcast has no ads in it)
      const tailIn = atTail();
      let best = null, bestTr = null, later = Infinity, laterDone = false;
      for (const tr of leadTracks()) for (const g of tr.gops) {
        if (g.dead || !g.frames.length) continue;
        if (job.lockKey && cfgKey(g.cfg) !== job.lockKey) continue;
        if (ads && ads.some(([a, b]) => g.start < b && g.end > a)) continue; // Twitch's stitched-in ads
        // picture pieces must start right where the last one ended (at a keyframe); sound can be picked up mid-piece
        const ok = job.T0 == null ? g.start <= job.S + job.tol && g.end > job.S + 1e-3
          : job.lead === 'audio' ? g.start <= job.wt + job.tol && g.end > job.wt + 0.01
          : Math.abs(g.start - job.wt) <= job.tol;
        if (ok) { if (!best || better(g, best)) { best = g; bestTr = tr; } }
        else if (g.start > (job.T0 == null ? job.S : job.wt) && g.start < later) { later = g.start; laterDone = g !== tr.cur; }
      }
      if (best) {
        // a piece still being added to can't be saved yet (unless nothing more will come)
        const done = best !== bestTr.cur || job.finishing || !!job.next || (!job.live && (best.end >= job.dur - 0.15 || tailIn));
        return done ? { g: best } : { wait: true };
      }
      return { later, laterDone };
    }

    /* -- writing */
    // A sound packet starting more than half a packet before the end of what's written is one already saved.
    const dupTol = (f) => Math.max(2e-3, (f.dur || 0.02) * 0.5);
    function writeAudio(limit, force) {
      if (!job.follow || job.at < 0) return;
      const list = [];
      for (const tr of kindTracks('audio')) for (const g of tr.gops) {
        if (g.dead || g.end <= job.awt + 1e-4 || g.start >= limit) continue;
        for (const f of g.frames) if (f.pts >= job.awt - dupTol(f) && f.pts < limit) list.push([f, g.cfg]);
      }
      list.sort((a, b) => a[0].pts - b[0].pts);
      for (const [f, cfg] of list) {
        if (f.pts < job.awt - dupTol(f)) continue;           // the same sound kept twice (stamps can wobble by a ms)
        // a hole: wait for it to arrive (the sound may simply start a moment after the picture)
        if (f.pts > job.awt + 0.12 && !force && (job.aStarted || f.pts > job.awt + 2.5)) break;
        const e = entryFor(cfg);
        if (!e) continue;
        writeAudioSample(f, cfg, e);
      }
    }
    function writeAudioSample(f, cfg, e) {
      const t = job.out.tracks[job.at];
      if (!t.ts) t.ts = cfg.codec === 'opus' ? 48000 : cfg.sampleRate || 48000;
      const sd = job.out.entry(job.at, e, cfgKey(cfg), 0, 0);
      job.out.sample(job.at, { dts: f.pts - job.shift, pts: f.pts - job.shift, dur: f.dur, key: true, data: f.data, sd });
      job.awt = f.pts + f.dur;
      job.aStarted = true;
      job.progAt = Date.now();
    }
    async function writeLead(g) {
      job.holeSince = 0;
      if (job.T0 == null) {
        job.T0 = job.shift = job.wt = g.start;
        job.awt = g.start - 0.05;
        job.firstGop = true;
        const fps = fpsOf(g);
        job.tol = job.lead === 'audio' ? 0.05 : Math.min(0.2, Math.max(0.05, 1.5 / fps));
      }
      if (job.follow) writeAudio(g.start);
      if (job.lead === 'audio') {
        const e = entryFor(g.cfg);
        if (!e) throw new Error('This sound format can’t be saved as M4A.');
        for (const f of g.frames) if (f.pts >= job.awt - dupTol(f)) writeAudioSample(f, g.cfg, e);
        job.wt = job.awt;
      } else if (job.tx) {
        await job.tx.gop(g, job.shift, job.firstGop);
      } else {
        const e = entryFor(g.cfg);
        if (!e) throw new Error('This video format can’t be saved as MP4.');
        const sd = job.out.entry(job.vt, e, cfgKey(g.cfg), g.w, g.h), first = g.frames[0], pp = paramPrefix(g.cfg);
        for (const f of g.frames) {
          if (job.firstGop && f !== first && f.pts < g.start - 1e-6) continue; // open-GOP leftovers of the piece before
          let data = f.data;
          if (f === first && pp) { data = new Uint8Array(pp.length + f.data.length); data.set(pp); data.set(f.data, pp.length); }
          job.out.sample(job.vt, { dts: f.dts - job.shift, pts: f.pts - job.shift, dur: f.dur, key: f === first, data, sd });
        }
      }
      job.firstGop = false;
      job.wt = Math.max(job.wt, g.end);
      job.progAt = Date.now();
      job.lastKey = cfgKey(g.cfg);
      store.dlProtect = { key: job.key, s: Math.min(job.wt, job.follow ? job.awt : job.wt) - 1, e: Infinity };
      checkStop();
    }
    // A live stream lost a stretch (stall, reconnect, ad): close the hole so picture and sound stay together.
    async function squash(t2) {
      if (job.follow) {
        writeAudio(job.wt);
        if (job.awt < job.wt - 0.15) {
          if (!job.sqWait) job.sqWait = Date.now();
          if (Date.now() - job.sqWait < 2500 && !job.finishing) return false;
          writeAudio(job.wt, true);
        }
      }
      job.sqWait = 0;
      job.gapSecs += t2 - job.wt;
      job.shift += t2 - job.wt;
      job.wt = t2;
      if (job.awt < t2) job.awt = t2;
      job.firstGop = true;
      return true;
    }
    // Live players sometimes start a new MediaSource (reconnects, quality changes, after ads).
    function followMs() {
      const g = groupFor(v), cur = g && g.cur;
      if (!cur || cur.ad || cur === job.ms || cur === job.next || !cur.sbs.length) return;
      if (!job.ms || job.T0 == null) { job.ms = cur; return; }
      job.next = cur;
    }
    function switchMs() {
      job.ms = job.next;
      job.next = null;
      let first = Infinity, near = Infinity;
      for (const tr of leadTracks()) for (const g of tr.gops) {
        if (g.dead || !g.frames.length) continue;
        first = Math.min(first, g.start);
        if (g.start >= job.wt - job.tol) near = Math.min(near, g.start);
      }
      if (!isFinite(first) || (isFinite(near) && near - job.wt < 600)) return; // same clock: carry on (or close a hole)
      if (job.follow) writeAudio(job.wt, true);
      const outEnd = job.wt - job.shift; // its clock starts somewhere else: continue from its first piece
      job.shift = first - outEnd;
      job.wt = job.awt = first;
      job.firstGop = true;
    }
    function checkStop() {
      if (job.finishing || !job.live || job.T0 == null) return;
      const r = job.stop;
      if ((r.mode === 'edge' && job.wt >= job.edge0 - 0.5) || (r.mode === 'after' && outDur() >= r.secs)) { job.cap = job.wt; finish(); }
    }

    async function step() {
      if (job.dead || job.phase === 'prep' || job.phase === 'done' || job.phase === 'error') return;
      for (let n = 0; n < 500 && !job.dead; n++) {
        if (job.cap != null && job.wt >= job.cap) break; // a stop rule was met: nothing after it
        if (job.live && !src) followMs();
        const r = findLead();
        if (r.g) { await writeLead(r.g); continue; }
        if (r.wait) break;
        // nothing at the very start: begin with the first piece (a video's first frame is often a little after 0)
        if (job.T0 == null) { if (isFinite(r.later) && (!job.driving || r.later - job.S < 3)) { job.S = r.later; continue; } break; }
        if (job.live) {
          if (job.next) { switchMs(); continue; }
          if (isFinite(r.later) && r.later - job.wt < 3600) {
            if (!job.holeSince) job.holeSince = Date.now();
            if ((r.laterDone || job.finishing || Date.now() - job.holeSince > 3000) && await squash(r.later)) continue;
          }
        }
        break;
      }
      if (job.follow && job.T0 != null) {
        writeAudio(job.wt);
        if (job.live && job.wt - job.awt > 4) writeAudio(job.wt, true);
      }
      if (!job.live && job.T0 != null && !job.finishing && vodDone()) finish();
      if (src) src.prune(job);
      emit();
    }
    function pump() {
      if (pumping) { again = true; return pumpP; }
      pumping = true;
      pumpP = (async () => {
        try { do { again = false; await step(); } while (again && !job.dead); }
        catch (e) { fail(e); }
        finally { pumping = false; }
      })();
      return pumpP;
    }

    function maxEnd(tracks, key) { let m = -Infinity; for (const tr of tracks) for (const g of tr.gops) if (!g.dead && g.frames.length && (!key || cfgKey(g.cfg) === key)) m = Math.max(m, g.end); return m; }
    function vodDone() {
      const end = job.dur;
      if (!(end > 0)) return false;
      const tailIn = atTail();
      const leadOk = job.wt >= end - 0.35 || (tailIn && maxEnd(leadTracks(), job.lockKey) <= job.wt + job.tol);
      if (!leadOk) return false;
      if (!job.follow) return true;
      return job.awt >= end - 0.35 || (tailIn && maxEnd(kindTracks('audio')) <= job.awt + 0.05);
    }

    /* -- walking the player through what's still needed (a video, or the rewindable part of a live stream) */
    function covered(tracks, key) {
      const list = [];
      for (const tr of tracks) for (const g of tr.gops) if (!g.dead && g.frames.length && (!key || cfgKey(g.cfg) === key)) list.push([g.start, g.end]);
      return mergeRanges(list);
    }
    function missFrom(ranges, t) { for (const [a, b] of ranges) { if (a > t + 0.3) break; if (b > t) t = b; } return t; }
    // The earliest moment still to be fetched: of the picture from where it's written up to, and of the sound from its own point.
    function firstMissing(end) {
      let t;
      if (job.T0 == null) t = missFrom(covered(leadTracks(), job.lockKey), job.S);
      else {
        t = missFrom(covered(leadTracks(), job.lockKey), job.wt);
        if (job.follow) {
          const ar = covered(kindTracks('audio'));
          let a = Math.max(job.awt, job.wt - 30);
          if (!job.aStarted) { const r0 = ar.find((r) => r[1] > a); if (r0 && r0[0] - a < 2.5) a = Math.max(a, r0[0]); }
          t = Math.min(t, missFrom(ar, a));
        }
      }
      return t >= end - 1 ? null : t;
    }
    function seekTo(t) {
      const since = Date.now() - job.lastSeek;
      if (since < 300 || (v.seeking && since < 5000)) return; // a player stuck mid-seek gets asked again
      if (Math.abs(v.currentTime - Math.max(0, t)) < 0.05 && v.seeking) t -= 0.7;
      job.lastSeek = Date.now();
      v.currentTime = Math.max(0, t);
    }
    async function bounce() { // YouTube: changing the quality makes its player start a fresh stream
      const info = await pageCall('yt:info');
      if (!info || !info.qualities) return;
      const other = info.qualities.find((x) => x.q !== job.q.q && x.q !== 'auto');
      if (!other) return;
      await pageCall('yt:setq', { q: other.q });
      await sleep(1200);
      await pageCall('yt:setq', { q: job.q.q });
    }
    // Nothing new for a while although the player was asked for it: it won't send this part again
    // (it had it before Elevix was watching, or the video really has a hole). Step over it.
    function unstick(M) {
      job.progAt = Date.now();
      if (++job.unsticks > 6) { fail(new Error(`The player stopped sending the video at ${fmtClock(M)}.`)); return; }
      if (job.T0 == null) {
        const r = findLead();
        // a live stream that won't go back at all (only the live moment comes, or nothing does)
        if (job.live && job.phase === 'catchup' && (job.unsticks >= 2 || (isFinite(r.later) && edgeNow() - r.later < 90))) { fromLiveNow(r.later); return; }
        if (isFinite(r.later)) { job.S = r.later; job.skipNote = `Starts at ${fmtClock(r.later)} — the player wouldn’t send the part before it.`; pump(); return; }
      } else if (job.follow && job.awt < job.wt - 0.3) {
        writeAudio(job.wt, true); // a hole in the sound only
        pump();
        return;
      } else {
        const r = findLead();
        if (isFinite(r.later) && r.later - job.wt < 30) {
          job.skipNote = `Skipped ${Math.max(1, Math.round(r.later - job.wt))} s at ${fmtClock(job.wt - job.T0)} that the player wouldn’t send again.`;
          job.wt = r.later;
          job.firstGop = true;
          pump();
          return;
        }
      }
      job.lastSeek = 0;
      seekTo(M - 1.5);
    }
    // Asked to rewind a live stream that won't be rewound: record it from the live moment instead.
    function fromLiveNow(later) {
      job.skipNote = isYT && ytDvr.get(ytVid()) === true ? 'YouTube wouldn’t send the earlier part, so the recording starts from the live moment.' : NO_REWIND;
      const edge = edgeNow();
      if (job.playMode) { job.playMode = false; v.playbackRate = job.rate0; }
      job.driving = false;
      job.phase = 'live';
      if (!DLF) v.muted = job.wasMuted;
      goLive(v);
      v.play().catch(() => {});
      // what it already has of the last minute or so starts it, else the first piece from the live moment on
      job.S = isFinite(later) && edge - later < 90 ? later : Math.max(job.S, edge - 2);
      job.progAt = job.lastData = Date.now();
      emit(true);
      pump();
    }
    // The hidden copy's player: at 2× from its own speed menu (YouTube keeps that in the page, not in your
    // settings) and kept playing. It is never heard: hook.js keeps its video muted underneath the player.
    function dlfPlay() {
      const now = Date.now();
      if (!job.fast) { job.fast = true; job.rateAt = 0; }
      if (v.playbackRate < 1.5 && now - job.rateAt > 3000) { job.rateAt = now; pageCall('yt:rate', { r: 2 }); }
      if (v.paused && !v.ended) v.play().catch(() => {});
    }
    function drive() {
      if (!job.driving || job.dead || job.finishing) return;
      if (adNow()) { job.note = 'An ad is playing — the download carries on after it.'; return; }
      job.note = '';
      const end = job.live ? edgeNow() : vodLen();
      if (!job.live && !(end > 0)) return; // its length isn't known yet
      const M = firstMissing(end);
      if (M == null) { if (job.fast && !v.paused) v.pause(); return; } // all in: stop before YouTube's autoplay moves on
      if (Date.now() - job.progAt > 12000) { unstick(M); return; }
      if (job.T0 != null && M - job.wt > 90) { if (job.fast && !v.paused) v.pause(); return; } // the saver is behind (re-encoding): don't fetch further ahead yet
      const ct = v.currentTime, be = bufEnd(v, ct);
      if (job.live && M >= end - 10) { // caught up: let it play from here, now as a live recording
        if (M < ct - 0.5 || M > be + 0.5) v.currentTime = Math.max(0, M - 0.3);
        if (job.playMode) { job.playMode = false; v.playbackRate = job.rate0; }
        job.driving = false; job.phase = 'live';
        v.muted = job.wasMuted;
        v.play().catch(() => {});
        emit(true);
        return;
      }
      // Playing fast, the player runs right up to the end of what it has, and the last stretch there only
      // counts once its next keyframe arrives. That's no hole: carry on hopping, don't wait or step back.
      const tail = !!job.fast && M <= be && be - M < 4 && bufEnd(v, M) >= be - 0.05;
      if (inBuf(v, M) && M < end - 2 && !tail) {
        // the player holds this part already (in another quality, or from before Elevix saw it)
        if (!job.stuckSince) job.stuckSince = Date.now();
        if (Date.now() - job.stuckSince > 2500) {
          job.stuckSince = 0;
          if (isYT && job.lockKey && job.bounces < 2) { job.bounces++; bounce(); }
          else if (job.lockKey) { job.lockKey = null; job.note = 'Part of it only came in another quality.'; }
          else seekTo(M - 0.3);
        }
        return;
      }
      job.stuckSince = 0;
      if ((M < ct - 0.5 && !tail) || M > be + 0.5) seekTo(M - 0.3);
      else if (DLF) {
        // The hidden copy of the page. For a video its player plays, muted, at the fastest speed YouTube's own
        // speed menu offers (2×), and is hopped to the end of what it has as soon as 2 s are in: YouTube's
        // server sends a playing player far more per round than a paused one (about 40–50× real time in
        // testing, against 3–35× hopped while paused). A live stream's catch-up is hopped while paused.
        if (!job.live) dlfPlay();
        if (be - ct >= (job.live ? 5 : 2)) seekTo(Math.max(ct, be - 0.5));
        else if (Date.now() - job.lastData > (job.fast ? 3000 : 1500) && Date.now() - job.lastSeek > 1500) seekTo(Math.max(ct, be - 0.3));
        return;
      }
      else if (be - ct > 6) seekTo(Math.max(ct, be - 2)); // keep its buffer short so it keeps downloading
      else if (!job.playMode && v.paused && !v.seeking && Date.now() - job.lastData > 1500 && Date.now() - job.lastSeek > 1500) {
        // some players only load while playing: let it play, muted and fast, until everything's fetched
        job.playMode = true;
        v.muted = true;
      }
      if (job.playMode) {
        if (v.playbackRate !== PLAY_RATE) v.playbackRate = PLAY_RATE;
        if (v.paused && !v.ended) v.play().catch(() => {});
      }
    }

    /* -- lifecycle */
    // "new data came" counts only this video's streams (another player on the page may keep loading)
    function actNow() {
      const list = src ? [job.ms] : job.live ? [job.ms, job.next, (groupFor(v) || {}).cur] : sameKey();
      let a = 0;
      for (const m of list) if (m && m.last > a) a = m.last;
      return a;
    }
    const onData = () => { const a = actNow(); if (a !== job.lastAct) { job.lastAct = a; job.lastData = Date.now(); } pump(); drive(); };
    function tick() {
      if (job.dead || job.phase === 'done' || job.phase === 'error') return;
      if (!src) vodLen();
      if (src) { // fed by the saved broadcast: the player and the page don't matter
        pump();
        if (src.error) { fail(new Error(src.error)); return; }
        if (job.phase === 'catchup' && job.T0 != null && edgeNow() - job.wt < 40) { job.phase = 'live'; emit(true); }
        if (job.closeAt && !job.finishing && (job.wt >= job.cap - 0.3 || src.drained || Date.now() - job.closeAt > 45000)) finish();
        else if (src.drained && !job.finishing) { job.ended = true; finish(); }
        job.warn = job.closeAt ? '' : src.warn || (job.phase === 'live' && job.T0 == null && Date.now() - job.progAt > 45000 ? 'Waiting for Twitch to save the stream…' : '');
        emit();
        return;
      }
      if (contentKey(location.href) !== job.key) {
        // the hidden copy can only move on by itself at the very end (YouTube's autoplay)
        job.nav = !DLF; job.partial = !job.live && !(DLF && job.wt >= job.dur - 1.5); finish(); return;
      }
      pump(); drive();
      if (job.live && job.phase === 'live' && !job.finishing) {
        const quiet = Date.now() - job.lastData;
        if (DLF && v.paused && !v.ended) v.play().catch(() => {}); // nobody watches it: keep it going
        job.warn = v.paused && !DLF ? 'The stream is paused here — only what the player plays is saved.' : quiet > 8000 ? 'Waiting for the stream…' : '';
        if (v.ended || (!v.paused && quiet > LIVE_END_WAIT)) { job.ended = true; finish(); }
      } else if (job.driving && Date.now() - job.lastData > 15000 && !adNow()) {
        job.warn = DLF ? 'YouTube is slow to send it — still trying…' : 'The player stopped loading. Press play for a moment.';
      } else job.warn = '';
      emit();
    }
    function cleanup() {
      clearInterval(timer);
      clearTimeout(emitTo);
      store.listeners.delete(onData);
      if (store.dlProtect && store.dlProtect.key === job.key) store.dlProtect = null;
      if (job.tx) { job.tx.close(); job.tx = null; }
      if (src) src.close();
      if (dlJob === job) dlJob = null;
    }
    function restore() {
      if (job.restored) return;
      job.restored = true;
      job.driving = false;
      try {
        if (job.playMode) { job.playMode = false; v.playbackRate = job.rate0; }
        if (job.fast) { v.pause(); job.fast = false; pageCall('yt:rate', { r: 1 }); }
        if (job.drove && !job.nav && !DLF) { // (the hidden copy is simply closed afterwards)
          if (!job.live) { v.pause(); v.currentTime = job.t0; if (!job.wasPaused) v.play().catch(() => {}); }
          v.muted = job.wasMuted;
        }
        if (job.ytPref) pageCall('yt:setq', { q: job.ytPref });
      } catch (e) { /* ignore */ }
    }
    function fail(e) {
      if (job.dead || job.phase === 'done' || job.phase === 'error') return;
      job.error = (e && e.message) || String(e);
      restore();
      try { if (job.out.count) { job.result = job.out.finish(); job.partial = true; } } catch (x) { /* nothing to keep */ }
      job.phase = 'error';
      cleanup();
      emit(true);
    }
    async function finish() {
      if (job.finishing || job.dead || job.phase === 'done' || job.phase === 'error') return;
      job.finishing = true;
      job.driving = false;
      job.phase = 'finishing';
      emit(true);
      try {
        for (let i = 0; i < 3; i++) { await pump(); while (pumping) await pumpP; }
        if (job.follow && job.T0 != null) writeAudio(job.wt + (job.cap != null ? 0 : 0.25), true);
        if (job.tx) { await job.tx.flush(); job.tx = null; }
        restore();
        if (!job.out.count) throw new Error(job.T0 == null ? 'Nothing was saved — the player didn’t load any video.' : 'Nothing was saved.');
        job.result = job.out.finish();
        job.phase = 'done';
      } catch (e) { job.finishing = false; fail(e); return; }
      cleanup();
      emit(true);
    }

    // The format of the locked quality: YouTube starts a new stream for it, whose first piece tells.
    async function waitLockKey(gen0, changed, src0) {
      const t0 = Date.now();
      while (Date.now() - t0 < 12000) {
        if (job.dead) throw cancelErr();
        const g = groupFor(v);
        const moved = !changed || (v.currentSrc && v.currentSrc !== src0) || Date.now() - t0 > 6000;
        if (g && g.cur && moved) {
          let fresh = null, newest = null;
          for (const tr of tracksOf({ list: [g.cur] }, 'video')) for (const x of tr.gops) {
            if (x.dead || !x.frames.length) continue;
            if (!newest || x.gen > newest.gen) newest = x;
            if (x.gen > gen0 && (!fresh || x.gen > fresh.gen)) fresh = x;
          }
          if (fresh) return cfgKey(fresh.cfg);
          if (!changed && newest && Date.now() - t0 > 1500) return cfgKey(newest.cfg);
        }
        await sleep(150);
      }
      return null; // no lock: take what comes, in the sharpest quality there is
    }

    // Twitch's saved broadcast: where to begin (its own clock counts from the stream's start), then follow it.
    function startFromSource() {
      job.edge0 = src.liveNow();
      if (job.from === 'dvr') job.S = 0;
      else if (job.from === 'kept') {
        const st = status(v), li = liveInfo(v);
        job.S = Math.max(0, job.edge0 - (st.ok && st.ranges.length ? Math.max(0, li.edge - st.ranges[0][0]) : 0));
      } else job.S = job.edge0;
      job.phase = job.edge0 - job.S > 40 ? 'catchup' : 'live';
      job.ms = src.ms;
      job.progAt = Date.now();
      timer = setInterval(tick, 500);
      src.start(job.S, () => { const a = actNow(); if (a !== job.lastAct) { job.lastAct = a; job.lastData = Date.now(); } pump(); }, () => (job.T0 != null ? job.wt : job.S));
      emit(true);
    }

    (async () => {
      try {
        if (src) {
          job.follow = job.lead === 'video' && src.hasAudio;
          if (job.lead === 'video') job.vt = job.out.track('video', 90000);
          if (job.follow || job.lead === 'audio') job.at = job.out.track('audio', 0);
          job.note = 'Opening Twitch’s saved copy of the stream…';
          emit(true);
          await src.ready();
          if (job.dead) return;
          job.note = '';
          startFromSource();
          return;
        }
        const st = status(v);
        if (!st.ok) throw new Error('This player hasn’t shared its video with Elevix yet. Refresh the page and try again.');
        if (st.encrypted || v.mediaKeys) throw new Error('This video is protected (DRM), so it can’t be downloaded.');
        job.follow = job.lead === 'video' && st.hasAudio;
        if (q.kind === 'yt') {
          const info = await pageCall('yt:info');
          if (!info) throw new Error('Couldn’t reach YouTube’s player. Refresh the page and try again.');
          noteYtDvr(info);
          job.ytPref = info.pref || 'auto';
          const changed = info.current !== q.q, gen0 = store.gen, src0 = v.currentSrc;
          if (changed) await pageCall('yt:setq', { q: q.q });
          job.note = 'Switching to ' + q.label + '…';
          emit(true);
          job.lockKey = await waitLockKey(gen0, changed, src0);
          job.note = '';
        }
        if (job.dead) return;
        if (job.lead === 'video') {
          job.vt = job.out.track('video', 90000);
          if (job.mode !== 'tx') {
            let c = null;
            for (const tr of leadTracksFor(groupFor(v))) for (const g of tr.gops) if (!g.dead && (!c || g.gen > c.gen)) c = g;
            if (c && !entryFor(c.cfg)) job.mode = 'tx'; // not storable in MP4 as it is: re-encode
          }
        }
        if (job.follow || job.lead === 'audio') job.at = job.out.track('audio', 0);
        if (job.mode === 'tx') {
          const info = sourceInfo(v, 0, Infinity) || { w: st.w || 1280, h: st.h || 720, fps: st.fps || 30 };
          const H = Math.min(info.h || 720, q.h || info.h || 720) & ~1, W = Math.max(2, Math.round((H * (info.w || 16)) / (info.h || 9) / 2) * 2);
          const fps = Math.min(60, Math.max(10, info.fps || 30));
          const vbps = Math.min(16e6, Math.max(0.6e6, W * H * fps * 0.09));
          job.label = H + 'p';
          job.tx = makeTranscoder(W, H, fps, vbps, (c) => {
            if (job.txSd < 0) job.txSd = job.out.entry(job.vt, box('avc1', ...VHEAD(W, H), box('avcC', c.avcC)), 'tx', W, H);
            job.out.sample(job.vt, { dts: c.ts, pts: c.ts, dur: 1 / fps, key: c.key, data: c.data, sd: job.txSd });
          });
          await job.tx.init();
        }
        const li = job.live ? liveInfo(v) : null;
        if (li) job.edge0 = li.dvr ? Math.max(li.dvr[1], li.edge) : li.edge;
        if (!job.live) { job.S = 0; job.driving = true; job.phase = 'fetch'; }
        else if (job.from === 'dvr' && li.dvr) { job.S = li.dvr[0]; job.driving = true; job.phase = 'catchup'; }
        else if (job.from === 'kept' && st.ranges.length) { job.S = st.ranges[0][0]; job.phase = 'live'; }
        else {
          if (job.live && job.from === 'dvr') job.skipNote = NO_REWIND;
          job.S = v.currentTime; job.phase = 'live';
        }
        if (job.driving) { job.drove = true; v.pause(); v.muted = true; }
        if (job.live) followMs();
        store.dlProtect = { key: job.key, s: job.S - 2, e: Infinity };
        job.progAt = Date.now();
        store.listeners.add(onData);
        timer = setInterval(tick, 500);
        emit(true);
        pump(); drive();
      } catch (e) { if (!(e && e.cancel)) fail(e); }
    })();

    return {
      get state() { return state(); },
      // live: save what's there and end; video: end early with what's saved so far
      stop() {
        if (src && job.phase === 'live' && !job.finishing && !job.closeAt) {
          // Twitch's copy runs ~15 s behind what you see: wait for it to reach the moment Stop was pressed
          job.closeAt = Date.now();
          job.cap = Math.max(job.wt, Math.min(job.cap != null ? job.cap : Infinity, src.liveNow()));
          job.phase = 'finishing';
          job.note = 'Saving the last seconds from Twitch…';
          emit(true);
          return;
        }
        if (!job.live && job.phase !== 'done') job.partial = true;
        finish();
      },
      // a copy of everything saved so far, while it keeps going
      snapshot() { try { return job.out.count ? job.out.finish() : null; } catch (e) { return null; } },
      setStop(r) { job.stop = r || { mode: 'end' }; checkStop(); emit(true); },
      cancel() {
        if (job.dead) return;
        job.dead = true;
        restore();
        cleanup();
        job.phase = 'cancelled';
        try { job.onupdate(state()); } catch (e) { /* ignore */ }
      },
      get driving() { return job.driving; },
      get live() { return job.live; }
    };
  }
  const leadTracksFor = (g) => (g ? tracksOf(g, 'video') : []);

  /* ---------------------------------------- Twitch: live streams from their start
     Twitch's player can't rewind a live stream, but most channels save the broadcast while it runs: a
     video that grows about 10–20 s behind live. Its pieces are plain MP4 fragments on Twitch's video
     servers (the same ones its player fetches to show a past broadcast), so they're fetched here directly,
     at download speed and in any of its qualities, and the recording keeps following it until the stream
     ends. The player you're watching isn't touched. A channel that doesn't save its broadcasts (or keeps
     them for subscribers) is recorded from the player, as before, without the "Stream start" option. */
  const TW_CID = 'kimne78kx3ncx6brgo4mv6wki5h1ko'; // the public client id of Twitch's own website
  const TW_NOT_CHANNEL = /^(directory|videos|settings|subscriptions|inventory|wallet|drops|search|downloads|turbo|jobs|login|signup|friends|messages|payments|prime|store|p|u)$/i;
  function twLogin(href) {
    try {
      const u = new URL(href || location.href);
      if (u.hostname === 'player.twitch.tv') return (u.searchParams.get('channel') || '').toLowerCase() || null;
      const p = u.pathname.split('/').filter(Boolean);
      const name = p[0] === 'popout' || p[0] === 'moderator' || p[0] === 'embed' ? p[1] : p[0];
      return name && /^\w{2,25}$/.test(name) && !TW_NOT_CHANNEL.test(name) ? name.toLowerCase() : null;
    } catch (e) { return null; }
  }
  async function twGql(query, variables) {
    const ac = new AbortController(), to = setTimeout(() => ac.abort(), 8000);
    try {
      const r = await fetch('https://gql.twitch.tv/gql', { method: 'POST', credentials: 'omit', signal: ac.signal, headers: { 'Client-ID': TW_CID, 'Content-Type': 'text/plain;charset=UTF-8' }, body: JSON.stringify({ query, variables }) });
      const j = await r.json();
      if (!j || !j.data) throw new Error('twitch: no answer');
      return j.data;
    } finally { clearTimeout(to); }
  }
  function m3uAttrs(s) {
    const o = {};
    s.replace(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g, (_, k, v) => { o[k] = v.replace(/^"|"$/g, ''); return ''; });
    return o;
  }
  // The qualities a saved broadcast comes in (its master playlist), sharpest first.
  function twVariants(text, base) {
    const names = new Map(), out = [], lines = text.split(/\r?\n/);
    for (const l of lines) if (l.startsWith('#EXT-X-MEDIA:')) { const a = m3uAttrs(l.slice(13)); if (a['GROUP-ID']) names.set(a['GROUP-ID'], a.NAME || a['GROUP-ID']); }
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
      const a = m3uAttrs(lines[i].slice(18)), url = (lines[i + 1] || '').trim();
      if (!url || url.startsWith('#')) continue;
      const group = a.VIDEO || '', res = /^(\d+)x(\d+)$/.exec(a.RESOLUTION || '');
      const audio = group === 'audio_only' || !/avc1|hvc1|hev1|av01/.test(a.CODECS || '');
      out.push({ group, name: names.get(group) || group, url: new URL(url, base).href, bw: +a.BANDWIDTH || 0, codecs: a.CODECS || '', w: res ? +res[1] : 0, h: res ? +res[2] : 0, fps: parseFloat(a['FRAME-RATE']) || 0, audio });
    }
    return out.sort((x, y) => (x.audio - y.audio) || (y.h - x.h) || (y.fps - x.fps) || (y.bw - x.bw));
  }
  // The channel's broadcast as Twitch is saving it: { id, created, variants } or { reason }.
  const twCache = new Map();
  let twLast = null;
  function twVod(login) {
    const c = twCache.get(login);
    if (c && Date.now() - c.at < 60000) return c.p;
    const p = (async () => {
      const d = await twGql('query($l:String!){user(login:$l){stream{id archiveVideo{id createdAt}}}}', { l: login });
      const s = d.user && d.user.stream;
      if (!s) return { reason: 'offline' };
      const av = s.archiveVideo;
      if (!av || !av.id) return { reason: 'novod' };
      const t = (await twGql('query($id:ID!){videoPlaybackAccessToken(id:$id,params:{platform:"web",playerBackend:"mediaplayer",playerType:"site"}){value signature}}', { id: av.id })).videoPlaybackAccessToken;
      if (!t) return { reason: 'novod' };
      const u = `https://usher.ttvnw.net/vod/${av.id}.m3u8?` + new URLSearchParams({ nauth: t.value, nauthsig: t.signature, allow_source: 'true', allow_audio_only: 'true', player: 'twitchweb', playlist_include_framerate: 'true', supported_codecs: 'avc1' });
      const r = await fetch(u, { credentials: 'omit' });
      if (r.status === 403) return { reason: 'restricted' };
      if (!r.ok) return { reason: 'error' };
      const variants = twVariants(await r.text(), u);
      if (!variants.length) return { reason: 'error' };
      return { id: av.id, login, created: Date.parse(av.createdAt), variants };
    })().catch(() => ({ reason: 'error' }));
    twCache.set(login, { at: Date.now(), p });
    return p;
  }

  // The seconds of the first track fragment in a piece (its own clock), to line it up with the playlist's.
  function firstTfdt(buf, tracks) {
    const box = (s, e, want, fn) => { for (let o = s; o + 8 <= e;) { const n = u32(buf, o); if (n < 8 || o + n > e) return null; if (cc4(buf, o + 4) === want) { const r = fn(o + 8, o + n); if (r != null) return r; } o += n; } return null; };
    return box(0, buf.length, 'moof', (s, e) => box(s, e, 'traf', (s2, e2) => {
      let id = 0, bt = null;
      for (let o = s2; o + 8 <= e2;) {
        const n = u32(buf, o), t = cc4(buf, o + 4);
        if (n < 8) break;
        if (t === 'tfhd') id = u32(buf, o + 12);
        else if (t === 'tfdt') bt = buf[o + 8] === 1 ? u64(buf, o + 12) : u32(buf, o + 12);
        o += n;
      }
      const tr = tracks && tracks.get(id);
      return bt != null && tr && tr.timescale ? bt / tr.timescale : null;
    }));
  }

  // MPEG-TS pieces (many of Twitch's saved broadcasts come as .ts files instead of MP4 fragments):
  // H.264 and AAC, read into the same frames the MP4 reader gives. One per broadcast, so its formats
  // (and the config objects the saved file's tracks hang on) carry over from piece to piece.
  const ADTS_SR = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const tsTime = (d, o) => ((d[o] >> 1) & 7) * 1073741824 + ((d[o + 1] << 22) | ((d[o + 2] >> 1) << 15) | (d[o + 3] << 7) | (d[o + 4] >> 1));
  function annexB(b) { // the NAL units of an H.264 access unit
    const out = [], n = b.length;
    let i = 0, s = -1;
    while (i + 2 < n) {
      if (b[i + 2] > 1) { i += 3; continue; }
      if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) {
        if (s >= 0) { let e = i; while (e > s && b[e - 1] === 0) e--; if (e > s) out.push(b.subarray(s, e)); }
        i += 3; s = i; continue;
      }
      i++;
    }
    if (s >= 0 && s < n) out.push(b.subarray(s, n));
    return out;
  }
  // The picture size from an H.264 sequence parameter set.
  function spsSize(sps) {
    try {
      const r = [];
      for (let i = 1; i < sps.length; i++) { if (i > 2 && sps[i] === 3 && sps[i - 1] === 0 && sps[i - 2] === 0) continue; r.push(sps[i]); } // drop emulation bytes
      let bit = 0;
      const u = (n) => { let v = 0; for (let k = 0; k < n; k++) { v = v * 2 + ((r[bit >> 3] >> (7 - (bit & 7))) & 1); bit++; } return v; };
      const ue = () => { let z = 0; while (!u(1)) { if (++z > 31) throw new Error('sps'); } return (2 ** z) - 1 + u(z); };
      const se = () => { const k = ue(); return k & 1 ? (k + 1) / 2 : -k / 2; };
      const prof = u(8); u(16); ue();
      let chroma = 1;
      if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(prof)) {
        chroma = ue(); if (chroma === 3) u(1);
        ue(); ue(); u(1);
        if (u(1)) for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) if (u(1)) { let last = 8, next = 8; for (let j = 0; j < (i < 6 ? 16 : 64); j++) { if (next) next = (last + se() + 256) % 256; last = next || last; } }
      }
      ue();
      const poc = ue();
      if (poc === 0) ue();
      else if (poc === 1) { u(1); se(); se(); const n = ue(); for (let i = 0; i < n; i++) se(); }
      ue(); u(1);
      const wm = ue() + 1, hm = ue() + 1, fmo = u(1);
      if (!fmo) u(1);
      u(1);
      let cl = 0, cr = 0, ct = 0, cb = 0;
      if (u(1)) { cl = ue(); cr = ue(); ct = ue(); cb = ue(); }
      const cx = chroma === 0 || chroma === 3 ? 1 : 2, cy = (chroma === 1 ? 2 : 1) * (2 - fmo);
      return { w: wm * 16 - (cl + cr) * cx, h: (2 - fmo) * hm * 16 - (ct + cb) * cy };
    } catch (e) { return null; }
  }
  class TsReader {
    constructor(fallback) { this.pmt = -1; this.vpid = -1; this.apid = -1; this.sps = null; this.pps = null; this.cfgs = new Map(); this.fb = fallback || {}; this.vdur = 1 / 30; }
    // A whole piece → [[cfg, frame], …] in stream order, times in seconds of the piece's own clock.
    parse(buf) {
      const out = [], pes = new Map();
      let o = 0;
      while (o + 188 <= buf.length && !(buf[o] === 0x47 && (o + 188 === buf.length || buf[o + 188] === 0x47))) o++;
      const flush = (pid) => { const p = pes.get(pid); pes.delete(pid); if (p && p.length) this.pes(pid, p.length === 1 ? p[0] : cat(p), out); };
      for (; o + 188 <= buf.length; o += 188) {
        if (buf[o] !== 0x47) { let k = o + 1; while (k + 188 <= buf.length && buf[k] !== 0x47) k++; o = k - 188; continue; } // lost step: find it again
        const pusi = buf[o + 1] & 0x40, pid = ((buf[o + 1] & 0x1f) << 8) | buf[o + 2], afc = (buf[o + 3] >> 4) & 3;
        let p = o + 4;
        if (afc & 2) p += 1 + buf[p];
        if (!(afc & 1) || p >= o + 188) continue;
        const pay = buf.subarray(p, o + 188);
        if (pid === 0) { if (pusi) this.pat(pay); continue; }
        if (pid === this.pmt) { if (pusi) this.pmtTable(pay); continue; }
        if (pid !== this.vpid && pid !== this.apid) continue;
        if (pusi) { flush(pid); pes.set(pid, [pay]); } else { const e = pes.get(pid); if (e) e.push(pay); }
      }
      for (const pid of [...pes.keys()]) flush(pid);
      // each picture lasts until the next one's decode time
      let prev = null;
      for (const [cfg, f] of out) {
        if (cfg.kind !== 'video') continue;
        if (prev) { const d = f.dts - prev.dts; if (d > 0 && d < 1) { prev.dur = d; this.vdur = d; } else prev.dur = this.vdur; }
        prev = f;
      }
      if (prev) prev.dur = this.vdur;
      return out;
    }
    pat(p) {
      const t = 1 + p[0], end = Math.min(p.length - 4, t + 3 + (((p[t + 1] & 15) << 8) | p[t + 2]) - 4);
      for (let i = t + 8; i + 4 <= end; i += 4) if ((p[i] << 8) | p[i + 1]) { this.pmt = ((p[i + 2] & 31) << 8) | p[i + 3]; return; }
    }
    pmtTable(p) {
      const t = 1 + p[0], end = Math.min(p.length - 4, t + 3 + (((p[t + 1] & 15) << 8) | p[t + 2]) - 4);
      let i = t + 12 + (((p[t + 10] & 15) << 8) | p[t + 11]);
      while (i + 5 <= end) {
        const type = p[i], pid = ((p[i + 1] & 31) << 8) | p[i + 2];
        if (type === 0x1b && this.vpid < 0) this.vpid = pid;
        else if (type === 0x0f && this.apid < 0) this.apid = pid;
        i += 5 + (((p[i + 3] & 15) << 8) | p[i + 4]);
      }
    }
    pes(pid, d, out) {
      if (d.length < 9 || d[0] !== 0 || d[1] !== 0 || d[2] !== 1) return;
      const fl = d[7];
      if (!(fl & 0x80)) return; // no time stamp
      const pts = tsTime(d, 9) / 90000, dts = (fl & 0xc0) === 0xc0 ? tsTime(d, 14) / 90000 : pts;
      const es = d.subarray(9 + d[8]);
      if (pid === this.vpid) this.video(es, pts, dts, out); else this.audio(es, pts, out);
    }
    video(es, pts, dts, out) {
      const keep = [];
      let key = false, size = 0;
      for (const n of annexB(es)) {
        const t = n[0] & 31;
        if (t === 7) { this.sps = n.slice(); continue; }
        if (t === 8) { this.pps = n.slice(); continue; }
        if (t === 9) continue; // access unit delimiter
        if (t === 5) key = true;
        keep.push(n); size += 4 + n.length;
      }
      if (!keep.length || !this.sps || !this.pps) return;
      const data = new Uint8Array(size);
      let w = 0;
      for (const n of keep) { const L = n.length; data[w] = L >>> 24; data[w + 1] = (L >> 16) & 255; data[w + 2] = (L >> 8) & 255; data[w + 3] = L & 255; data.set(n, w + 4); w += 4 + L; }
      out.push([this.vcfg(), { pts, dts, dur: 0, key, data }]);
    }
    vcfg() {
      const s = this.sps, p = this.pps, k = 'v' + hashBytes(s) + hashBytes(p);
      let c = this.cfgs.get(k);
      if (!c) {
        const avcC = cat([by(1, s[1], s[2], s[3], 0xff, 0xe1), b16(s.length), s, by(1), b16(p.length), p]);
        const sz = spsSize(s) || { w: this.fb.w || 0, h: this.fb.h || 0 };
        c = { kind: 'video', encrypted: false, width: sz.w, height: sz.h, codec: 'avc1.' + hex2(s[1]) + hex2(s[2]) + hex2(s[3]), description: avcC, format: 'avc1' };
        this.cfgs.set(k, c);
      }
      return c;
    }
    audio(es, pts, out) {
      let o = 0, k = 0;
      while (o + 7 <= es.length) {
        if (es[o] !== 0xff || (es[o + 1] & 0xf6) !== 0xf0) { o++; continue; } // ADTS sync
        const hdr = es[o + 1] & 1 ? 7 : 9, ot = ((es[o + 2] >> 6) & 3) + 1, sfi = (es[o + 2] >> 2) & 15;
        const ch = ((es[o + 2] & 1) << 2) | (es[o + 3] >> 6), len = ((es[o + 3] & 3) << 11) | (es[o + 4] << 3) | (es[o + 5] >> 5);
        const sr = ADTS_SR[sfi];
        if (!sr || len <= hdr || o + len > es.length) break;
        const key = 'a' + ot + '.' + sfi + '.' + ch;
        let c = this.cfgs.get(key);
        if (!c) { c = { kind: 'audio', encrypted: false, channels: ch || 2, sampleRate: sr, codec: 'mp4a.40.' + ot, description: by((ot << 3) | (sfi >> 1), ((sfi & 1) << 7) | ((ch || 2) << 3)), format: 'mp4a' }; this.cfgs.set(key, c); }
        const dur = 1024 / sr, t = pts + k * dur;
        out.push([c, { pts: t, dts: t, dur, key: true, data: es.slice(o + hdr, o + len) }]);
        k++; o += len;
      }
    }
  }

  // A download source that reads the saved broadcast: its pieces go into a private record the download
  // job reads like a player's (they're dropped again once written).
  function makeTwSource(vod, variant) {
    const ms = { id: 'twitch:' + (vod && vod.id), key: 'twitch', url: null, dur: NaN, sbs: [], ad: false, encrypted: false, seen: true, worker: false, last: 0 };
    const rec = { id: ms.id, ms, mime: 'video/mp4', parser: null, kinds: {} };
    ms.sbs.push(rec);
    const ac = new AbortController(), inflight = new Map();
    const P = { segs: [], ended: false, total: 0, skew: NaN, grewAt: Date.now(), loadedAt: 0, checkedAt: 0 };
    let fi = 0, pi = 0, from = 0, off = null, curMap = null, closed = false, readyP = null, onData = () => {}, getWt = () => from, ts = null, unread = 0;

    async function fetchBytes(url, piece) {
      for (let k = 0; !closed; k++) {
        try {
          const r = await fetch(url, { credentials: 'omit', signal: ac.signal });
          if (r.ok) { const b = new Uint8Array(await r.arrayBuffer()); if (piece) src.warn = ''; return b; }
          if (r.status >= 400 && r.status < 500 && k >= 2) return null; // not there (any more): skip it
        } catch (e) { if (closed) return null; }
        if (piece && k >= 2) src.warn = 'Connection trouble — still trying…';
        await sleep(Math.min(10000, 700 * (k + 1)));
      }
      return null;
    }
    async function loadPlaylist() {
      const r = await fetch(variant.url, { credentials: 'omit', cache: 'no-store', signal: ac.signal });
      if (!r.ok) throw new Error(r.status === 403 ? 'Twitch keeps this broadcast for subscribers only.' : `Twitch didn’t send its saved copy of the stream (error ${r.status}).`);
      const lines = (await r.text()).split(/\r?\n/), segs = [];
      let t = 0, dur = 0, map = null, disc = false, tdtg = NaN, total = NaN;
      for (const l of lines) {
        if (l.startsWith('#EXTINF:')) dur = parseFloat(l.slice(8)) || 0;
        else if (l.startsWith('#EXT-X-MAP:')) map = new URL(m3uAttrs(l.slice(11)).URI || '', variant.url).href;
        else if (l.startsWith('#EXT-X-DISCONTINUITY')) disc = true;
        else if (l.startsWith('#EXT-X-TWITCH-TOTAL-SECS:')) total = parseFloat(l.slice(25));
        else if (l.startsWith('#ID3-EQUIV-TDTG:')) tdtg = Date.parse(l.slice(16).trim() + 'Z');
        else if (l.startsWith('#EXT-X-ENDLIST')) P.ended = true;
        else if (l && !l.startsWith('#')) { segs.push({ url: new URL(l, variant.url).href, t, dur, map, disc }); t += dur; disc = false; }
      }
      if (segs.length > P.segs.length) { P.grewAt = Date.now(); src.warn = ''; }
      if (segs.length >= P.segs.length) { P.segs = segs; P.total = t; } // it only ever grows
      if (isFinite(tdtg) && isFinite(total) && vod.created) P.skew = total - (tdtg - vod.created) / 1000;
      P.loadedAt = Date.now();
    }
    // No new pieces for a minute and no end mark: has the stream ended (or a new one begun)?
    async function checkGone() {
      if (P.ended || Date.now() - P.grewAt < 60000 || Date.now() - P.checkedAt < 30000) return;
      P.checkedAt = Date.now();
      try {
        const d = await twGql('query($l:String!){user(login:$l){stream{archiveVideo{id}}}}', { l: vod.login });
        const s = d.user && d.user.stream;
        if (!s || !s.archiveVideo || s.archiveVideo.id !== vod.id) P.ended = true;
      } catch (e) { /* ask again later */ }
    }
    // A piece into the record, its clock moved onto the broadcast's (its playlist time). Returns frames read.
    function feed(seg, buf) {
      const g0 = store.gen, line = (b) => { if (b != null && (off == null || seg.disc || Math.abs(b + off - seg.t) > 1.5)) off = seg.t - b; };
      if (buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47)) { // MPEG-TS
        if (!ts) ts = new TsReader(variant);
        let list = [];
        try { list = ts.parse(buf); } catch (e) { list = []; }
        if (!list.length) return 0;
        let b = Infinity;
        for (const x of list) if (x[1].pts < b) b = x[1].pts;
        line(b);
        const ctx = { tso: off || 0, aws: -Infinity, awe: Infinity };
        for (const [cfg, f] of list) addFrame(rec, cfg, f, ctx);
        return list.length;
      }
      if (!rec.parser) return 0; // MP4 fragments without their header piece
      line(firstTfdt(buf, rec.parser.tracks));
      let n = 0;
      const p = rec.parser, push = p.onFrame;
      p.onFrame = (cfg, f, ctx) => { n++; push(cfg, f, ctx); };
      try { p.push(buf, { tso: off || 0, aws: -Infinity, awe: Infinity }); } catch (e) { p.reset(); }
      p.onFrame = push;
      return n || (store.gen !== g0 ? 1 : 0);
    }
    async function loop() {
      while (!closed) {
        try {
          if (pi === fi && !inflight.size) while (fi < P.segs.length && P.segs[fi].t + P.segs[fi].dur <= from) { fi++; pi++; } // before the start
          const wt = getWt();
          // several pieces on the way at once (small ones are limited by round trips, not bandwidth)
          const n = variant.bw > 4e6 ? 4 : 6;
          while (inflight.size < n && fi < P.segs.length && P.segs[fi].t < wt + 120) { inflight.set(fi, fetchBytes(P.segs[fi].url, true)); fi++; }
          if (pi < fi) {
            const seg = P.segs[pi];
            if (seg.map && seg.map !== curMap) { // a (new) header piece: the formats of what follows
              const init = await fetchBytes(seg.map);
              if (closed) return;
              if (init) {
                rec.parser = new Mp4Stream((cfg, f, ctx) => addFrame(rec, cfg, f, ctx));
                rec.parser.push(init, { tso: 0, aws: -Infinity, awe: Infinity });
                for (const tr of Object.values(rec.kinds)) tr.cur = null;
                curMap = seg.map; off = null;
              }
            }
            const buf = await inflight.get(pi);
            inflight.delete(pi);
            if (closed) return;
            if (seg.disc) for (const tr of Object.values(rec.kinds)) tr.cur = null;
            if (buf) {
              // pieces keep coming but nothing in them can be read: say so instead of sitting at 0 %
              if (feed(seg, buf)) unread = 0;
              else if (++unread >= 4) { src.error = 'Couldn’t read Twitch’s saved copy of this stream (an unknown format). Try “Now”, which records from the player.'; return; }
            }
            pi++;
            ms.last = ++store.act;
            onData();
            continue;
          }
          if (P.ended) { src.drained = true; onData(); return; }
          if (Date.now() - P.grewAt > 30000) src.warn = 'Twitch hasn’t added to the stream for a while — waiting…';
          await sleep(Math.max(500, 4000 - (Date.now() - P.loadedAt)));
          if (closed) return;
          await loadPlaylist();
          await checkGone();
        } catch (e) {
          if (closed) return;
          src.warn = 'Connection trouble — still trying…';
          await sleep(3000);
        }
      }
    }
    const src = {
      ms, hasAudio: !!variant && !variant.audio && /mp4a/.test(variant.codecs || 'mp4a'), warn: '', error: '', drained: false,
      ready() {
        if (!readyP) readyP = (async () => {
          if (!vod || !variant) throw new Error('Open the Download panel again, then start the recording.');
          await loadPlaylist();
        })();
        return readyP;
      },
      // the broadcast's clock at the moment you're watching (what the player shows is a few seconds behind)
      liveNow() {
        if (P.ended) return P.total;
        const sk = isFinite(P.skew) && Math.abs(P.skew) < 120 ? P.skew : 0;
        return Math.max(P.total, (Date.now() - vod.created) / 1000 + sk - 3);
      },
      start(t0, cb, wt) { from = t0; onData = cb; if (wt) getWt = wt; loop(); },
      // written pieces aren't needed any more
      prune(j) {
        const lim = j.T0 == null ? j.S - 5 : Math.min(j.wt, j.follow ? j.awt : j.wt) - 2;
        for (const tr of Object.values(rec.kinds)) {
          while (tr.gops.length && tr.gops[0] !== tr.cur && tr.gops[0].end < lim) { const g = tr.gops.shift(); store.bytes -= g.bytes; g.frames = []; g.dead = true; }
        }
      },
      close() {
        if (closed) return;
        closed = true;
        try { ac.abort(); } catch (e) { /* ignore */ }
        for (const tr of Object.values(rec.kinds)) { for (const g of tr.gops) { store.bytes -= g.bytes; g.frames = []; g.dead = true; } tr.gops = []; tr.cur = null; }
      }
    };
    return src;
  }
  function startTwitch(v, o) {
    const vod = twLast && twLast.vod && twLast.vod.variants ? twLast.vod : null;
    const variant = vod && vod.variants.find((x) => x.group === o.quality.tw);
    return startDownload(v, { ...o, src: makeTwSource(vod, variant) });
  }

  /* ---------------------------------------- YouTube: downloading in a hidden copy of the page
     YouTube's servers send video only to a player, and only around where it's playing. So the download
     runs in a second, hidden copy of the watch page: its own player fetches the video, hopped along at
     full speed, while yours keeps playing untouched. That copy is opened by the page below with a
     one-time code in its window name, so only this page can talk to it. */
  const DLF_ORIGIN = 'https://www.youtube.com';

  // Inside the hidden copy: waits for its player, runs the download there, and reports to the page.
  function frameAgent() {
    const nonce = window.name.slice('elevixdl:'.length); // the one-time code after the prefix
    try { document.documentElement.setAttribute('data-elevix-dlf', '1'); } catch (e) { /* ignore */ } // lets the page tell Elevix runs here
    let port = null, job = null, started = false, gone = false, lastNote = '', lowPref = null;
    const send = (m) => { try { if (port) port.postMessage(m); } catch (e) { /* the page went away */ } };
    const hello = () => { if (!port) try { window.parent.postMessage({ __elevixDLF: 'hello', nonce }, DLF_ORIGIN); } catch (e) { /* ignore */ } };
    const hi = setInterval(hello, 500);
    hello();
    addEventListener('message', (e) => {
      if (port || e.source !== window.parent || e.origin !== DLF_ORIGIN || !e.data || e.data.__elevixDLF !== 'port' || e.data.nonce !== nonce || !e.ports || !e.ports[0]) return;
      e.stopImmediatePropagation();
      port = e.ports[0];
      clearInterval(hi);
      port.onmessage = (ev) => onCmd(ev.data || {});
    }, true);
    const prep = (note) => { if (note !== lastNote) { lastNote = note; send({ t: 'state', s: { phase: 'prep', note } }); } };
    const ytError = () => {
      const e = document.querySelector('#movie_player .ytp-error');
      if (!e || getComputedStyle(e).display === 'none') return '';
      const r = e.querySelector('.ytp-error-content-wrap-reason');
      return ((r && r.textContent) || 'YouTube wouldn’t play it in the background.').trim();
    };
    async function begin(o) {
      if (started) return;
      started = true;
      // YouTube's ads before a video can run for minutes: time on an ad doesn't count against the player
      // (up to 10 minutes of them), so a long ad no longer ends the download before it starts.
      const t0 = Date.now();
      let deadline = t0 + 120000, v = null;
      for (;;) { // its player: up, past any ad, and seen by the tap
        if (gone) return;
        if (Date.now() > deadline) throw new Error('YouTube’s player didn’t start in the background. Try again.');
        const err = ytError();
        if (err) throw new Error(err);
        v = document.querySelector('#movie_player video.html5-main-video') || document.querySelector('#movie_player video');
        if (v && adNow()) {
          deadline = Math.min(Math.max(deadline, Date.now() + 60000), t0 + 720000);
          prep('An ad is playing in the background player — the download starts after it.');
        } else if (v && v.readyState >= 1 && status(v).ok) break;
        else prep('Starting a background player…');
        await sleep(250);
      }
      if (o.quality.kind === 'audio') { // only the sound is wanted: the lightest picture saves data
        const info = await pageCall('yt:info');
        const low = info && info.qualities && info.qualities.filter((x) => x.q !== 'auto').slice(-1)[0];
        if (low) {
          lowPref = info.pref || 'auto';
          await pageCall('yt:setq', { q: low.q });
          // the switch starts a new stream: wait until the player knows the video's length again
          for (let i = 0; i < 40 && !gone; i++) {
            await sleep(250);
            v = document.querySelector('#movie_player video.html5-main-video') || document.querySelector('#movie_player video') || v;
            if (i >= 2 && v.readyState >= 1 && v.duration > 0 && isFinite(v.duration)) break;
          }
        }
      }
      if (gone) return;
      job = startDownload(v, {
        quality: o.quality, live: o.live, from: o.from, stop: o.stop,
        onUpdate: (s) => {
          send({ t: 'state', s });
          if ((s.phase === 'done' || s.phase === 'error') && lowPref) { pageCall('yt:setq', { q: lowPref }); lowPref = null; }
        }
      });
    }
    function onCmd(m) {
      if (m.t === 'start') { begin(m.o || {}).catch((e) => send({ t: 'state', s: { phase: 'error', error: (e && e.message) || String(e) } })); return; }
      if (m.t === 'cancel') { gone = true; if (job) job.cancel(); return; }
      if (!job) return;
      if (m.t === 'stop') job.stop();
      else if (m.t === 'setStop') job.setStop(m.r);
      else if (m.t === 'snap') send({ t: 'snap', id: m.id, blob: job.snapshot() });
    }
  }

  // On the page: opens the hidden copy and stands in for its download (same controls as startDownload's).
  function startFrameDownload(v, o) {
    const key = contentKey(location.href), id = key.startsWith('yt:') ? key.slice(3) : '';
    const AB = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => AB[b & 63]).join('');
    const onupdate = o.onUpdate || (() => {});
    let st = {
      phase: 'prep', live: !!o.live, p: null, eta: null, speed: null, bytes: 0, dur: 0, label: o.quality.label || '', mode: 'remux',
      behind: 0, stop: o.stop || { mode: 'end' }, gaps: 0, note: 'Starting a background player…', skipped: '', warn: '',
      error: null, partial: false, ended: false, nav: false, result: null, bg: true
    };
    let port = null, frame = null, dead = false, snapSeq = 0, boot = 0;
    const snaps = new Map();
    const emit = () => { try { onupdate(st); } catch (e) { /* the panel's problem */ } };
    const close = () => { if (frame) { frame.remove(); frame = null; } };
    const end = () => {
      dead = true;
      removeEventListener('message', onMsg, true);
      clearTimeout(boot);
      for (const r of snaps.values()) r(null);
      snaps.clear();
      setTimeout(close, 1500);
    };
    const fail = (msg) => { if (dead) return; st = { ...st, phase: 'error', error: msg }; end(); emit(); };
    function onMsg(e) {
      if (port || dead || !frame || e.source !== frame.contentWindow || e.origin !== DLF_ORIGIN || !e.data || e.data.__elevixDLF !== 'hello' || e.data.nonce !== nonce) return;
      e.stopImmediatePropagation();
      clearTimeout(boot);
      const ch = new MessageChannel();
      port = ch.port1;
      port.onmessage = (ev) => onFrame(ev.data || {});
      frame.contentWindow.postMessage({ __elevixDLF: 'port', nonce }, DLF_ORIGIN, [ch.port2]);
      port.postMessage({ t: 'start', o: { quality: o.quality, live: !!o.live, from: o.from, stop: st.stop } });
    }
    function onFrame(m) {
      if (dead) return;
      if (m.t === 'snap') { const r = snaps.get(m.id); if (r) { snaps.delete(m.id); r(m.blob || null); } return; }
      if (m.t !== 'state' || !m.s) return;
      st = { ...st, ...m.s, bg: true };
      if (st.phase === 'done' || st.phase === 'error') end();
      emit();
    }
    if (!id) { setTimeout(() => fail('Couldn’t tell which YouTube video this is.'), 0); }
    else {
      frame = document.createElement('iframe');
      frame.name = 'elevixdl:' + nonce;
      frame.src = 'https://www.youtube.com/watch?v=' + encodeURIComponent(id) + '&elevixdl=1';
      frame.allow = 'autoplay';
      frame.tabIndex = -1;
      frame.title = 'Elevix download';
      frame.setAttribute('aria-hidden', 'true');
      // on screen (players pause when they're off it) but invisible and out of the way
      frame.style.cssText = ['position:fixed', 'left:0', 'top:0', 'width:640px', 'height:360px', 'opacity:0', 'pointer-events:none',
        'z-index:-2147483647', 'border:0', 'margin:0', 'padding:0', 'display:block', 'visibility:visible'].map((x) => x + '!important').join(';');
      addEventListener('message', onMsg, true);
      // When it doesn't answer, say what the hidden copy shows, so the reason can be found.
      const why = () => {
        try {
          const w = frame.contentWindow, d = frame.contentDocument;
          if (!d) return 'YouTube or another extension blocked the hidden page from loading.';
          const u = new URL(w.location.href);
          return `Hidden page: ${u.origin}${u.pathname}${u.searchParams.has('elevixdl') ? ' (marked)' : ' (mark lost)'}, ` +
            `name ${/^elevixdl:/.test(w.name) ? 'ok' : 'changed'}, ${d.readyState}, player ${d.getElementById('movie_player') ? 'yes' : 'no'}, ` +
            `Elevix inside ${w.document.documentElement.hasAttribute('data-elevix-dlf') ? 'yes' : 'no'}, title "${(d.title || '').slice(0, 40)}".`;
        } catch (e) { return `The hidden page could not be read (${e.message}).`; }
      };
      boot = setTimeout(() => {
        const detail = why();
        try { console.warn('[Elevix] background player did not start:', detail); } catch (e) { /* ignore */ }
        fail('The background player didn’t start. ' + detail);
      }, 30000);
      (document.body || document.documentElement).appendChild(frame);
    }
    return {
      get state() { return st; },
      stop() { if (port && !dead) port.postMessage({ t: 'stop' }); },
      snapshot() {
        if (!port || dead) return Promise.resolve(null);
        const sid = ++snapSeq;
        return new Promise((res) => {
          snaps.set(sid, res);
          port.postMessage({ t: 'snap', id: sid });
          setTimeout(() => { if (snaps.delete(sid)) res(null); }, 30000);
        });
      },
      setStop(r) { st = { ...st, stop: r || { mode: 'end' } }; if (port && !dead) port.postMessage({ t: 'setStop', r: st.stop }); emit(); },
      cancel() {
        if (dead) return;
        try { if (port) port.postMessage({ t: 'cancel' }); } catch (e) { /* ignore */ }
        st = { ...st, phase: 'cancelled' };
        end();
        close();
        emit();
      },
      get driving() { return false; }, // your own player is never touched
      get live() { return !!o.live; },
      background: true
    };
  }
  // YouTube downloads run in the hidden copy; "since you opened it" is what this page kept, so it stays here.
  const inFrame = (o) => isYT && !DLF && contentKey(location.href).startsWith('yt:') && !(o.live && o.from === 'kept') &&
    !!o.quality && o.quality.kind !== 'file';

  // What can be downloaded from this player, for the Download panel.
  const ytRate = (label) => { // rough Mbps of YouTube's formats, only for size estimates
    const h = parseInt(label, 10) || 480, k = /p(48|50|60)/.test(label) ? 1.5 : 1;
    return (h >= 2160 ? 20 : h >= 1440 ? 9 : h >= 1080 ? 4.2 : h >= 720 ? 2.4 : h >= 480 ? 1.1 : h >= 360 ? 0.6 : h >= 240 ? 0.3 : 0.15) * k + 0.13;
  };
  function keptRate(v) { // bytes per second of what this player streams
    const g = groupFor(v);
    if (!g) return 0;
    let r = 0;
    for (const kind of ['video', 'audio']) {
      let b = 0, s = 0;
      for (const tr of tracksOf(g, kind)) for (const x of tr.gops) if (!x.dead) { b += x.bytes; s += x.end - x.start; }
      if (s > 1) r += b / s;
    }
    return r;
  }
  function fileQualities(v) {
    const list = [], seen = new Set();
    const add = (url, label, sub, on) => { if (!url || seen.has(url) || !/^(https?|blob):/i.test(url)) return; seen.add(url); list.push({ id: 'file:' + list.length, kind: 'file', url, label, sub, on }); };
    const guess = (u) => { const m = /(?:^|[^\d])(2160|1440|1080|720|540|480|360|240)p?(?:[^\d]|$)/.exec(u); return m ? m[1] + 'p' : ''; };
    if (v.currentSrc) add(v.currentSrc, v.videoHeight ? v.videoHeight + 'p' : 'Original file', 'The file this player is playing', true);
    for (const s of v.querySelectorAll('source')) {
      const lab = s.getAttribute('label') || (s.getAttribute('size') ? s.getAttribute('size') + 'p' : '') || s.getAttribute('data-quality') || (s.getAttribute('res') ? s.getAttribute('res') + 'p' : '') || guess(s.src) || 'Another version';
      add(s.src, lab, (s.type || '').split(';')[0] || 'Video file', false);
    }
    return list;
  }
  async function dlInfo(v) {
    if (!v) return { kind: 'none', reason: 'none' };
    let live = isLive(v);
    // Twitch: a channel's player that hasn't started yet can still be recorded from Twitch's saved copy
    if (!live && isTwitch && !(isFinite(v.duration) && v.duration > 0) && twLogin()) { const t = await twVod(twLogin()); if (t && t.variants) live = true; }
    const base = { live, dur: live ? 0 : (isFinite(v.duration) ? v.duration : 0), w: v.videoWidth, h: v.videoHeight };
    if (v.mediaKeys) return { ...base, kind: 'drm' };
    let st = status(v);
    for (let i = 0; i < 20 && !st.ok && st.reason === 'probing'; i++) { await sleep(100); st = status(v); }
    if (st.ok && st.encrypted) return { ...base, kind: 'drm' };
    // YouTube downloads run in a hidden copy of the page, so this page needn't have loaded anything yet
    const yt = isYT && contentKey(location.href).startsWith('yt:') ? await pageCall('yt:info') : null;
    noteYtDvr(yt);
    const ytq = yt && yt.qualities ? yt.qualities.filter((x) => x.q !== 'auto') : [];
    // Twitch live: the broadcast Twitch saves as it runs (any of its qualities, from the stream's start)
    const login = live && isTwitch ? twLogin() : null;
    const tw = login ? await Promise.race([twVod(login), sleep(6000).then(() => ({ reason: 'slow' }))]) : null;
    const twq = tw && tw.variants ? tw.variants : null;
    twLast = twq ? { login, vod: tw } : null;
    if (!st.ok && !ytq.length && !twq) {
      if (st.reason === 'file' && !live) return { ...base, kind: 'file', qualities: fileQualities(v) };
      return { ...base, kind: 'none', reason: st.reason };
    }
    const dur = base.dur, qualities = [];
    const dvr = live ? dvrWindow(v) : null;
    if (ytq.length) {
      // size: the whole video's for a video; per second (shown per hour) for a live stream
      const sz = (bps) => (dur ? { est: bps * dur } : { rate: bps });
      const aBps = (yt.abps || 130e3) / 8;
      for (const x of ytq) {
        // YouTube's own figures where it gives them: the exact size of a video, the bitrate of a live stream
        const s = dur && x.bytes > 0 ? { est: x.bytes + (yt.abytes || aBps * dur) } : x.bps > 0 ? sz(x.bps / 8 + aBps) : sz((ytRate(x.label) * 1e6) / 8);
        qualities.push({ id: 'yt:' + x.q, kind: 'yt', q: x.q, label: x.label, sub: 'Original quality', ...s, on: x.q === yt.current });
      }
    } else if (twq) {
      // Twitch's own qualities, copied as they are (sizes from its stated bitrates)
      // (measured: files run ~50 kbit/s above the stated bitrate: 1080p60 3.4 GB and 160p 105 MB an hour)
      for (const x of twq) if (!x.audio) qualities.push({ id: 'tw:' + x.group, kind: 'tw', tw: x.group, label: x.name, sub: x.group === 'chunked' ? 'Source — exactly as streamed' : 'Original quality', rate: (x.bw + 50e3) / 8 });
      const mine = qualities.find((q) => st.h && parseInt(q.label, 10) === st.h && (st.fps > 47) === /p60/.test(q.label)) || qualities.find((q) => st.h && parseInt(q.label, 10) === st.h) || qualities[0];
      if (mine) mine.on = true;
    } else {
      const fps = st.fps > 47 ? Math.round(st.fps) : 0, rate = keptRate(v);
      const sz = (bps) => (!bps ? {} : dur ? { est: bps * dur } : { rate: bps });
      qualities.push({ id: 'orig', kind: 'orig', label: st.h ? `${st.h}p${fps || ''}` : 'Original', sub: 'Original quality — as it streams', ...sz(rate), on: true });
      for (const h of [1080, 720, 480, 360]) {
        if (!st.h || h >= st.h - 16) continue;
        const w = (h * (st.w || 16)) / (st.h || 9), f = Math.min(60, st.fps || 30);
        qualities.push({ id: 'tx:' + h, kind: 'tx', h, label: h + 'p', sub: 'Smaller file — re-encoded to H.264', ...sz((Math.min(16e6, Math.max(0.6e6, w * h * f * 0.09)) + 130e3) / 8) });
      }
    }
    const aRate = yt && yt.abps > 0 ? yt.abps / 8 : 17e3;
    const twA = twq && twq.find((x) => x.audio);
    if (twq) { if (twA) qualities.push({ id: 'tw:' + twA.group, kind: 'audio', tw: twA.group, label: 'Audio only', sub: 'M4A — the sound as it streams', rate: Math.max(twA.bw * 1.6, 128e3) / 8 }); } // (its stated rate is low too)
    else if (ytq.length || st.hasAudio) qualities.push({ id: 'audio', kind: 'audio', label: 'Audio only', sub: 'M4A — the sound as it streams', ...(dur ? { est: (yt && yt.abytes) || aRate * dur } : { rate: aRate }) });
    const out = { ...base, kind: 'mse', yt: !!ytq.length, bg: ytq.length > 0 || !!twq, tw: !!twq, qualities, codec: st.codec, w: st.w || v.videoWidth, h: st.h || v.videoHeight };
    if (live) {
      const li = liveInfo(v), edge = li.dvr ? Math.max(li.dvr[1], li.edge) : li.edge;
      out.starts = [];
      if (twq) out.starts.push({ id: 'dvr', label: 'Stream start', ago: Math.max(0, (Date.now() - tw.created) / 1000) });
      else if (dvr && dvr[1] - dvr[0] > 60) out.starts.push({ id: 'dvr', label: 'Stream start', ago: edge - dvr[0] });
      else if (tw && tw.reason) out.noStart = tw.reason; // why Twitch can't go back to the start here
      else if (yt && yt.dvr === false) out.noStart = 'nodvr'; // YouTube: its streamer turned rewinding off
      if (!ytq.length && st.ok && st.ranges.length && edge - st.ranges[0][0] > 10) out.starts.push({ id: 'kept', label: 'Since you opened it', ago: edge - st.ranges[0][0] });
      out.starts.push({ id: 'now', label: 'Now', ago: 0 });
    }
    return out;
  }

  /* ---------------------------------------------------------------- public */

  window.ElevixCut = {
    get supported() { return !!(window.VideoDecoder && window.VideoEncoder && window.AudioDecoder && window.AudioEncoder && window.OffscreenCanvas); },
    get tapped() { return store.tapped; },
    status, missing, prepare, sourceInfo, jobFromPlayer, jobFromFile, encode, isLive, liveInfo, goLive,
    preview: makePreview,
    // whole-video downloads and live recordings (dl.js)
    dl: {
      info: dlInfo,
      start: (v, o) => (inFrame(o) ? startFrameDownload(v, o) : o.quality && o.quality.tw && o.live ? startTwitch(v, o) : startDownload(v, o)),
      // is a download walking your player through a video right now? (the clip editor waits for it)
      get busy() { return !!(dlJob && dlJob.driving); },
      get _job() { return dlJob; }
    },
    release() { store.protect = null; },
    _store: store,
    _parsers: { WebmStream, Mp4Stream },
    _mp4: { Mp4Out, entryFor, cfgKey, paramPrefix }
  };
  if (DLF) frameAgent();
})();
