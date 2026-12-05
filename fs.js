// The file system for every thread of boundless-web.wasm: one file table,
// WASI preview 1 file calls done here straight in the shared wasm memory.
//   /data/rom.nds     the player's own ROM (a Blob, read in place, read-only)
//   /data/launcher/   the launcher's logo, served with the site (not kept),
//                     and the intro and music `art` makes from the ROM (kept)
//   /data/...         everything else the app writes: the code read out of
//                     the ROM by `import`, saves, settings (kept in IndexedDB)
// Everything else lives in memory until the page closes.
'use strict';

const E = { SUCCESS: 0, ACCES: 2, BADF: 8, EXIST: 20, INVAL: 28, IO: 29, ISDIR: 31, NOENT: 44, NOSYS: 52,
  NOTDIR: 54, NOTEMPTY: 55, SPIPE: 70 };
const DIR = 3, FILE = 4;
const KEEP = ['/data/'];
const SERVED = '/data/launcher/';

let memory;
const nodes = new Map();      // path -> { dir: true } | { data: Uint8Array, size } | { blob, size }
const fds = new Map();        // fd -> { path, pos, append }
let nextFd = 4;
const dirty = new Set();
let flushTimer = 0;
const reader = new FileReaderSync();
const encoder = new TextEncoder(), decoder = new TextDecoder();

const dv = () => new DataView(memory.buffer);
const mem = () => new Uint8Array(memory.buffer);
const big = (a) => (a && a.big !== undefined) ? BigInt(a.big) : BigInt(a);

function normalize(path) {
  const out = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return '/' + out.join('/');
}
function parent(path) { return path === '/' ? '/' : normalize(path + '/..'); }
function ensureDirs(path) {
  for (let p = parent(path); ; p = parent(p)) {
    if (!nodes.has(p)) nodes.set(p, { dir: true });
    if (p === '/') break;
  }
}
function readPath(fd, ptr, len) {
  const base = fd === 3 ? '/' : (fds.get(fd) || {}).path;
  if (base === undefined) return null;
  return normalize(base + '/' + decoder.decode(mem().slice(ptr, ptr + len)));
}
// The Trainer look skins, served with the site like the logo (not kept;
// custom skins in /data/skins/custom/ are).
const SKINS = ['skins.bin', 'skin-frames.bin'];
function kept(path) { return KEEP.some(prefix => path.startsWith(prefix)) && path !== SERVED + 'logo.raw' && path !== '/data/rom.nds' && !SKINS.some(n => path === '/data/skins/' + n); }
// Kept files reach IndexedDB at most 500 ms after their first change. (The
// timer is not pushed back by later writes: a file written all the time,
// like a log, would otherwise hold back every save for ever.)
function touch(path) {
  if (!kept(path)) return;
  dirty.add(path);
  if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = 0; flush(); }, 500);
}

// --- IndexedDB -------------------------------------------------------------
function db() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('boundless-web', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore('files'); open.result.createObjectStore('rom'); };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}
async function flush() {
  if (!dirty.size) return;
  const list = [...dirty]; dirty.clear();
  const base = await db();
  const tx = base.transaction('files', 'readwrite');
  const store = tx.objectStore('files');
  for (const path of list) {
    const node = nodes.get(path);
    if (node && node.data) store.put(node.data.slice(0, node.size), path);
    else store.delete(path);
  }
  await new Promise(r => { tx.oncomplete = r; tx.onerror = r; });
  postMessage({ saved: list });
}
async function load(rom) {
  nodes.set('/', { dir: true });
  for (const d of ['/data', '/data/launcher', '/data/skins', '/tmp']) nodes.set(d, { dir: true });
  const base = await db();
  const tx = base.transaction(['files'], 'readonly');
  const store = tx.objectStore('files');
  await new Promise((resolve) => {
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const c = cursor.result;
      if (!c) return resolve();
      const data = new Uint8Array(c.value);
      ensureDirs(c.key);
      nodes.set(c.key, { data, size: data.length });
      c.continue();
    };
    cursor.onerror = () => resolve();
  });
  if (rom) nodes.set('/data/rom.nds', { blob: rom, size: rom.size });
  // The launcher's own art (the logo), from the site.
  for (const name of ['logo.raw']) {
    try {
      const r = await fetch('launcher/' + name);
      if (r.ok) { const data = new Uint8Array(await r.arrayBuffer()); nodes.set(SERVED + name, { data, size: data.length }); }
    } catch {}
  }
  // The skins for the launcher's Trainer look page (and the game's).
  await Promise.all(SKINS.map(async (name) => {
    try {
      const r = await fetch('skins/' + name);
      if (r.ok) { const data = new Uint8Array(await r.arrayBuffer()); nodes.set('/data/skins/' + name, { data, size: data.length }); }
    } catch {}
  }));
}

// --- File calls ------------------------------------------------------------
function filestat(at, path) {
  const node = nodes.get(path), d = dv();
  for (let i = 0; i < 64; i += 8) d.setBigUint64(at + i, 0n, true);
  d.setBigUint64(at + 8, BigInt(hash(path)), true);
  d.setUint8(at + 16, node.dir ? DIR : FILE);
  d.setBigUint64(at + 24, 1n, true);
  d.setBigUint64(at + 32, BigInt(node.dir ? 0 : node.size), true);
  return E.SUCCESS;
}
function hash(text) { let h = 7; for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0; return h; }
function grow(node, size) {
  if (node.data.length < size) {
    const bigger = new Uint8Array(Math.max(size, node.data.length * 2, 4096));
    bigger.set(node.data.subarray(0, node.size));
    node.data = bigger;
  }
}
function iovecs(iovs, count) {
  const d = dv(), list = [];
  for (let i = 0; i < count; i++) list.push([d.getUint32(iovs + i * 8, true), d.getUint32(iovs + i * 8 + 4, true)]);
  return list;
}
function readAt(file, iovs, count, position) {
  const node = nodes.get(file.path);
  if (!node || node.dir) return [E.ISDIR, 0];
  let total = 0, pos = position;
  for (const [ptr, len] of iovecs(iovs, count)) {
    const n = Math.max(0, Math.min(len, node.size - pos));
    if (n === 0) break;
    if (node.blob) mem().set(new Uint8Array(reader.readAsArrayBuffer(node.blob.slice(pos, pos + n))), ptr);
    else mem().set(node.data.subarray(pos, pos + n), ptr);
    pos += n; total += n;
    if (n < len) break;
  }
  return [E.SUCCESS, total];
}
function writeAt(file, iovs, count, position) {
  const node = nodes.get(file.path);
  if (!node || node.dir) return [E.ISDIR, 0];
  if (node.blob) return [E.ACCES, 0];
  let total = 0, pos = position;
  for (const [ptr, len] of iovecs(iovs, count)) {
    grow(node, pos + len);
    node.data.set(mem().subarray(ptr, ptr + len), pos);
    pos += len; total += len;
    node.size = Math.max(node.size, pos);
  }
  touch(file.path);
  return [E.SUCCESS, total];
}

const calls = {
  fd_prestat_get(fd, at) {
    if (fd !== 3) return E.BADF;
    dv().setUint8(at, 0); dv().setUint32(at + 4, 1, true); return E.SUCCESS;
  },
  fd_prestat_dir_name(fd, at, len) { if (fd !== 3) return E.BADF; mem()[at] = 47; return E.SUCCESS; },
  fd_fdstat_get(fd, at) {
    const path = fd === 3 ? '/' : fds.get(fd) && fds.get(fd).path;
    if (path === undefined) return E.BADF;
    const node = nodes.get(path), d = dv();
    d.setUint8(at, node && node.dir ? DIR : FILE);
    d.setUint16(at + 2, fd !== 3 && fds.get(fd).append ? 1 : 0, true);
    d.setBigUint64(at + 8, 0xFFFFFFFFFFFFFFFFn, true);
    d.setBigUint64(at + 16, 0xFFFFFFFFFFFFFFFFn, true);
    return E.SUCCESS;
  },
  fd_fdstat_set_flags: () => E.SUCCESS, fd_fdstat_set_rights: () => E.SUCCESS,
  fd_advise: () => E.SUCCESS, fd_allocate: () => E.SUCCESS,
  fd_sync(fd) { if (fds.has(fd)) flush(); return E.SUCCESS; },
  fd_datasync(fd) { if (fds.has(fd)) flush(); return E.SUCCESS; },
  fd_filestat_set_times: () => E.SUCCESS, path_filestat_set_times: () => E.SUCCESS,
  fd_close(fd) { if (!fds.delete(fd)) return E.BADF; return E.SUCCESS; },
  fd_filestat_get(fd, at) {
    const path = fd === 3 ? '/' : fds.get(fd) && fds.get(fd).path;
    if (path === undefined || !nodes.has(path)) return E.BADF;
    return filestat(at, path);
  },
  fd_filestat_set_size(fd, size) {
    const file = fds.get(fd); if (!file) return E.BADF;
    const node = nodes.get(file.path); if (!node || node.dir || node.blob) return E.INVAL;
    size = Number(big(size)); grow(node, size);
    if (size < node.size) node.data.fill(0, size, node.size);
    node.size = size; touch(file.path); return E.SUCCESS;
  },
  fd_read(fd, iovs, count, out) {
    const file = fds.get(fd); if (!file) return E.BADF;
    const [err, n] = readAt(file, iovs, count, file.pos);
    file.pos += n; dv().setUint32(out, n, true); return err;
  },
  fd_pread(fd, iovs, count, offset, out) {
    const file = fds.get(fd); if (!file) return E.BADF;
    const [err, n] = readAt(file, iovs, count, Number(big(offset)));
    dv().setUint32(out, n, true); return err;
  },
  fd_write(fd, iovs, count, out) {
    const file = fds.get(fd); if (!file) return E.BADF;
    if (file.append) file.pos = (nodes.get(file.path) || { size: 0 }).size;
    const [err, n] = writeAt(file, iovs, count, file.pos);
    file.pos += n; dv().setUint32(out, n, true); return err;
  },
  fd_pwrite(fd, iovs, count, offset, out) {
    const file = fds.get(fd); if (!file) return E.BADF;
    const [err, n] = writeAt(file, iovs, count, Number(big(offset)));
    dv().setUint32(out, n, true); return err;
  },
  fd_seek(fd, offset, whence, out) {
    const file = fds.get(fd); if (!file) return E.BADF;
    const node = nodes.get(file.path);
    if (node.dir) return E.ISDIR;
    let pos = Number(big(offset));
    if (whence === 1) pos += file.pos; else if (whence === 2) pos += node.size;
    if (pos < 0) return E.INVAL;
    file.pos = pos; dv().setBigUint64(out, BigInt(pos), true); return E.SUCCESS;
  },
  fd_tell(fd, out) { const file = fds.get(fd); if (!file) return E.BADF; dv().setBigUint64(out, BigInt(file.pos), true); return E.SUCCESS; },
  fd_readdir(fd, buf, len, cookie, out) {
    const path = fd === 3 ? '/' : fds.get(fd) && fds.get(fd).path;
    if (path === undefined) return E.BADF;
    const prefix = path === '/' ? '/' : path + '/';
    const names = [...nodes.keys()].filter(p => p !== path && p.startsWith(prefix) && !p.slice(prefix.length).includes('/'));
    let at = 0, index = Number(big(cookie));
    const d = dv(), m = mem();
    for (; index < names.length && at < len; index++) {
      const name = encoder.encode(names[index].slice(prefix.length));
      const entry = new Uint8Array(24 + name.length), ev = new DataView(entry.buffer);
      ev.setBigUint64(0, BigInt(index + 1), true);
      ev.setBigUint64(8, BigInt(hash(names[index])), true);
      ev.setUint32(16, name.length, true);
      ev.setUint8(20, nodes.get(names[index]).dir ? DIR : FILE);
      entry.set(name, 24);
      const n = Math.min(entry.length, len - at);
      m.set(entry.subarray(0, n), buf + at);
      at += n;
    }
    d.setUint32(out, at, true);
    return E.SUCCESS;
  },
  fd_renumber(from, to) {
    const file = fds.get(from); if (!file) return E.BADF;
    fds.set(to, file); fds.delete(from); return E.SUCCESS;
  },
  path_create_directory(fd, ptr, len) {
    const path = readPath(fd, ptr, len); if (path === null) return E.BADF;
    if (nodes.has(path)) return E.EXIST;
    if (!nodes.has(parent(path))) return E.NOENT;
    nodes.set(path, { dir: true }); return E.SUCCESS;
  },
  path_filestat_get(fd, flags, ptr, len, at) {
    const path = readPath(fd, ptr, len); if (path === null) return E.BADF;
    if (!nodes.has(path)) return E.NOENT;
    return filestat(at, path);
  },
  path_open(fd, dirflags, ptr, len, oflags, rightsBase, rightsInherit, fdflags, out) {
    const path = readPath(fd, ptr, len); if (path === null) return E.BADF;
    let node = nodes.get(path);
    if (node && (oflags & 4) && (oflags & 1)) return E.EXIST;
    if (!node) {
      if (!(oflags & 1)) return E.NOENT;
      if (!nodes.has(parent(path))) return E.NOENT;
      node = { data: new Uint8Array(0), size: 0 };
      nodes.set(path, node); touch(path);
    }
    if ((oflags & 2) && !node.dir) return E.NOTDIR;
    if (node.dir && (Number(big(rightsBase)) & 0x40) && !(oflags & 2)) { /* write on a dir */ }
    if ((oflags & 8) && !node.dir) {
      if (node.blob) return E.ACCES;
      node.size = 0; touch(path);
    }
    const handle = nextFd++;
    fds.set(handle, { path, pos: 0, append: !!(fdflags & 1) });
    dv().setUint32(out, handle, true);
    return E.SUCCESS;
  },
  path_readlink: () => E.INVAL, path_symlink: () => E.NOSYS, path_link: () => E.NOSYS,
  path_remove_directory(fd, ptr, len) {
    const path = readPath(fd, ptr, len); if (path === null) return E.BADF;
    const node = nodes.get(path); if (!node) return E.NOENT; if (!node.dir) return E.NOTDIR;
    if ([...nodes.keys()].some(p => p.startsWith(path + '/'))) return E.NOTEMPTY;
    nodes.delete(path); return E.SUCCESS;
  },
  path_unlink_file(fd, ptr, len) {
    const path = readPath(fd, ptr, len); if (path === null) return E.BADF;
    const node = nodes.get(path); if (!node) return E.NOENT; if (node.dir) return E.ISDIR;
    nodes.delete(path); touch(path); return E.SUCCESS;
  },
  path_rename(fd, ptr, len, fd2, ptr2, len2) {
    const from = readPath(fd, ptr, len), to = readPath(fd2, ptr2, len2);
    if (from === null || to === null) return E.BADF;
    const node = nodes.get(from); if (!node) return E.NOENT;
    if (!nodes.has(parent(to))) return E.NOENT;
    for (const [p, n] of [...nodes]) {
      if (p === from || p.startsWith(from + '/')) {
        nodes.delete(p);
        const moved = to + p.slice(from.length);
        nodes.set(moved, n); touch(p); touch(moved);
      }
    }
    for (const file of fds.values()) if (file.path === from) file.path = to;
    return E.SUCCESS;
  },
};

// --- Wiring ----------------------------------------------------------------
function serve(port, ctrl) {
  port.onmessage = ({ data }) => {
    let errno;
    try {
      const fn = calls[data.name];
      errno = fn ? fn(...data.args) : E.NOSYS;
    } catch (error) {
      console.error('fs', data.name, error);
      errno = E.IO;
    }
    Atomics.store(ctrl, 1, errno);
    Atomics.store(ctrl, 0, 1);
    Atomics.notify(ctrl, 0);
  };
}

onmessage = async ({ data }) => {
  if (data.init) {
    memory = data.memory;
    await load(data.rom);
    postMessage({ ready: true });
  } else if (data.thread) {
    serve(data.port, data.ctrl);
  } else if (data.flush) {
    await flush();
    postMessage({ flushed: true });
  } else if (data.put) {
    // A file the page hands over (a skin sheet the player chose).
    nodes.set(data.put, { data: new Uint8Array(data.data), size: data.data.byteLength });
    touch(data.put);
    postMessage({ put: data.put });
  } else if (data.list) {
    postMessage({ listed: [...nodes.keys()].filter(p => p.startsWith(data.list)) });
  }
};
