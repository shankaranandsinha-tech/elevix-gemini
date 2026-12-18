/* Shared constants used by the popup and the offscreen audio engine. */
const LS = {
  // Octave-spaced centres: x position in the UI is simply (log2(f/31.25) + 0.5) / 10.
  FREQS: [31.25, 62.5, 125, 250, 500, 1000, 2000, 4000, 8000, 16000],
  LABELS: ['32', '64', '125', '250', '500', '1K', '2K', '4K', '8K', '16K'],
  Q: 1.4,
  MIN_DB: -12,
  MAX_DB: 12,
  bandType(i) {
    return i === 0 ? 'lowshelf' : i === 9 ? 'highshelf' : 'peaking';
  },
  PRESETS: [
    { name: 'Flat',         bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    { name: 'Bass Boost',   bands: [6, 5, 4, 2.5, 1, 0, 0, 0, 0, 0] },
    { name: 'Treble Boost', bands: [0, 0, 0, 0, 0, 1, 2.5, 4, 5, 6] },
    { name: 'Vocal',        bands: [-2, -3, -2, 1, 3.5, 4, 3.5, 2, 0, -1] },
    { name: 'Rock',         bands: [5, 4, 2, 1, -1, -1, 0, 2, 3, 4] },
    { name: 'Pop',          bands: [-1.5, 1, 3, 4, 3, 0, -1, -1, -1.5, -1.5] },
    { name: 'Hip-Hop',      bands: [5, 4.5, 1.5, 3, -1, -1, 1.5, -0.5, 2, 3] },
    { name: 'Electronic',   bands: [5, 4, 1, 0, -2, 2, 1, 1, 4, 5] },
    { name: 'Dance',        bands: [5, 6, 4, 0, 0, -2, -3, -1, 1, 0] },
    { name: 'Jazz',         bands: [3, 2, 1, 2, -2, -2, 0, 1, 2, 3] },
    { name: 'Classical',    bands: [3, 2.5, 2, 1, 0, 0, 0, 1, 2, 3] },
    { name: 'Acoustic',     bands: [4, 4, 3, 1, 1.5, 1.5, 3, 3.5, 3, 2] },
    { name: 'Loudness',     bands: [5, 3, 0, -1, -2, -2, -1, 1, 4, 5] },
    { name: 'Podcast',      bands: [-4, -3, -1, 1, 3, 4, 4, 2, 0, -3] },
    { name: 'Cinema',       bands: [4, 3, 1, 0, -1, 0, 1, 2, 3, 3] },
    { name: 'Bass Reducer', bands: [-6, -5, -4, -2, -1, 0, 0, 0, 0, 0] }
  ],
  DEFAULT_AUDIO: {
    boost: 100,
    eqOn: true,
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    preamp: 0,
    limiter: true
  }
};
