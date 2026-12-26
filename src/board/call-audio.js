// The sound of a call made in the app. It runs beside the page, in the browser's own audio thread:
// what the microphone hears goes to the Mac at 16,000 samples a second, and what comes back at
// 24,000 is played. Both are changed to and from whatever rate this device works at.
const HEARD = 16000, SAID = 24000, FRAME = 640, FINE = 256;

/** Changes the rate of sound that arrives in pieces, with nothing heard where they join. */
class Rate {
  constructor(from, to) {
    this.step = from / to;
    const cut = Math.min(1, to / from) * 0.94;
    this.half = Math.ceil(10 / cut);
    this.shape = new Float32Array(this.half * FINE + 2);
    for (let i = 0; i < this.half * FINE; i++) {
      const d = i / FINE, x = Math.PI * cut * d;
      this.shape[i] = cut * (i ? Math.sin(x) / x : 1) * (0.5 + 0.5 * Math.cos((Math.PI * d) / this.half));
    }
    this.clear();
  }
  clear() {
    this.kept = new Float32Array(this.half);
    this.at = this.half;
  }
  feed(piece) {
    const all = new Float32Array(this.kept.length + piece.length);
    all.set(this.kept);
    all.set(piece, this.kept.length);
    const n = Math.max(0, Math.ceil((all.length - this.half - this.at) / this.step)), out = new Float32Array(n);
    for (let o = 0; o < n; o++) {
      let sum = 0;
      for (let i = Math.max(0, Math.ceil(this.at - this.half)), end = Math.min(all.length - 1, Math.floor(this.at + this.half)); i <= end; i++) {
        const d = Math.abs(i - this.at) * FINE, k = Math.floor(d);
        sum += all[i] * (this.shape[k] + (this.shape[k + 1] - this.shape[k]) * (d - k));
      }
      out[o] = sum;
      this.at += this.step;
    }
    const gone = Math.max(0, Math.floor(this.at) - this.half);
    this.kept = all.slice(gone);
    this.at -= gone;
    return out;
  }
}

class Line extends AudioWorkletProcessor {
  constructor() {
    super();
    this.down = new Rate(sampleRate, HEARD);
    this.up = new Rate(SAID, sampleRate);
    this.mic = new Int16Array(FRAME);
    this.n = 0;
    /** What is still to be played: sound, and between it the marks to report once they are reached. */
    this.queue = [];
    this.pos = 0;
    this.playing = false;
    this.last = 0;
    this.port.onmessage = ({ data }) => {
      if (data.clear) {
        this.queue = [];
        this.pos = 0;
        this.up.clear();
      } else if (data.mark) this.queue.push(data.mark);
      else {
        const said = new Int16Array(data.play), wave = new Float32Array(said.length);
        for (let i = 0; i < said.length; i++) wave[i] = said[i] / 32768;
        this.queue.push(this.up.feed(wave));
      }
    };
  }
  /** Sound is begun with a little in hand, so that a hiccup in the connection is not heard. */
  ready() {
    let n = 0;
    for (const q of this.queue) {
      if (typeof q === "string") return true;
      n += q.length;
    }
    return n > sampleRate * 0.08;
  }
  process([input], [[out]]) {
    if (input[0]) {
      for (const v of this.down.feed(input[0])) {
        this.mic[this.n++] = Math.max(-1, Math.min(1, v)) * 32767;
        if (this.n < FRAME) continue;
        this.port.postMessage({ mic: this.mic.buffer }, [this.mic.buffer]);
        this.mic = new Int16Array(FRAME);
        this.n = 0;
      }
    }
    if (!this.playing && this.queue.length && this.ready()) {
      this.playing = true;
      this.port.postMessage({ on: true });
    }
    let i = 0;
    while (this.playing && i < out.length) {
      const q = this.queue[0];
      if (q === undefined) {
        this.playing = false;
        this.port.postMessage({ on: false });
      } else if (typeof q === "string") {
        this.port.postMessage({ mark: q });
        this.queue.shift();
      } else {
        const n = Math.min(out.length - i, q.length - this.pos);
        out.set(q.subarray(this.pos, this.pos + n), i);
        i += n;
        this.pos += n;
        if (this.pos >= q.length) {
          this.queue.shift();
          this.pos = 0;
        }
      }
    }
    // Cut off in the middle of a word, it dies away over a moment, and does not click.
    if (i) this.last = out[i - 1];
    for (; i < out.length; i++) out[i] = this.last *= 0.97;
    return true;
  }
}
registerProcessor("line", Line);
