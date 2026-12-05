// Online play for the browser build: the app's relay WebSockets and HTTPS
// requests (lobby codes, who's in a game), run with the browser's own
// WebSocket and fetch. The app side is web/src/nx.rs `net`; the slot table
// layout and states below must match it.
//
// Each slot has two byte rings in the shared memory: out (app -> here) and
// in (here -> app). A WebSocket message is a 4-byte little-endian length and
// its bytes; an HTTPS request is one such message out, and its reply goes
// back as plain HTTP/1.1 bytes.
'use strict';

const SW = 16;
const SX = { STATE: 0, KIND: 1, URL: 2, URL_LEN: 3, ERR: 4, OUT: 5, OUT_SIZE: 6, OUT_W: 7, OUT_R: 8,
  IN: 9, IN_SIZE: 10, IN_W: 11, IN_R: 12, GEN: 13 };
const FREE = 0, ASKED = 1, LIVE = 2, ENDED = 3, CLOSING = 4;
const ERR_MAX = 512;
const CTL = { NET: 36, NET_SLOTS: 37, NET_BELL: 38 };

let memory, ctlAt, table = 0, slots = 0;
let i32 = null, u8 = null, viewLength = -1;
const conns = [];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function views() {
  if (memory.buffer.byteLength !== viewLength) {
    i32 = new Int32Array(memory.buffer);
    u8 = new Uint8Array(memory.buffer);
    viewLength = memory.buffer.byteLength;
  }
}
const at = (slot, i) => (table >>> 2) + slot * SW + i;
const get = (slot, i) => Atomics.load(i32, at(slot, i)) >>> 0;
function put(slot, i, v) { Atomics.store(i32, at(slot, i), v | 0); Atomics.notify(i32, at(slot, i)); }

function text(address, length) { return decoder.decode(u8.slice(address, address + length)); }

// --- Rings -------------------------------------------------------------------
// Everything the app has written to the out ring so far.
function takeOut(slot) {
  const base = get(slot, SX.OUT), size = get(slot, SX.OUT_SIZE);
  const w = get(slot, SX.OUT_W), r = get(slot, SX.OUT_R);
  const n = (w - r) >>> 0;
  if (!n) return null;
  const out = new Uint8Array(n);
  const start = r % size, first = Math.min(n, size - start);
  out.set(u8.subarray(base + start, base + start + first), 0);
  if (first < n) out.set(u8.subarray(base, base + n - first), first);
  put(slot, SX.OUT_R, (r + n) >>> 0);
  return out;
}

// As much of the waiting inbox as fits in the in ring.
function giveIn(slot, c) {
  const base = get(slot, SX.IN), size = get(slot, SX.IN_SIZE);
  let wrote = false;
  while (c.inbox.length) {
    const chunk = c.inbox[0];
    const w = get(slot, SX.IN_W), r = get(slot, SX.IN_R);
    const room = size - ((w - r) >>> 0);
    if (!room) break;
    const start = w % size;
    const n = Math.min(room, chunk.length - c.inAt, size - start);
    u8.set(chunk.subarray(c.inAt, c.inAt + n), base + start);
    put(slot, SX.IN_W, (w + n) >>> 0);
    wrote = true;
    c.inAt += n;
    if (c.inAt === chunk.length) { c.inbox.shift(); c.inAt = 0; }
  }
  return wrote;
}

function queue(c, bytes) { c.inbox.push(bytes); }
function queueMessage(c, bytes) {
  const head = new Uint8Array(4);
  new DataView(head.buffer).setUint32(0, bytes.length, true);
  queue(c, head);
  queue(c, bytes);
}

// The connection is over: once the app has everything, say why (empty: a
// finished HTTPS reply).
function end(c, why) { if (!c.ended) { c.ended = true; c.why = why; } }

function finish(slot, c) {
  const err = get(slot, SX.ERR);
  const bytes = encoder.encode(c.why || '').slice(0, ERR_MAX - 1);
  u8.set(bytes, err);
  u8[err + bytes.length] = 0;
  put(slot, SX.STATE, ENDED);
  Atomics.notify(i32, at(slot, SX.IN_W));
  c.told = true;
}

// --- Connections -------------------------------------------------------------
function open(slot) {
  const c = { gen: get(slot, SX.GEN), inbox: [], inAt: 0, out: new Uint8Array(0), ended: false, why: '', told: false, ws: null };
  conns[slot] = c;
  const url = text(get(slot, SX.URL), get(slot, SX.URL_LEN));
  if (get(slot, SX.KIND) === 2) { fetchFor(slot, c, url); return; }
  let ws;
  try {
    ws = new WebSocket(url);
  } catch (error) {
    end(c, 'bad address: ' + error.message);
    return;
  }
  c.ws = ws;
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { if (conns[slot] === c && get(slot, SX.STATE) === ASKED) put(slot, SX.STATE, LIVE); };
  ws.onmessage = (e) => {
    if (conns[slot] !== c) return;
    queueMessage(c, typeof e.data === 'string' ? encoder.encode(e.data) : new Uint8Array(e.data));
    tick();
  };
  ws.onerror = () => end(c, ws.readyState === WebSocket.CONNECTING || get(slot, SX.STATE) === ASKED
    ? "can't connect to " + new URL(url).host : 'the connection failed');
  ws.onclose = (e) => { end(c, c.why || (e.reason ? 'the relay closed the connection: ' + e.reason : 'the relay closed the connection')); tick(); };
}

// Messages the app wrote, sent whole.
function sendOut(slot, c) {
  const more = takeOut(slot);
  if (!more) return;
  const all = new Uint8Array(c.out.length + more.length);
  all.set(c.out); all.set(more, c.out.length);
  let p = 0;
  const view = new DataView(all.buffer);
  while (all.length - p >= 4) {
    const n = view.getUint32(p, true);
    if (all.length - p - 4 < n) break;
    const message = all.subarray(p + 4, p + 4 + n);
    if (c.ws && c.ws.readyState === WebSocket.OPEN) c.ws.send(decoder.decode(message));
    p += 4 + n;
  }
  c.out = all.slice(p);
}

// Headers passed on to fetch. The browser sets Host, User-Agent and the
// like itself, and any other header (the updater's X-GitHub-Api-Version)
// makes it ask the server first (a CORS preflight), which the lobby and the
// relays don't answer.
const PASSED_HEADERS = new Set(['accept', 'accept-language', 'content-language', 'content-type', 'authorization']);

async function fetchFor(slot, c, origin) {
  try {
    const raw = takeOut(slot) || new Uint8Array(0);
    const n = new DataView(raw.buffer).getUint32(0, true);
    const request = raw.subarray(4, 4 + n);
    let headEnd = -1;
    for (let i = 0; i + 3 < request.length; i++) {
      if (request[i] === 13 && request[i + 1] === 10 && request[i + 2] === 13 && request[i + 3] === 10) { headEnd = i; break; }
    }
    if (headEnd < 0) throw new Error('bad request');
    const lines = decoder.decode(request.subarray(0, headEnd)).split('\r\n');
    const [method, path] = lines[0].split(' ');
    const headers = {};
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const name = line.slice(0, colon).trim();
      if (PASSED_HEADERS.has(name.toLowerCase())) headers[name] = line.slice(colon + 1).trim();
    }
    const body = request.slice(headEnd + 4);
    const response = await fetch(origin + path, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : body,
      mode: 'cors', cache: 'no-store', credentials: 'omit' });
    const data = new Uint8Array(await response.arrayBuffer());
    if (conns[slot] !== c) return;
    // The answer's headers as the page may read them (cloud saves need
    // X-Sha), less the ones that described the bytes on the wire.
    let extra = '';
    response.headers.forEach((value, name) => {
      if (!/^(content-length|content-encoding|transfer-encoding|connection)$/i.test(name)) extra += `${name}: ${value}\r\n`;
    });
    const head = `HTTP/1.1 ${response.status} ${response.statusText || 'OK'}\r\n` +
      extra + `Content-Length: ${data.length}\r\nConnection: close\r\n\r\n`;
    queue(c, encoder.encode(head));
    queue(c, data);
    end(c, '');
  } catch (error) {
    if (conns[slot] === c) end(c, 'the request failed: ' + error.message);
  }
  tick();
}

function shut(slot) {
  const c = conns[slot];
  conns[slot] = null;
  if (c && c.ws) {
    c.ws.onmessage = c.ws.onclose = c.ws.onerror = c.ws.onopen = null;
    try { c.ws.close(1000); } catch (_) { /* already closed */ }
  }
  put(slot, SX.STATE, FREE);
}

// --- Loop --------------------------------------------------------------------
function tick() {
  if (!table) {
    views();
    table = Atomics.load(i32, (ctlAt >>> 2) + CTL.NET) >>> 0;
    slots = Atomics.load(i32, (ctlAt >>> 2) + CTL.NET_SLOTS) >>> 0;
    if (!table) return;
  }
  views();
  for (let slot = 0; slot < slots; slot++) {
    const state = get(slot, SX.STATE);
    let c = conns[slot];
    if (state === CLOSING) { shut(slot); continue; }
    if (state === FREE || state > CLOSING) continue;
    if (state === ASKED && (!c || c.gen !== get(slot, SX.GEN))) { open(slot); c = conns[slot]; }
    if (!c || c.gen !== get(slot, SX.GEN)) continue;
    if (state === LIVE) sendOut(slot, c);
    giveIn(slot, c);
    if (c.ended && !c.told && !c.inbox.length && state !== ENDED) finish(slot, c);
  }
}

function loop() {
  views();
  const bell = (ctlAt >>> 2) + CTL.NET_BELL;
  const seen = Atomics.load(i32, bell);
  tick();
  if (Atomics.waitAsync) {
    const wait = Atomics.waitAsync(i32, bell, seen, 50);
    if (wait.async) wait.value.then(loop); else setTimeout(loop, 0);
  } else {
    setTimeout(loop, 4);
  }
}

onmessage = ({ data }) => {
  memory = data.memory;
  ctlAt = data.ctl;
  loop();
};
