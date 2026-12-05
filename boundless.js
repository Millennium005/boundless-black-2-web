// Boundless Black 2 in the browser: the page side. The app (launcher, save
// editor, settings, widescreen) is the Switch build's, compiled for the
// browser; web/src/nx.rs is its console and this page is the screen, pad,
// speaker and keyboard. Indices below must match nx.rs `ix`.
'use strict';

const $ = (id) => document.getElementById(id);
const IX = { MAGIC: 0, STATUS: 1, CANVAS_SEQ: 3, CANVAS: 4, CANVAS_W: 5, CANVAS_H: 6, PAD_LO: 7, PAD_HI: 8,
  TOUCH_N: 9, TOUCH_X: 10, TOUCH_Y: 11, STICK_X: 12, STICK_Y: 13, FOCUSED: 14, VSYNC: 15, QUIT: 16, RELAUNCH: 17,
  KB_STATE: 18, KB_MAX: 19, KB_NUMBERS: 20, KB_HEADER: 21, KB_INITIAL: 22, KB_OUT: 23, AUDIO: 24, AUDIO_RING: 25,
  AUDIO_WRITE: 26, AUDIO_READ: 27, AUDIO_RATE: 28, MESSAGE: 29, FRAMES: 30, TAPS: 31, GAME_FRAMES: 34, GAME_US: 35,
  LINK: 39, LINK_SEQ: 40, UNLIMITED: 42, DISPLAY_HZ: 43, NOTE: 44, NOTE_SEQ: 45, PICK_STATE: 46 };
// Switch pad bits (platform_switch/ui.rs `pad`).
const PAD = { A: 1, B: 2, X: 4, Y: 8, LS: 16, RS: 32, L: 64, R: 128, ZL: 256, ZR: 512, PLUS: 1024, MINUS: 2048,
  LEFT: 4096, UP: 8192, RIGHT: 16384, DOWN: 32768, LS_LEFT: 65536, LS_UP: 131072, LS_RIGHT: 262144, LS_DOWN: 524288 };
const KEYS = {
  ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
  KeyX: 'A', KeyZ: 'B', KeyS: 'X', KeyA: 'Y', KeyQ: 'L', KeyW: 'R', Digit1: 'ZL', Digit2: 'ZR',
  Enter: 'PLUS', Backspace: 'MINUS', ShiftRight: 'MINUS', Space: 'ZR', Tab: 'LS', KeyC: 'RS',
  Escape: 'SETTINGS',
};

let memory, module, fsWorker, netWorker = null, tids, threads = [], ctlAt = 0, running = false;
let held = 0, padHeld = 0, stick = [0, 0], touching = null;

// --- Storage -----------------------------------------------------------------
function db() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('boundless-web', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore('files'); open.result.createObjectStore('rom'); };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}
async function idb(store, mode, fn) {
  const base = await db();
  const tx = base.transaction(store, mode);
  const request = fn(tx.objectStore(store));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(request && 'result' in request ? request.result : undefined);
    tx.onerror = () => reject(tx.error);
  });
}
const getRom = () => idb('rom', 'readonly', s => s.get('rom'));
const hasCode = async () => !!(await idb('files', 'readonly', s => s.get('/data/code/code.json')));
// roar.wav came later (Play's close-up and roar): without it, the art is made again once.
const hasArt = async () => !!(await idb('files', 'readonly', s => s.get('/data/launcher/roar.wav')));
const clearCode = () => idb('files', 'readwrite', s => { s.delete(IDBKeyRange.bound('/data/code/', '/data/code/￿')); });

// --- Threads -----------------------------------------------------------------
function ctl() { return new Int32Array(memory.buffer, ctlAt, 64); }

function startThread(tid, arg, args) {
  const worker = new Worker('thread.js');
  const channel = new MessageChannel();
  const reply = new Int32Array(new SharedArrayBuffer(8));
  fsWorker.postMessage({ thread: true, port: channel.port1, ctrl: reply }, [channel.port1]);
  worker.onmessage = ({ data }) => {
    if (data.spawn) startThread(data.spawn.tid, data.spawn.arg, args);
    else if (data.publish !== undefined) { ctlAt = data.publish; startNet(); }
    else if (data.log !== undefined) log(data.log);
    else if (data.crash) { log('Crashed: ' + data.crash); finished('The game crashed: ' + data.crash.split('\n')[0]); }
    else if ((data.exit !== undefined || data.done !== undefined) && tid === 0) finished();
  };
  worker.onerror = (e) => log('Worker error: ' + e.message);
  worker.postMessage({ module, memory, fsPort: channel.port2, ctrl: reply, tids, tid, arg,
    args, env: ['GEN5_BOOT_SECONDS=0', 'GEN5_UTC_OFFSET_MINUTES=' + -new Date().getTimezoneOffset(), ...testEnv()] }, [channel.port2]);
  threads.push(worker);
}

// Testing on this PC only: ?env=NAME=value,NAME=value sets the engine's
// environment (a local relay, debug logs). Ignored on any other address.
function testEnv() {
  if (!['localhost', '127.0.0.1'].includes(location.hostname)) return [];
  const env = new URLSearchParams(location.search).get('env');
  return env ? env.split(',').filter(e => /^GEN5_[A-Z0-9_]+=/.test(e)) : [];
}

let onFinished = null;
function finished(why) { if (onFinished) { const f = onFinished; onFinished = null; f(why); } }

async function run(args, rom) {
  if (!module) {
    status('Loading the engine…');
    module = await WebAssembly.compileStreaming(fetch('boundless-web.wasm'));
  }
  memory = new WebAssembly.Memory({ initial: 512, maximum: 32768, shared: true });
  tids = new Int32Array(new SharedArrayBuffer(4));
  ctlAt = 0;
  fsWorker = new Worker('fs.js');
  await new Promise((resolve) => {
    fsWorker.onmessage = ({ data }) => { if (data.ready) resolve(); };
    fsWorker.postMessage({ init: true, memory, rom });
  });
  fsWorker.onmessage = ({ data }) => { if (data.saved) savedNote(data.saved); };
  return new Promise((resolve) => {
    onFinished = resolve;
    startThread(0, 0, ['boundless-web', ...args]);
  });
}
function flushFiles() {
  if (!fsWorker) return Promise.resolve();
  return new Promise((resolve) => {
    const old = fsWorker.onmessage;
    fsWorker.onmessage = ({ data }) => { if (data.flushed) { fsWorker.onmessage = old; resolve(); } };
    fsWorker.postMessage({ flush: true });
  });
}
// Online play: the relay's WebSockets and the lobby lookups (net.js).
function startNet() {
  if (netWorker) return;
  netWorker = new Worker('net.js');
  netWorker.postMessage({ memory, ctl: ctlAt });
}
function stopAll() {
  if (netWorker) netWorker.terminate();
  netWorker = null;
  showLink('');
  for (const w of threads) w.terminate();
  threads = [];
  if (fsWorker) fsWorker.terminate();
  fsWorker = null;
}
function readText(address, max = 512) {
  if (!address) return '';
  const bytes = new Uint8Array(memory.buffer, address, max);
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(bytes.slice(0, end < 0 ? max : end));
}
function message() { return ctlAt ? readText(Atomics.load(ctl(), IX.MESSAGE)) : 'no answer'; }

// --- UI ----------------------------------------------------------------------
function status(text) { $('status-game').textContent = text; if (text) showBar(4000); }
// The bar over the game (Full screen, Log): shown while the mouse moves.
let barTimer = 0;
function showBar(ms = 2500) {
  $('game').classList.add('show-bar');
  clearTimeout(barTimer);
  barTimer = setTimeout(() => { if (!$('bar').matches(':hover')) $('game').classList.remove('show-bar'); }, ms);
}
// Full screen: the whole page, with Esc kept for the game's menu where the
// browser allows (Keyboard Lock: holding Esc then leaves full screen).
function toggleFullscreen() {
  if (document.fullscreenElement) { document.exitFullscreen(); return; }
  const root = document.documentElement;
  const go = root.requestFullscreen ? root.requestFullscreen({ navigationUI: 'hide' }) : null;
  if (go && go.then) go.then(() => { if (navigator.keyboard && navigator.keyboard.lock) navigator.keyboard.lock(['Escape']).catch(() => {}); }).catch(() => {});
}
document.addEventListener('fullscreenchange', () => {
  $('game-full').textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
  if (!document.fullscreenElement && navigator.keyboard && navigator.keyboard.unlock) navigator.keyboard.unlock();
});
function log(text) {
  const box = $('log');
  box.textContent += text + '\n';
  if (box.textContent.length > 20000) box.textContent = box.textContent.slice(-15000);
  box.scrollTop = box.scrollHeight;
}
let saveNoteTimer = 0;
function savedNote(paths) {
  if (!paths.some(p => p.startsWith('/data/') && !p.startsWith('/data/code/'))) return;
  $('saved').classList.add('show');
  clearTimeout(saveNoteTimer);
  saveNoteTimer = setTimeout(() => $('saved').classList.remove('show'), 1800);
}

// --- The first screen ---------------------------------------------------------
// The ROM this port plays: Boundless Black 2 with the Cascade battles, the
// same ROM the PC and Switch versions use (online play needs everyone on it).
const BOUNDLESS_CRC = 'EE86AEEF';
// Plain Pokémon Black 2 (USA, Europe, CRC D4427FD1): turned into Boundless
// with the patch. Both are told apart by patch.js's quick fingerprint.
const BOUNDLESS_PRINT = '2884EE29', BLACK2_PRINT = '8A25A4B9';
// In three parts: free static hosts cap a file at 25 MB.
const PATCH_PARTS = [0, 1, 2].map((i) => 'patch/boundless-EE86AEEF.vcdiff.z.' + i), PATCH_SIZE = 62830851;

function step(name) {
  for (const id of ['step-rom', 'step-work', 'step-ready']) $(id).classList.toggle('hidden', id !== 'step-' + name);
  $('status').textContent = '';
}
function working(title, text, fraction) {
  step('work');
  $('work-title').textContent = title;
  $('work-text').textContent = text || '';
  $('bar-fill').style.width = Math.round((fraction || 0) * 100) + '%';
}
function problem(text) { $('status').textContent = text; }

// A job for patch.js (a worker): progress goes to the bar.
function patchJob(message, title, text) {
  return new Promise((resolve, reject) => {
    const worker = new Worker('patch.js');
    worker.onmessage = ({ data }) => {
      if (data.progress !== undefined) working(title, text, message.patch ? 0.5 + data.progress * 0.45 : data.progress);
      else { worker.terminate(); data.error ? reject(new Error(data.error)) : resolve(data); }
    };
    worker.onerror = (e) => { worker.terminate(); reject(new Error(e.message)); };
    worker.postMessage(message);
  });
}

// The patch download, started as soon as a ROM is picked (it overlaps the
// check), kept for a second try.
let patchDownload = null;
function fetchPatch() {
  if (!patchDownload) {
    patchDownload = (async () => {
      let part = 0, reader = null, got = 0;
      const counted = new ReadableStream({ async pull(c) {
        for (;;) {
          if (!reader) {
            if (part === PATCH_PARTS.length) { c.close(); return; }
            const response = await fetch(PATCH_PARTS[part++]);
            if (!response.ok) throw new Error('the patch did not download (' + response.status + ')');
            reader = response.body.getReader();
          }
          const { done, value } = await reader.read();
          if (done) { reader = null; continue; }
          got += value.length;
          downloaded = got / PATCH_SIZE;
          c.enqueue(value);
          return;
        }
      } });
      return new Response(counted.pipeThrough(new DecompressionStream('deflate'))).arrayBuffer();
    })();
    patchDownload.catch(() => { patchDownload = null; });
  }
  return patchDownload;
}
let downloaded = 0;

// Check a ROM, turn plain Black 2 into Boundless: the Boundless ROM (a Blob),
// or null with the reason on screen.
async function boundlessFrom(file) {
  if (file.size < 1048576) { step('rom'); problem('That file is too small to be a DS ROM.'); return null; }
  const patch = fetchPatch();
  patch.catch(() => {});
  working('Checking your ROM…', file.name || '', 0);
  const { fingerprint } = await patchJob({ fingerprint: file }, 'Checking your ROM…', file.name || '');
  if (fingerprint === BOUNDLESS_PRINT) return file;
  if (fingerprint !== BLACK2_PRINT) {
    step('rom');
    problem("This ROM isn't Pokémon Black 2 (USA/Europe) or Boundless Black 2.");
    return null;
  }
  const title = 'Turning it into Boundless Black 2…';
  const timer = setInterval(() => working(title, `Downloading the Boundless patch (63 MB): ${Math.round(downloaded * 100)}%`, downloaded * 0.5), 200);
  let bytes;
  try { bytes = await patch; } finally { clearInterval(timer); }
  const made = await patchJob({ rom: file, patch: bytes }, title, 'Patching, right here in your browser');
  return new File([made.done], 'Boundless Black 2.nds', { type: 'application/octet-stream' });
}

async function importRom(file) {
  if (!file) return;
  try {
    const rom = await boundlessFrom(file);
    if (!rom) return;
    working('Getting the game ready…', 'Saving it in this browser and reading the game code (only this once)', 0.96);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    // Saving the ROM and reading its code out run at the same time.
    const saved = idb('rom', 'readwrite', s => s.put(rom, 'rom'));
    const ok = await importCode(rom);
    await saved;
    localStorage.setItem('boundless-rom-crc', BOUNDLESS_CRC);
    if (ok) await refresh();
  } catch (error) {
    step('rom');
    problem('That didn\'t work: ' + error.message);
  }
}

async function refresh() {
  if (!crossOriginIsolated && window.coiPending) { addEventListener('coi-failed', refresh, { once: true }); return; }
  if (!crossOriginIsolated) { step('rom'); problem('This page has to be opened from its own link (it needs shared memory). Try reloading.'); return; }
  const rom = await getRom();
  $('forget').disabled = !rom;
  if (!rom) { step('rom'); return; }
  // A ROM kept before this check existed (or plain Black 2 by mistake):
  // check it once, and turn Black 2 into Boundless.
  if (localStorage.getItem('boundless-rom-crc') !== BOUNDLESS_CRC) { await importRom(rom); return; }
  if (!(await hasCode()) && !(await importCode())) return;
  const art = await hasArt(), tried = localStorage.getItem('boundless-art');
  if (!art && tried !== 'failed' && tried !== 'skipped') await makeArt(rom);
  $('make-art').classList.toggle('hidden', await hasArt());
  if (!(await hasIcons()) && localStorage.getItem('boundless-icons') !== 'failed') await makeIcons(rom);
  const scenes = await hasScenes(), triedScenes = localStorage.getItem('boundless-scenes');
  if (!scenes && triedScenes !== 'failed' && triedScenes !== 'skipped') await makeScenes(rom);
  $('make-scenes').classList.toggle('hidden', await hasScenes());
  $('rom-name').textContent = 'Boundless Black 2 is ready.';
  step('ready');
}

async function importCode(rom) {
  if (!rom) working('Getting the game ready…', 'Reading the game code out of your ROM', 0.99);
  await clearCode();
  rom = rom || await getRom();
  const why = await run(['import', '/data/rom.nds', '/data'], rom);
  const text = why || message();
  await flushFiles();
  stopAll();
  if (text !== 'done') { step('rom'); problem('Import failed: ' + text); return false; }
  return true;
}

// The launcher's intro movie, title screen and music: recordings of the
// game, so the site can't carry them; the engine makes them from the
// player's ROM once (web.rs `art`), playing the game's opening headless.
const ART_FRAMES = 12160;
// The launcher's Cutscenes: recorded the same way (web.rs `scenes`), a new
// game from the start with the PC recording's presses. About 12,800 frames.
const SCENE_FRAMES = 12790;
const hasScenes = async () => !!(await idb('files', 'readonly', s => s.get('/data/cutscenes/cutscenes.json')));
const makeArt = (rom) => record({ cmd: 'art', frames: ART_FRAMES, key: 'boundless-art', title: 'Making the intro and title music…', what: 'them' }, rom);
// The party icons (home screen, Save files, save editor), from the ROM: a
// few seconds of the game. Kept out of the way: no Skip, a quiet line.
const ICON_FRAMES = 62;
const hasIcons = async () => !!(await idb('files', 'readonly', s => s.get('/data/launcher/icons.raw')));
const makeIcons = (rom) => record({ cmd: 'icons', frames: ICON_FRAMES, key: 'boundless-icons', title: 'Getting the game ready…', what: 'the Pokémon icons' }, rom);
const makeScenes = (rom) => record({ cmd: 'scenes', frames: SCENE_FRAMES, key: 'boundless-scenes', title: 'Making the cutscenes…', what: 'the story scenes' }, rom);

async function record(job, rom) {
  rom = rom || await getRom();
  const title = job.title;
  let text = `Recording ${job.what} from your ROM (only this once)`;
  working(title, text, 0);
  // It can take minutes on a phone: it can wait for another time.
  let skipped = false;
  const skip = $('skip-work');
  skip.classList.remove('hidden');
  skip.onclick = () => { skipped = true; if (onFinished) onFinished('skipped'); };
  const began = performance.now();
  const timer = setInterval(() => {
    if (!ctlAt) return;
    const done = Math.min(1, Atomics.load(ctl(), IX.GAME_FRAMES) / job.frames);
    const spent = (performance.now() - began) / 1000;
    if (done > 0.05 && spent > 5) {
      const left = Math.max(5, Math.round(spent * (1 - done) / done / 5) * 5);
      text = `Recording ${job.what} from your ROM (only this once): about ${left < 60 ? left + ' s' : Math.round(left / 60) + ' min'} left`;
    }
    working(title, text, done);
    // Done: the engine's thread waits to be stopped rather than exiting
    // (the machine would end the program first).
    if (Atomics.load(ctl(), IX.STATUS) === 2 && onFinished) onFinished(message());
  }, 250);
  let why;
  try { why = await run([job.cmd, '/data/rom.nds', '/data'], rom); } finally { clearInterval(timer); skip.classList.add('hidden'); }
  const result = skipped ? 'skipped' : (why || message());
  if (!skipped) await flushFiles();
  stopAll();
  // Tried once: a failure only costs the intro and music (or the
  // cutscenes), not the game.
  localStorage.setItem(job.key, result === 'done' ? 'done' : result === 'skipped' ? 'skipped' : 'failed');
  if (result !== 'done' && result !== 'skipped') console.warn(job.cmd + ': ' + result);
}

async function play() {
  if (running) return;
  // Sound may only start from a click or key press: make it here, before
  // anything waits. Phones get full screen and landscape from the same tap.
  audioUnlock();
  phoneScreen();
  if (!(await hasCode()) && !(await importCode())) return;
  $('menu').classList.add('hidden');
  $('game').classList.remove('hidden');
  status('Starting…');
  running = true;
  pictured = false;
  requestAnimationFrame(draw);
  startApp();
}

async function startApp() {
  const rom = await getRom();
  startAudio();
  const why = await run(['app'], rom);
  const relaunch = ctlAt && Atomics.load(ctl(), IX.RELAUNCH) === 1;
  const text = why || message();
  await flushFiles();
  stopAll();
  if (relaunch) { status('Restarting…'); startApp(); return; }
  running = false;
  if (text === 'done') {
    // Quit from the launcher: back to this page.
    $('game').classList.add('hidden');
    $('menu').classList.remove('hidden');
    refresh();
  } else {
    $('screen-wrap').classList.add('ended');
    status('The game stopped: ' + text);
  }
}

// --- Picture -----------------------------------------------------------------
// The picture goes to a WebGL texture: one upload per new frame (the 2D
// canvas's putImageData of 1280x720 cost several ms a frame).
let gl = null, texture = null, pixels = null, texW = 0, texH = 0;
let lastRefresh = 0, refreshGaps = [], pictured = false, lastNoteSeq = 0;
// The app's note over the game (hosting: the code); dims after a while.
function showNote(text) {
  const note = $('note');
  note.textContent = text;
  note.classList.toggle('hidden', !text);
  note.classList.remove('settled');
  if (text) setTimeout(() => note.classList.add('settled'), 12000);
}
// Testing on this PC: ?hz=165 pretends the screen refreshes that fast.
const testHz = location.hostname === 'localhost' ? +(new URLSearchParams(location.search).get('hz') || 0) : 0;
let lastSeq = -1, lastFrames = 0, lastGame = 0, shownN = 0, nextVsync = 0, fpsAt = performance.now(), drawMs = 0, drawN = 0;
function setupGl(canvas) {
  gl = canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: true });
  const vs = `#version 300 es
    out vec2 uv;
    void main() {
      vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
      uv = p;
      gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
    }`;
  const fs = `#version 300 es
    precision mediump float;
    in vec2 uv; uniform sampler2D tex; out vec4 color;
    void main() { color = vec4(texture(tex, uv).rgb, 1.0); }`;
  const program = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src); gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) log('shader: ' + gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  gl.useProgram(program);
  texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}
function draw() {
  if (!running) return;
  requestAnimationFrame(draw);
  pollPad();
  if (!ctlAt) return;
  const c = ctl();
  // Show the app's finished frame first, while it waits for this refresh:
  // once VSYNC wakes it, it starts the next frame in the same buffer, and
  // a copy after that would keep finding it half drawn (the picture then
  // froze for seconds on a fast display).
  const seq = Atomics.load(c, IX.CANVAS_SEQ);
  if (!(seq & 1) && seq !== lastSeq) {
    const t0 = performance.now();
    const w = Atomics.load(c, IX.CANVAS_W), h = Atomics.load(c, IX.CANVAS_H);
    const canvas = $('screen');
    if (!gl) setupGl(canvas);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    if (!pixels || pixels.length !== w * h * 4) pixels = new Uint8Array(w * h * 4);
    // WebGL takes no views of shared memory: copy out first.
    pixels.set(new Uint8Array(memory.buffer, Atomics.load(c, IX.CANVAS) >>> 0, w * h * 4));
    if (Atomics.load(c, IX.CANVAS_SEQ) === seq) {
      lastSeq = seq;
      gl.viewport(0, 0, w, h);
      if (texW !== w || texH !== h) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        texW = w; texH = h;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      shownN++;
      // The first picture: "Loading…" / "Starting…" are done.
      if (!pictured) { pictured = true; $('status-game').textContent = ''; }
    }
    drawMs += performance.now() - t0; drawN++;
  }
  const bits = (held | padHeld | touchHeld) >>> 0;
  Atomics.store(c, IX.PAD_LO, bits);
  Atomics.store(c, IX.PAD_HI, 0);
  Atomics.store(c, IX.TOUCH_N, touching ? 1 : 0);
  if (touching) { Atomics.store(c, IX.TOUCH_X, touching[0]); Atomics.store(c, IX.TOUCH_Y, touching[1]); }
  Atomics.store(c, IX.STICK_X, stick[0]);
  Atomics.store(c, IX.STICK_Y, stick[1]);
  Atomics.store(c, IX.FOCUSED, document.hidden ? 0 : 1);
  // The app draws a frame per VSYNC: 60 a second on average (the game's own
  // rate), not every refresh of a 120 Hz phone or 165 Hz monitor. A refresh
  // within a third of a frame of the next slot takes it.
  const t = performance.now();
  // The screen's refresh rate, for Unlimited (how many pictures per game
  // frame): the shortest of the last refreshes, to the app twice a second.
  if (lastRefresh) {
    const gap = t - lastRefresh;
    if (gap > 0.5 && gap < 50) refreshGaps.push(gap);
  }
  lastRefresh = t;
  if (refreshGaps.length >= 30) {
    refreshGaps.sort((x, y) => x - y);
    Atomics.store(c, IX.DISPLAY_HZ, testHz || Math.round(1000 / refreshGaps[refreshGaps.length >> 2]));
    refreshGaps = [];
  }
  // Unlimited frame rate: a VSYNC every refresh, and the app has a picture
  // for each.
  if (Atomics.load(c, IX.UNLIMITED) === 1) {
    nextVsync = t;
    Atomics.add(c, IX.VSYNC, 1);
    Atomics.notify(c, IX.VSYNC);
  } else if (t >= nextVsync - 1000 / 180) {
    nextVsync = Math.max(nextVsync + 1000 / 60, t);
    Atomics.add(c, IX.VSYNC, 1);
    Atomics.notify(c, IX.VSYNC);
  }
  if (Atomics.load(c, IX.KB_STATE) === 1) askText();
  if (Atomics.load(c, IX.PICK_STATE) === 1) askFile();
  const noteSeq = Atomics.load(c, IX.NOTE_SEQ);
  if (noteSeq !== lastNoteSeq) { lastNoteSeq = noteSeq; showNote(readText(Atomics.load(c, IX.NOTE) >>> 0, 256)); }
  const linkSeq = Atomics.load(c, IX.LINK_SEQ);
  if (linkSeq !== lastLinkSeq) { lastLinkSeq = linkSeq; showLink(readText(Atomics.load(c, IX.LINK) >>> 0, 2048)); }
  const now = performance.now();
  if (now - fpsAt > 1000) {
    const frames = Atomics.load(c, IX.FRAMES);
    const game = Atomics.load(c, IX.GAME_FRAMES);
    window.gen5Stats = { fps: Math.round((frames - lastFrames) * 1000 / (now - fpsAt)),
      gameFps: Math.round((game - lastGame) * 1000 / (now - fpsAt)), shownFps: Math.round(shownN * 1000 / (now - fpsAt)), gameMs: Atomics.load(c, IX.GAME_US) / 1000, drawMs: Atomics.load(c, 41) / 1000,
      pageMs: drawN ? +(drawMs / drawN).toFixed(2) : 0, appMs: Atomics.load(c, 32) / 1000, waitMs: Atomics.load(c, 33) / 1000 };
    lastFrames = frames; lastGame = game; fpsAt = now; drawMs = 0; drawN = 0; shownN = 0;
  }
}

// The online login: the app shows a pairing QR; the page offers the same
// page as a button, opened in a new tab.
let lastLinkSeq = 0;
function showLink(url) {
  const a = $('login');
  if (url && /^https:\/\//.test(url)) { a.href = url; a.classList.remove('hidden'); }
  else { a.classList.add('hidden'); a.removeAttribute('href'); }
}

// Text entry for the app (names, searches): a box on the page.
let asking = false;
function askText() {
  if (asking) return;
  asking = true;
  const c = ctl();
  const header = readText(Atomics.load(c, IX.KB_HEADER));
  const initial = readText(Atomics.load(c, IX.KB_INITIAL));
  const max = Atomics.load(c, IX.KB_MAX) || 500;
  held = 0;
  setTimeout(() => {
    let answer = prompt(header || 'Type:', initial);
    if (answer !== null) {
      answer = answer.slice(0, max);
      const bytes = new TextEncoder().encode(answer).slice(0, 510);
      const out = new Uint8Array(memory.buffer, Atomics.load(c, IX.KB_OUT) >>> 0, 512);
      out.fill(0); out.set(bytes);
    }
    Atomics.store(c, IX.KB_STATE, answer !== null ? 2 : 3);
    Atomics.notify(c, IX.KB_STATE);
    asking = false;
  }, 0);
}

// A PNG from this computer for the app (Trainer look > Add): the file
// chooser opens at once when the browser allows it (a key press just now),
// else from the box's button. The file goes to the app's /tmp/pick/.
let picking = false;
function askFile() {
  if (picking) return;
  picking = true;
  held = 0;
  const box = document.getElementById('pick-box');
  const input = document.getElementById('pick-png');
  const done = (state) => {
    box.classList.add('hidden');
    input.value = '';
    input.onchange = null;
    const c = ctl();
    Atomics.store(c, IX.PICK_STATE, state);
    Atomics.notify(c, IX.PICK_STATE);
    picking = false;
  };
  input.onchange = async () => {
    const file = input.files && input.files[0];
    if (!file) return done(3);
    const data = await file.arrayBuffer();
    const old = fsWorker.onmessage;
    fsWorker.onmessage = (e) => { if (e.data.put) { fsWorker.onmessage = old; done(2); } else if (old) old(e); };
    const name = (file.name.replace(/\.png$/i, '').replace(/[^\w\- ]+/g, '').trim().slice(0, 24) || 'skin') + '.png';
    fsWorker.postMessage({ put: '/tmp/pick/' + name, data }, [data]);
  };
  document.getElementById('pick-cancel').onclick = () => done(3);
  box.classList.remove('hidden');
  try { input.click(); } catch (_) { /* the box's button opens it */ }
}

// --- Sound -------------------------------------------------------------------
let audioContext = null, workletReady = null;
// Called from a click or key press (browsers keep sound off until then).
function audioUnlock() {
  if (!audioContext) {
    audioContext = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    workletReady = audioContext.audioWorklet.addModule('audio.js');
  }
  if (audioContext.state !== 'running') audioContext.resume();
}
async function startAudio() {
  if (!audioContext) audioUnlock();
  await workletReady;
  await new Promise(r => { const t = () => ctlAt ? r() : setTimeout(t, 30); t(); });
  const c = ctl();
  const node = new AudioWorkletNode(audioContext, 'gen5-audio', {
    numberOfInputs: 0, outputChannelCount: [2],
    processorOptions: { memory, ctl: ctlAt, ring: Atomics.load(c, IX.AUDIO) >>> 0, size: Atomics.load(c, IX.AUDIO_RING),
      writeIx: IX.AUDIO_WRITE, readIx: IX.AUDIO_READ },
  });
  node.connect(audioContext.destination);
  if (audioContext.state !== 'running') {
    const resume = () => audioContext.resume();
    addEventListener('pointerdown', resume, { once: true });
    addEventListener('keydown', resume, { once: true });
  }
}

// --- Controls ----------------------------------------------------------------
function press(name, on) {
  // Esc = the settings menu (ZL + −, as on the Switch).
  const bits = name === 'SETTINGS' ? PAD.ZL | PAD.MINUS : PAD[name];
  if (on) {
    held |= bits;
    // A tap shorter than a frame still counts once.
    if (ctlAt) Atomics.or(ctl(), IX.TAPS, bits);
  } else held &= ~bits;
}
addEventListener('keydown', (e) => {
  if (!running || asking) return;
  if (e.code === 'KeyF' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) { toggleFullscreen(); e.preventDefault(); return; }
  const name = KEYS[e.code];
  if (name) { press(name, true); e.preventDefault(); }
});
addEventListener('keyup', (e) => {
  const name = KEYS[e.code];
  if (name) press(name, false);
});
addEventListener('blur', () => { held = 0; touching = null; });

let lastPad = 0;
function pollPad() {
  lastPad = padHeld; padHeld = 0; stick = [0, 0];
  for (const pad of navigator.getGamepads ? navigator.getGamepads() : []) {
    if (!pad) continue;
    const b = (i) => pad.buttons[i] && pad.buttons[i].pressed;
    // By the letter printed on the button, as the PC version does: an Xbox
    // pad's A (bottom) is A, its B (right) is B. (Browsers number buttons
    // by position, Xbox style: 0 bottom, 1 right, 2 left, 3 top.)
    const map = [[0, 'A'], [1, 'B'], [2, 'X'], [3, 'Y'], [4, 'L'], [5, 'R'], [6, 'ZL'], [7, 'ZR'], [9, 'PLUS'],
      [8, 'MINUS'], [10, 'LS'], [11, 'RS'], [12, 'UP'], [13, 'DOWN'], [14, 'LEFT'], [15, 'RIGHT']];
    for (const [i, name] of map) if (b(i)) padHeld |= PAD[name];
    if (ctlAt) Atomics.or(ctl(), IX.TAPS, padHeld & ~lastPad);
    const [x, y] = [pad.axes[0] || 0, pad.axes[1] || 0];
    if (x < -0.5) padHeld |= PAD.LS_LEFT;
    if (x > 0.5) padHeld |= PAD.LS_RIGHT;
    if (y < -0.5) padHeld |= PAD.LS_UP;
    if (y > 0.5) padHeld |= PAD.LS_DOWN;
    const dead = (v) => Math.abs(v) < 0.15 ? 0 : v;
    stick = [Math.round(dead(pad.axes[2] || 0) * 32767), Math.round(-dead(pad.axes[3] || 0) * 32767)];
  }
}

function touchAt(e) {
  const canvas = $('screen'), rect = canvas.getBoundingClientRect();
  // The picture keeps 16:9 inside the element (object-fit: contain).
  const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
  const left = rect.left + (rect.width - canvas.width * scale) / 2;
  const top = rect.top + (rect.height - canvas.height * scale) / 2;
  const x = (e.clientX - left) / scale, y = (e.clientY - top) / scale;
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return null;
  return [Math.floor(x), Math.floor(y)];
}
function setupTouch() {
  const canvas = $('screen');
  canvas.addEventListener('pointerdown', (e) => {
    touching = touchAt(e);
    if (touching) canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  canvas.addEventListener('pointermove', (e) => { if (touching) touching = touchAt(e) || touching; });
  const up = () => { touching = null; };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  setupPad();
}

// --- Touch controls -------------------------------------------------------------
// Each finger on the pad holds what is under it: a button, or a direction of
// the D-pad from where it is on it (8 ways). Fingers slide from button to
// button and round the D-pad, and several can be down at once.
let touchHeld = 0;
const fingers = new Map();
function bitsOf(name) { return name === 'SETTINGS' ? PAD.ZL | PAD.MINUS : PAD[name] || 0; }
function dpadBits(el, x, y) {
  const r = el.getBoundingClientRect();
  const dx = x - (r.left + r.width / 2), dy = y - (r.top + r.height / 2);
  const reach = r.width / 2;
  if (Math.hypot(dx, dy) < reach * 0.2) return 0;
  let bits = 0;
  // A direction counts within 67.5 degrees of its axis: diagonals in between.
  if (dx > Math.abs(dy) * 0.414) bits |= PAD.RIGHT;
  if (-dx > Math.abs(dy) * 0.414) bits |= PAD.LEFT;
  if (dy > Math.abs(dx) * 0.414) bits |= PAD.DOWN;
  if (-dy > Math.abs(dx) * 0.414) bits |= PAD.UP;
  return bits;
}
function fingerBits(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el) return 0;
  const dpad = el.closest('#dpad');
  if (dpad) return dpadBits(dpad, x, y);
  const btn = el.closest('[data-btn]');
  return btn ? bitsOf(btn.dataset.btn) : 0;
}
function padChanged() {
  let bits = 0;
  for (const b of fingers.values()) bits |= b;
  const fresh = bits & ~touchHeld;
  touchHeld = bits;
  // A tap shorter than a frame still counts once.
  if (fresh && ctlAt) Atomics.or(ctl(), IX.TAPS, fresh);
  if (fresh && navigator.vibrate) navigator.vibrate(8);
  for (const el of document.querySelectorAll('#pad [data-btn]')) el.classList.toggle('on', (bits & bitsOf(el.dataset.btn)) === bitsOf(el.dataset.btn));
  for (const [dir, bit] of [['up', PAD.UP], ['down', PAD.DOWN], ['left', PAD.LEFT], ['right', PAD.RIGHT]]) {
    document.querySelector('#dpad .lit.' + dir).classList.toggle('on', !!(bits & bit));
  }
}
function setupPad() {
  const pad = $('pad');
  const touchDevice = matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
  if (touchDevice) document.body.classList.add('touch');
  if (localStorage.getItem('boundless-pad') === 'off') document.body.classList.add('pad-off');
  // The first touch anywhere turns the controls on (tablets with a mouse).
  addEventListener('touchstart', () => document.body.classList.add('touch'), { once: true, passive: true });
  // A controller plugged in hides them; PAD brings them back.
  addEventListener('gamepadconnected', () => document.body.classList.add('pad-off'));
  pad.addEventListener('pointerdown', (e) => {
    if (e.target.closest('[data-toggle]')) {
      const off = document.body.classList.toggle('pad-off');
      localStorage.setItem('boundless-pad', off ? 'off' : 'on');
      e.preventDefault();
      return;
    }
    fingers.set(e.pointerId, fingerBits(e.clientX, e.clientY));
    try { e.target.setPointerCapture(e.pointerId); } catch (_) { /* gone */ }
    padChanged();
    e.preventDefault();
  });
  pad.addEventListener('pointermove', (e) => {
    if (!fingers.has(e.pointerId)) return;
    const bits = fingerBits(e.clientX, e.clientY);
    if (bits !== fingers.get(e.pointerId)) { fingers.set(e.pointerId, bits); padChanged(); }
    e.preventDefault();
  });
  const lift = (e) => { if (fingers.delete(e.pointerId)) padChanged(); };
  pad.addEventListener('pointerup', lift);
  pad.addEventListener('pointercancel', lift);
  pad.addEventListener('contextmenu', (e) => e.preventDefault());
  addEventListener('blur', () => { fingers.clear(); padChanged(); });
}

// On a phone, Play also asks for full screen and landscape (where allowed).
function phoneScreen() {
  if (!document.body.classList.contains('touch')) return;
  const root = document.documentElement;
  const full = root.requestFullscreen ? root.requestFullscreen({ navigationUI: 'hide' }) : null;
  if (full && full.then) full.then(() => screen.orientation && screen.orientation.lock && screen.orientation.lock('landscape').catch(() => {})).catch(() => {});
}

addEventListener('load', () => {
  $('pick').addEventListener('change', (e) => importRom(e.target.files[0]));
  $('play').addEventListener('click', play);
  // Any key (or a click on the screen) plays once the ROM is ready.
  addEventListener('keydown', (e) => {
    if (!running && !$('step-ready').classList.contains('hidden') && !$('menu').classList.contains('hidden')
      && !['Tab', 'F5', 'F12'].includes(e.key) && !e.ctrlKey && !e.metaKey) { e.preventDefault(); play(); }
  });
  // Drop a ROM anywhere on the first screen.
  const menu = $('menu');
  menu.addEventListener('dragover', (e) => { e.preventDefault(); menu.classList.add('dragging'); });
  menu.addEventListener('dragleave', (e) => { if (e.target === menu) menu.classList.remove('dragging'); });
  menu.addEventListener('drop', (e) => {
    e.preventDefault(); menu.classList.remove('dragging');
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file && !running) importRom(file);
  });
  $('controls-toggle').addEventListener('click', () => $('controls').classList.toggle('hidden'));
  $('fullscreen').addEventListener('click', toggleFullscreen);
  $('game-full').addEventListener('click', (e) => { toggleFullscreen(); e.currentTarget.blur(); });
  $('game').addEventListener('mousemove', () => showBar());
  $('forget').addEventListener('click', async () => {
    if (!confirm('Use a different ROM? The one in this browser is removed; your saves stay.')) return;
    await idb('rom', 'readwrite', s => s.delete('rom'));
    localStorage.removeItem('boundless-rom-crc');
    await clearCode();
    refresh();
  });
  $('make-art').addEventListener('click', async () => {
    if (running) return;
    localStorage.removeItem('boundless-art');
    await refresh();
  });
  $('make-scenes').addEventListener('click', async () => {
    if (running) return;
    localStorage.removeItem('boundless-scenes');
    await refresh();
  });
  $('export-save').addEventListener('click', async () => {
    const data = await idb('files', 'readonly', s => s.get('/data/save.bin'));
    if (!data) { alert('No save yet.'); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data]));
    a.download = 'boundless-black-2.sav';
    a.click();
  });
  $('import-save').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (!confirm('Replace the main save in this browser with ' + file.name + '?')) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    await idb('files', 'readwrite', s => s.put(bytes, '/data/save.bin'));
    alert('Save loaded.');
  });
  // Leaving or hiding the page: write what's waiting to IndexedDB now.
  const flushNow = () => { if (fsWorker) fsWorker.postMessage({ flush: true }); };
  addEventListener('pagehide', flushNow);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushNow(); });
  setupTouch();
  // Testing on the PC (serve.py --dev-rom): import the ROM the server has.
  if (!new URLSearchParams(location.search).has('devrom')) refresh();
  else {
    working('Fetching the test ROM…', '', 0);
    fetch('/dev/rom.nds').then(r => r.ok ? r.blob() : null).then(blob => {
      if (blob) importRom(new File([blob], 'rom.nds'));
      else { step('rom'); problem('No test ROM on this server.'); }
    });
  }
});
