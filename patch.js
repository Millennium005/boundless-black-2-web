// Turning a player's own Pokémon Black 2 ROM into Boundless Black 2, in the
// browser: a VCDIFF (RFC 3284, as xdelta3 writes it) decoder for the
// Boundless patch. The patch holds only Boundless's own changes; the game
// itself comes from the player's ROM.
//
// As a Web Worker: post { rom: Blob, patch: ArrayBuffer }; it posts
// { progress: 0..1 } and then { done: Blob } or { error: text }.
// In Node (tests): module.exports = { applyVcdiff, crc32 }.
'use strict';

// --- CRC-32 --------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, crc = 0) {
  let c = ~crc;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return ~c >>> 0;
}

// --- The default code table (RFC 3284 section 5.6) ----------------------------
const RUN = 1, ADD = 2, COPY = 3;
const CODE_TABLE = (() => {
  const t = [];
  t.push([RUN, 0, 0, 0, 0, 0]);
  for (let s = 0; s <= 17; s++) t.push([ADD, s, 0, 0, 0, 0]);
  for (let m = 0; m <= 8; m++) {
    t.push([COPY, 0, m, 0, 0, 0]);
    for (let s = 4; s <= 18; s++) t.push([COPY, s, m, 0, 0, 0]);
  }
  for (let m = 0; m <= 5; m++) for (let a = 1; a <= 4; a++) for (let c = 4; c <= 6; c++) t.push([ADD, a, 0, COPY, c, m]);
  for (let m = 6; m <= 8; m++) for (let a = 1; a <= 4; a++) t.push([ADD, a, 0, COPY, 4, m]);
  for (let m = 0; m <= 8; m++) t.push([COPY, 4, m, ADD, 1, 0]);
  if (t.length !== 256) throw new Error('code table');
  return t;
})();

// --- Decoder -------------------------------------------------------------------
// `readSource(position, length)` gives bytes of the player's ROM; `emit(bytes)`
// takes each target window. Each window is decoded in two passes: the first
// lists the instructions and the parts of the ROM they copy, which are then
// read once each (merged), and the second builds the window. (A window's
// copies come from all over a stretch of hundreds of MB.)
const SRC = 3, OWN = 4, MIXED = 5;
function applyVcdiff(patch, readSource, emit, progress) {
  let p = 0;
  const byte = () => patch[p++];
  const varint = () => {
    let v = 0, b;
    do { b = patch[p++]; v = v * 128 + (b & 0x7F); } while (b & 0x80);
    return v;
  };
  if (patch[0] !== 0xD6 || patch[1] !== 0xC3 || patch[2] !== 0xC4) throw new Error('not a VCDIFF patch');
  p = 4;
  const hdr = byte();
  if (hdr & 0x01) throw new Error('this patch uses secondary compression (not supported)');
  if (hdr & 0x02) throw new Error('this patch uses its own code table (not supported)');
  if (hdr & 0x04) { const n = varint(); p += n; }
  let total = 0;
  while (p < patch.length) {
    const win = byte();
    let segLen = 0, segPos = 0;
    if (win & 0x03) {
      segLen = varint(); segPos = varint();
      if (win & 0x02) throw new Error('copies from earlier output (not supported)');
    }
    varint(); // length of the delta encoding
    const targetLen = varint();
    if (byte()) throw new Error('compressed window sections (not supported)');
    const dataLen = varint(), instLen = varint(), addrLen = varint();
    if (win & 0x04) p += 4; // xdelta3's Adler-32 of the window
    let dp = p, ip = dp + dataLen, ap = ip + instLen;
    const instEnd = ap;
    p = ap + addrLen;

    // Pass 1: the instructions as (kind, size, argument), and the ROM ranges.
    const kinds = [], sizes = [], args = [], ranges = [];
    let t = 0;
    const near = [0, 0, 0, 0], same = new Array(768).fill(0);
    let nextNear = 0;
    const ivar = () => { let v = 0, b; do { b = patch[ip++]; v = v * 128 + (b & 0x7F); } while (b & 0x80); return v; };
    const avar = () => { let v = 0, b; do { b = patch[ap++]; v = v * 128 + (b & 0x7F); } while (b & 0x80); return v; };
    const step = (type, size, mode) => {
      if (type === 0) return;
      if (size === 0) size = ivar();
      if (type === ADD) { kinds.push(ADD); sizes.push(size); args.push(dp); dp += size; }
      else if (type === RUN) { kinds.push(RUN); sizes.push(size); args.push(patch[dp++]); }
      else {
        const here = segLen + t;
        let a;
        if (mode === 0) a = avar();
        else if (mode === 1) a = here - avar();
        else if (mode < 6) a = near[mode - 2] + avar();
        else a = same[(mode - 6) * 256 + patch[ap++]];
        near[nextNear] = a; nextNear = (nextNear + 1) & 3;
        same[a % 768] = a;
        if (a + size <= segLen) { kinds.push(SRC); args.push(segPos + a); ranges.push([segPos + a, size]); }
        else if (a >= segLen) { kinds.push(OWN); args.push(a - segLen); }
        else { kinds.push(MIXED); args.push(a); ranges.push([segPos + a, segLen - a]); }
        sizes.push(size);
      }
      t += size;
    };
    while (ip < instEnd) {
      const [t1, s1, m1, t2, s2, m2] = CODE_TABLE[patch[ip++]];
      step(t1, s1, m1);
      step(t2, s2, m2);
    }
    if (t !== targetLen) throw new Error(`window came out ${t} bytes, not ${targetLen}`);

    // The ROM ranges, merged (gaps under 256 KB read through) and read.
    ranges.sort((x, y) => x[0] - y[0]);
    const starts = [], bufs = [];
    for (let i = 0; i < ranges.length;) {
      const from = ranges[i][0];
      let to = from + ranges[i][1];
      for (i++; i < ranges.length && ranges[i][0] <= to + (256 << 10); i++) to = Math.max(to, ranges[i][0] + ranges[i][1]);
      const buf = readSource(from, to - from);
      if (buf.length < to - from) throw new Error('the ROM is shorter than the patch expects');
      starts.push(from); bufs.push(buf);
    }
    const sourceAt = (pos) => {
      let lo = 0, hi = starts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1; }
      return lo;
    };

    // Pass 2: build the window.
    const out = new Uint8Array(targetLen);
    t = 0;
    for (let i = 0; i < kinds.length; i++) {
      const size = sizes[i], arg = args[i];
      switch (kinds[i]) {
        case ADD: out.set(patch.subarray(arg, arg + size), t); break;
        case RUN: out.fill(arg, t, t + size); break;
        case SRC: { const r = sourceAt(arg), at = arg - starts[r]; out.set(bufs[r].subarray(at, at + size), t); break; }
        case OWN: { let from = arg; for (let k = 0; k < size; k++) out[t + k] = out[from++]; break; }
        default: {
          // Starts in the ROM, runs on into this window's own output.
          const r = sourceAt(segPos + arg), at = segPos + arg - starts[r], n = segLen - arg;
          out.set(bufs[r].subarray(at, at + n), t);
          for (let k = n; k < size; k++) out[t + k] = out[arg + k - segLen];
        }
      }
      t += size;
    }
    emit(out);
    total += targetLen;
    if (progress) progress(p / patch.length);
  }
  return total;
}

// A quick fingerprint: the CRC-32 of 16 pieces of 64 KB spread over the ROM
// and its size. Enough to tell plain Black 2 from Boundless from anything
// else without reading all 512 MB (slow on a phone).
function fingerprint(read, size) {
  let crc = 0;
  for (let i = 0; i < 16; i++) {
    const at = Math.floor((size - 65536) * i / 15 / 512) * 512;
    crc = crc32(read(at, 65536), crc);
  }
  crc = crc32(new TextEncoder().encode(String(size)), crc);
  return crc.toString(16).toUpperCase().padStart(8, '0');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { applyVcdiff, crc32, fingerprint };
} else {
  // --- Worker ---------------------------------------------------------------
  // { fingerprint: Blob } -> { fingerprint: 'XXXXXXXX' }; { rom: Blob,
  // patch: ArrayBuffer } -> { progress }, then { done: Blob } or { error }.
  onmessage = ({ data }) => {
    try {
      const reader = new FileReaderSync();
      const read = (blob, at, n) => new Uint8Array(reader.readAsArrayBuffer(blob.slice(at, at + n)));
      let last = 0;
      const tell = (f) => { const now = Date.now(); if (now - last > 150) { last = now; postMessage({ progress: f }); } };
      if (data.fingerprint) {
        postMessage({ fingerprint: fingerprint((at, n) => read(data.fingerprint, at, n), data.fingerprint.size) });
        return;
      }
      const rom = data.rom, patch = new Uint8Array(data.patch);
      // Finished output goes into Blobs every 64 MB, which the browser
      // can keep on disk, instead of half a gigabyte of arrays.
      const blobs = [];
      let parts = [], partBytes = 0;
      applyVcdiff(patch, (at, n) => read(rom, at, n), (bytes) => {
        parts.push(bytes); partBytes += bytes.length;
        if (partBytes >= 64 << 20) { blobs.push(new Blob(parts)); parts = []; partBytes = 0; }
      }, tell);
      if (parts.length) blobs.push(new Blob(parts));
      postMessage({ done: new Blob(blobs, { type: 'application/octet-stream' }) });
    } catch (error) {
      postMessage({ error: error.message });
    }
  };
}
