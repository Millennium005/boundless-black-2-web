// Plays the app's sound ring (web/src/nx.rs: AUDIO, AUDIO_WRITE, AUDIO_READ)
// from the shared wasm memory at the ring's own rate (48 kHz): when the ring
// runs dry it plays silence, when it runs far ahead it skips.
class Gen5Audio extends AudioWorkletProcessor {
  constructor(options) {
    const o = options.processorOptions;
    super();
    this.memory = o.memory; this.ctl = o.ctl; this.ring = o.ring; this.size = o.size;
    this.writeIx = o.writeIx; this.readIx = o.readIx;
  }
  process(inputs, outputs) {
    const out = outputs[0], left = out[0], right = out[1] || out[0];
    const buffer = this.memory.buffer;
    const words = new Uint32Array(buffer, this.ctl, 64);
    const samples = new Int16Array(buffer, this.ring, this.size * 2);
    const write = Atomics.load(words, this.writeIx);
    let read = Atomics.load(words, this.readIx);
    let ahead = (write - read) >>> 0;
    if (ahead > this.size) { read = (write - 2400) >>> 0; ahead = 2400; }
    if (ahead > 9600) { read = (write - 2400) >>> 0; ahead = 2400; }
    for (let i = 0; i < left.length; i++) {
      if (ahead > 0) {
        const at = (read % this.size) * 2;
        left[i] = samples[at] / 32768;
        right[i] = samples[at + 1] / 32768;
        read = (read + 1) >>> 0; ahead--;
      } else {
        left[i] = right[i] = 0;
      }
    }
    Atomics.store(words, this.readIx, read);
    return true;
  }
}
registerProcessor('gen5-audio', Gen5Audio);
