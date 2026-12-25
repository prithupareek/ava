/**
 * Sound as the turn-taking model wants to see it: a picture of the last eight seconds, 800 moments
 * across and 80 bands of pitch up (a "log-mel spectrogram", made exactly the way OpenAI's Whisper
 * makes its own, which is what the model was trained on).
 */

export const MELS = 80;
export const FRAMES = 800;
const RATE = 16000;
const SIZE = 400; // samples looked at for each moment: 25 ms
const HOP = 160; // from one moment to the next: 10 ms
const LENGTH = FRAMES * HOP;
const BINS = SIZE / 2 + 1;

const WINDOW = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SIZE));
const COS = Float64Array.from({ length: SIZE }, (_, i) => Math.cos((2 * Math.PI * i) / SIZE));
const SIN = Float64Array.from({ length: SIZE }, (_, i) => -Math.sin((2 * Math.PI * i) / SIZE));

/** Fourier transform by halves: 400 is halved four times, and the 25 left are done directly. */
function transform(re: Float64Array, im: Float64Array, from: number, step: number, n: number): [Float64Array, Float64Array] {
  const outRe = new Float64Array(n);
  const outIm = new Float64Array(n);
  const turn = SIZE / n;
  if (n % 2) {
    for (let k = 0; k < n; k++) {
      for (let i = 0; i < n; i++) {
        const w = ((i * k) % n) * turn;
        const at = from + i * step;
        outRe[k] += re[at] * COS[w] - im[at] * SIN[w];
        outIm[k] += re[at] * SIN[w] + im[at] * COS[w];
      }
    }
    return [outRe, outIm];
  }
  const half = n / 2;
  const [evenRe, evenIm] = transform(re, im, from, step * 2, half);
  const [oddRe, oddIm] = transform(re, im, from + step, step * 2, half);
  for (let k = 0; k < half; k++) {
    const w = k * turn;
    const r = oddRe[k] * COS[w] - oddIm[k] * SIN[w];
    const i = oddRe[k] * SIN[w] + oddIm[k] * COS[w];
    outRe[k] = evenRe[k] + r;
    outIm[k] = evenIm[k] + i;
    outRe[k + half] = evenRe[k] - r;
    outIm[k + half] = evenIm[k] - i;
  }
  return [outRe, outIm];
}

// The mel scale (Slaney's): even steps up to 1000 Hz, then even ratios.
const toHz = (mel: number) => (mel < 15 ? (mel * 200) / 3 : 1000 * Math.exp((mel - 15) * (Math.log(6.4) / 27)));
const TOP_MEL = 15 + Math.log(RATE / 2 / 1000) * (27 / Math.log(6.4));
/** For each band: the first frequency it takes in, and how much it takes of that one and those after it. */
const BANDS = Array.from({ length: MELS }, (_, m) => {
  const [low, mid, high] = [m, m + 1, m + 2].map((i) => toHz((TOP_MEL * i) / (MELS + 1)));
  const weights = Array.from({ length: BINS }, (_, b) => {
    const hz = (b * RATE) / SIZE;
    return (Math.max(0, Math.min((hz - low) / (mid - low), (high - hz) / (high - mid))) * 2) / (high - low);
  });
  const first = weights.findIndex((w) => w > 0);
  return { first, weights: Float64Array.from(weights.slice(first, weights.findLastIndex((w) => w > 0) + 1)) };
});

/** The picture of the last eight seconds of `audio` (16 kHz). Anything shorter has silence put before it. */
export function melPicture(audio: Float32Array): Float32Array {
  const heard = audio.subarray(Math.max(0, audio.length - LENGTH));
  const silent = LENGTH - heard.length;
  let sum = 0;
  for (const v of heard) sum += v;
  const mean = sum / LENGTH;
  let spread = mean * mean * silent;
  for (const v of heard) spread += (v - mean) ** 2;
  const scale = 1 / Math.sqrt(spread / LENGTH + 1e-7);
  /** The sound at a moment, evened out in loudness, and mirrored past either end. */
  const at = (i: number) => {
    const j = i < 0 ? -i : i >= LENGTH ? 2 * LENGTH - 2 - i : i;
    return ((j < silent ? 0 : heard[j - silent]) - mean) * scale;
  };

  const out = new Float32Array(MELS * FRAMES);
  const re = new Float64Array(SIZE);
  const im = new Float64Array(SIZE);
  let loudest = -Infinity;
  for (let f = 0; f < FRAMES; f += 2) {
    // Two moments at once, one in each half of a complex number; they come apart again below.
    for (let i = 0; i < SIZE; i++) {
      re[i] = at(f * HOP - SIZE / 2 + i) * WINDOW[i];
      im[i] = at((f + 1) * HOP - SIZE / 2 + i) * WINDOW[i];
    }
    const [r, j] = transform(re, im, 0, 1, SIZE);
    const power = [new Float64Array(BINS), new Float64Array(BINS)];
    for (let b = 0; b < BINS; b++) {
      const c = (SIZE - b) % SIZE;
      power[0][b] = ((r[b] + r[c]) ** 2 + (j[b] - j[c]) ** 2) / 4;
      power[1][b] = ((j[b] + j[c]) ** 2 + (r[c] - r[b]) ** 2) / 4;
    }
    for (const k of [0, 1]) {
      BANDS.forEach(({ first, weights }, m) => {
        let energy = 0;
        for (let i = 0; i < weights.length; i++) energy += weights[i] * power[k][first + i];
        const v = Math.log10(Math.max(energy, 1e-10));
        if (v > loudest) loudest = v;
        out[m * FRAMES + f + k] = v;
      });
    }
  }
  for (let i = 0; i < out.length; i++) out[i] = (Math.max(out[i], loudest - 8) + 4) / 4;
  return out;
}
