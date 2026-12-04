// One thread of boundless-web.wasm (wasm32-wasip1-threads) in a Web Worker.
// All threads share one WebAssembly.Memory. File calls go to fs.js (one file
// table for the whole program) and block here until it answers.
'use strict';
// Whole call stacks in crash reports (the default 10 frames stop inside
// Rust's panic machinery, before the code that panicked).
Error.stackTraceLimit = 64;

const ERRNO_SUCCESS = 0, ERRNO_BADF = 8, ERRNO_NOSYS = 52;
let memory, instance, fsPort, ctrl, sleeper, setup;

const u8 = () => new Uint8Array(memory.buffer);
const view = () => new DataView(memory.buffer);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let outLine = ['', '', ''];

// Forward a WASI call to the file worker and wait for its errno.
function fsCall(name, args) {
  Atomics.store(ctrl, 0, 0);
  fsPort.postMessage({ name, args });
  Atomics.wait(ctrl, 0, 0);
  return Atomics.load(ctrl, 1);
}

function writeStd(fd, iovs, count, nwritten) {
  const dv = view(), mem = u8();
  let total = 0;
  for (let i = 0; i < count; i++) {
    const ptr = dv.getUint32(iovs + i * 8, true), len = dv.getUint32(iovs + i * 8 + 4, true);
    outLine[fd] += decoder.decode(mem.slice(ptr, ptr + len));
    total += len;
  }
  let lines = outLine[fd].split('\n');
  outLine[fd] = lines.pop();
  for (const line of lines) {
    (fd === 2 ? console.warn : console.log)('[gen5] ' + line);
    postMessage({ log: line, fd });
  }
  dv.setUint32(nwritten, total, true);
  return ERRNO_SUCCESS;
}

function strings(list, ptrs, buf) {
  const dv = view(), mem = u8();
  let at = buf;
  list.forEach((text, i) => {
    const bytes = encoder.encode(text + '\0');
    dv.setUint32(ptrs + i * 4, at, true);
    mem.set(bytes, at);
    at += bytes.length;
  });
  return ERRNO_SUCCESS;
}
function sizes(list, countPtr, sizePtr) {
  const dv = view();
  dv.setUint32(countPtr, list.length, true);
  dv.setUint32(sizePtr, list.reduce((n, t) => n + encoder.encode(t).length + 1, 0), true);
  return ERRNO_SUCCESS;
}

const FS_CALLS = ['fd_advise', 'fd_allocate', 'fd_close', 'fd_datasync', 'fd_fdstat_get', 'fd_fdstat_set_flags',
  'fd_fdstat_set_rights', 'fd_filestat_get', 'fd_filestat_set_size', 'fd_filestat_set_times', 'fd_pread',
  'fd_prestat_get', 'fd_prestat_dir_name', 'fd_pwrite', 'fd_read', 'fd_readdir', 'fd_renumber', 'fd_seek',
  'fd_sync', 'fd_tell', 'path_create_directory', 'path_filestat_get', 'path_filestat_set_times', 'path_link',
  'path_open', 'path_readlink', 'path_remove_directory', 'path_rename', 'path_symlink', 'path_unlink_file'];

function wasiImports() {
  const wasi = {
    args_get: (ptrs, buf) => strings(setup.args, ptrs, buf),
    args_sizes_get: (c, s) => sizes(setup.args, c, s),
    environ_get: (ptrs, buf) => strings(setup.env, ptrs, buf),
    environ_sizes_get: (c, s) => sizes(setup.env, c, s),
    clock_res_get: (id, out) => { view().setBigUint64(out, 1000n, true); return 0; },
    clock_time_get: (id, precision, out) => {
      const ms = id === 0 ? Date.now() : performance.timeOrigin + performance.now();
      view().setBigUint64(out, BigInt(Math.round(ms * 1e6)), true);
      return 0;
    },
    fd_write: (fd, iovs, count, nwritten) => (fd === 1 || fd === 2)
      ? writeStd(fd, iovs, count, nwritten) : fsCall('fd_write', [fd, iovs, count, nwritten]),
    poll_oneoff: (subs, events, count, nevents) => {
      const dv = view();
      let wait = Infinity, fired = 0;
      for (let i = 0; i < count; i++) {
        const s = subs + i * 48;
        if (dv.getUint8(s + 8) !== 0) continue;
        let ns = Number(dv.getBigUint64(s + 24, true));
        if (dv.getUint16(s + 40, true) & 1) {
          const now = (dv.getUint32(s + 16, true) === 0 ? Date.now() : performance.timeOrigin + performance.now()) * 1e6;
          ns = Math.max(0, ns - now);
        }
        wait = Math.min(wait, ns / 1e6);
      }
      if (wait !== Infinity && wait > 0) Atomics.wait(sleeper, 0, 0, wait);
      for (let i = 0; i < count; i++) {
        const s = subs + i * 48, e = events + fired * 32;
        if (dv.getUint8(s + 8) !== 0) continue;
        dv.setBigUint64(e, dv.getBigUint64(s, true), true);
        dv.setUint16(e + 8, 0, true);
        dv.setUint8(e + 10, 0);
        fired++;
      }
      dv.setUint32(nevents, fired, true);
      return 0;
    },
    proc_exit: (code) => { throw { exit: code }; },
    proc_raise: () => ERRNO_NOSYS,
    random_get: (buf, len) => {
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(len, i + 65536)));
      u8().set(bytes, buf);
      return 0;
    },
    sched_yield: () => 0,
    sock_accept: () => ERRNO_NOSYS, sock_recv: () => ERRNO_NOSYS, sock_send: () => ERRNO_NOSYS,
    sock_shutdown: () => ERRNO_NOSYS,
  };
  for (const name of FS_CALLS) {
    wasi[name] = (...args) => {
      if (name === 'fd_fdstat_get' && args[0] <= 2) {
        const dv = view();
        dv.setUint8(args[1], 2); dv.setUint16(args[1] + 2, 0, true);
        dv.setBigUint64(args[1] + 8, 0xFFFFFFFFn, true); dv.setBigUint64(args[1] + 16, 0n, true);
        return 0;
      }
      if (args[0] <= 2 && name.startsWith('fd_') && name !== 'fd_prestat_get') return ERRNO_BADF;
      return fsCall(name, args.map(a => typeof a === 'bigint' ? { big: a.toString() } : a));
    };
  }
  return wasi;
}

onmessage = async (event) => {
  setup = event.data;
  ({ memory, fsPort, ctrl } = setup);
  sleeper = new Int32Array(new SharedArrayBuffer(4));
  const imports = {
    env: { memory },
    wasi_snapshot_preview1: wasiImports(),
    wasi: {
      'thread-spawn': (arg) => {
        const tid = Atomics.add(setup.tids, 0, 1) + 1;
        postMessage({ spawn: { tid, arg } });
        return tid;
      },
    },
    gen5web: {
      publish: (ptr) => postMessage({ publish: ptr }),
      wait32: (ptr, expected, ms) => { Atomics.wait(new Int32Array(memory.buffer), ptr >>> 2, expected | 0, ms); },
      notify32: (ptr) => { Atomics.notify(new Int32Array(memory.buffer), ptr >>> 2); },
    },
  };
  try {
    instance = await WebAssembly.instantiate(setup.module, imports);
    if (setup.tid === 0) instance.exports._start();
    else instance.exports.wasi_thread_start(setup.tid, setup.arg);
    postMessage({ done: setup.tid });
  } catch (error) {
    if (error && error.exit !== undefined) postMessage({ exit: error.exit, tid: setup.tid });
    else postMessage({ crash: String(error && error.stack || error), tid: setup.tid });
  }
};
