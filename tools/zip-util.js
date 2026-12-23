'use strict';

/*
 * Minimal, dependency-free ZIP helpers used by the cross-platform macOS build.
 *
 * Why this exists: the Electron macOS zip contains Unix symlinks and mode bits.
 * Extracting it on Windows with PowerShell/Expand-Archive or bsdtar loses those,
 * and creating real symlinks on Windows needs extra privileges. Instead we:
 *   - extract regular files ourselves and keep the original entry metadata
 *     (Unix mode, symlink target) from the central directory,
 *   - materialize directory links as Windows junctions / file links as hardlinks
 *     only temporarily for signing,
 *   - build the distributable zip from the recorded metadata (real symlink
 *     entries + 0755/0644 modes), so macOS sees a normal Electron bundle.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ------------------------------- CRC-32 ---------------------------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ----------------------------- ZIP reading ------------------------------- */

function readCentralDirectory(zipPath) {
  const fd = fs.openSync(zipPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 65557 + 20);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a ZIP file (end of central directory not found): ' + zipPath);
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);

    // ZIP64 support (not needed for the Electron zip today, but cheap to handle).
    if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      for (let i = eocd - 20; i >= 0; i--) {
        if (tail.readUInt32LE(i) === 0x07064b50) {
          const z64Off = Number(tail.readBigUInt64LE(i + 8));
          const z64 = Buffer.alloc(56);
          fs.readSync(fd, z64, 0, 56, z64Off);
          if (z64.readUInt32LE(0) !== 0x06064b50) throw new Error('Invalid ZIP64 record');
          count = Number(z64.readBigUInt64LE(32));
          cdSize = Number(z64.readBigUInt64LE(40));
          cdOffset = Number(z64.readBigUInt64LE(48));
          break;
        }
      }
    }

    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOffset);
    const entries = [];
    let off = 0;
    for (let i = 0; i < count; i++) {
      if (cd.readUInt32LE(off) !== 0x02014b50) throw new Error('Invalid central directory entry at ' + off);
      const madeBy = cd.readUInt16LE(off + 4);
      const flags = cd.readUInt16LE(off + 8);
      const method = cd.readUInt16LE(off + 10);
      const dosTime = cd.readUInt16LE(off + 12);
      const dosDate = cd.readUInt16LE(off + 14);
      const crc = cd.readUInt32LE(off + 16);
      let compressedSize = cd.readUInt32LE(off + 20);
      let uncompressedSize = cd.readUInt32LE(off + 24);
      const nameLen = cd.readUInt16LE(off + 28);
      const extraLen = cd.readUInt16LE(off + 30);
      const commentLen = cd.readUInt16LE(off + 32);
      const externalAttr = cd.readUInt32LE(off + 38);
      let localOffset = cd.readUInt32LE(off + 42);
      const name = cd.slice(off + 46, off + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1');
      // ZIP64 extra field
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
        let e = off + 46 + nameLen;
        const end = e + extraLen;
        while (e + 4 <= end) {
          const id = cd.readUInt16LE(e);
          const len = cd.readUInt16LE(e + 2);
          if (id === 0x0001) {
            let p = e + 4;
            if (uncompressedSize === 0xffffffff) { uncompressedSize = Number(cd.readBigUInt64LE(p)); p += 8; }
            if (compressedSize === 0xffffffff) { compressedSize = Number(cd.readBigUInt64LE(p)); p += 8; }
            if (localOffset === 0xffffffff) { localOffset = Number(cd.readBigUInt64LE(p)); p += 8; }
          }
          e += 4 + len;
        }
      }
      const unixMode = madeBy >> 8 === 3 ? (externalAttr >>> 16) : 0;
      const isDir = name.endsWith('/') || ((unixMode & 0xf000) === 0x4000);
      const isSymlink = (unixMode & 0xf000) === 0xa000;
      entries.push({ name, method, flags, dosTime, dosDate, crc, compressedSize, uncompressedSize, localOffset, mode: unixMode, externalAttr, isDir, isSymlink });
      off += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

function readEntryData(zipPath, entry) {
  const fd = fs.openSync(zipPath, 'r');
  try {
    const lh = Buffer.alloc(30);
    fs.readSync(fd, lh, 0, 30, entry.localOffset);
    if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error('Invalid local header for ' + entry.name);
    const nameLen = lh.readUInt16LE(26);
    const extraLen = lh.readUInt16LE(28);
    const dataOff = entry.localOffset + 30 + nameLen + extraLen;
    const comp = Buffer.alloc(entry.compressedSize);
    fs.readSync(fd, comp, 0, entry.compressedSize, dataOff);
    let out;
    if (entry.method === 0) out = comp;
    else if (entry.method === 8) out = zlib.inflateRawSync(comp);
    else throw new Error('Unsupported ZIP compression method ' + entry.method + ' for ' + entry.name);
    if (entry.crc && crc32(out) !== entry.crc) throw new Error('CRC mismatch for ' + entry.name);
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

function safeEntryPath(destDir, name) {
  const norm = String(name).replace(/\\/g, '/');
  if (!norm || norm.startsWith('/') || /^[a-zA-Z]:/.test(norm) || norm.split('/').includes('..')) {
    throw new Error('Unsafe ZIP entry path: ' + name);
  }
  const out = path.resolve(destDir, ...norm.split('/').filter(Boolean));
  const root = path.resolve(destDir);
  if (out !== root && !out.startsWith(root + path.sep)) throw new Error('Unsafe ZIP entry path: ' + name);
  return out;
}

/*
 * Extracts a zip to destDir.
 * Symlinks are NOT created; they are returned in the result list with their
 * target so the caller can materialize/sign them or re-pack them as symlinks.
 * Each returned entry: { name, rel, mode, isDir, isSymlink, linkTarget, size }
 */
function extractZip(zipPath, destDir, opts) {
  opts = opts || {};
  const entries = readCentralDirectory(zipPath);
  fs.mkdirSync(destDir, { recursive: true });
  const out = [];
  for (const e of entries) {
    const target = safeEntryPath(destDir, e.name);
    const rel = e.name.replace(/\\/g, '/').replace(/\/+$/, '');
    if (e.isDir) {
      if (!opts.skipDirs) fs.mkdirSync(target, { recursive: true });
      out.push({ name: e.name, rel, mode: e.mode, isDir: true, isSymlink: false, size: 0 });
      continue;
    }
    if (e.isSymlink) {
      const linkTarget = readEntryData(zipPath, e).toString('utf8');
      out.push({ name: e.name, rel, mode: e.mode, isDir: false, isSymlink: true, linkTarget, size: 0 });
      continue;
    }
    if (opts.skip) continue;
    const data = readEntryData(zipPath, e);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    out.push({ name: e.name, rel, mode: e.mode, isDir: false, isSymlink: false, size: data.length });
  }
  return out;
}

/* ----------------------------- ZIP writing ------------------------------- */

function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  const dosTime = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31);
  const dosDate = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { dosTime, dosDate };
}

function compressBuffer(data) {
  if (!data || data.length < 64) return { method: 0, body: data || Buffer.alloc(0) };
  const deflated = zlib.deflateRawSync(data, { level: 6 });
  if (deflated.length >= data.length) return { method: 0, body: data };
  return { method: 8, body: deflated };
}

/*
 * Writes a ZIP with Unix mode bits and symlinks.
 * items: array of:
 *   { name, type: 'dir'|'file'|'symlink', mode (full st_mode incl. S_IF*), date?,
 *     data?: Buffer (file), filePath?: string (file), target?: string (symlink) }
 * Directory names get a trailing slash automatically.
 */
function writeZip(zipPath, items, opts) {
  opts = opts || {};
  const fixedDate = opts.date || new Date();
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  const fd = fs.openSync(zipPath, 'w');
  let offset = 0;
  const central = [];
  try {
    for (const raw of items) {
      const type = raw.type || 'file';
      let name = String(raw.name).replace(/\\/g, '/');
      let mode;
      let data;
      let method = 0;
      let body;
      if (type === 'dir') {
        if (!name.endsWith('/')) name += '/';
        mode = (0o040000 | ((raw.mode || 0o755) & 0o7777));
        data = Buffer.alloc(0);
        body = data;
      } else if (type === 'symlink') {
        mode = (0o120000 | ((raw.mode || 0o777) & 0o7777));
        data = Buffer.from(String(raw.target || ''), 'utf8');
        body = data;
      } else {
        mode = (0o100000 | ((raw.mode == null ? 0o644 : raw.mode) & 0o7777));
        data = raw.data != null ? raw.data : fs.readFileSync(raw.filePath);
        const c = compressBuffer(data);
        method = c.method;
        body = c.body;
      }
      const crc = crc32(data);
      const { dosTime, dosDate } = dosDateTime(raw.date || fixedDate);
      const nameBuf = Buffer.from(name, 'utf8');
      const flags = 0x0800; // UTF-8 names
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(dosTime, 10);
      local.writeUInt16LE(dosDate, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      fs.writeSync(fd, local);
      fs.writeSync(fd, nameBuf);
      if (body.length) fs.writeSync(fd, body);
      const externalAttr = ((mode << 16) >>> 0) | (type === 'dir' ? 0x10 : 0);
      central.push({ nameBuf, flags, method, dosTime, dosDate, crc, csize: body.length, usize: data.length, externalAttr, offset, type });
      offset += 30 + nameBuf.length + body.length;
    }

    const cdStart = offset;
    for (const c of central) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, spec 2.0
      h.writeUInt16LE(20, 6);
      h.writeUInt16LE(c.flags, 8);
      h.writeUInt16LE(c.method, 10);
      h.writeUInt16LE(c.dosTime, 12);
      h.writeUInt16LE(c.dosDate, 14);
      h.writeUInt32LE(c.crc, 16);
      h.writeUInt32LE(c.csize, 20);
      h.writeUInt32LE(c.usize, 24);
      h.writeUInt16LE(c.nameBuf.length, 28);
      h.writeUInt16LE(0, 30); // extra
      h.writeUInt16LE(0, 32); // comment
      h.writeUInt16LE(0, 34); // disk
      h.writeUInt16LE(0, 36); // internal attrs
      h.writeUInt32LE(c.externalAttr >>> 0, 38);
      h.writeUInt32LE(c.offset, 42);
      fs.writeSync(fd, h);
      fs.writeSync(fd, c.nameBuf);
      offset += 46 + c.nameBuf.length;
    }
    const cdSize = offset - cdStart;
    if (central.length > 0xffff || cdStart > 0xffffffff) throw new Error('ZIP too large for non-ZIP64 writer');
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(central.length, 8);
    eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdStart, 16);
    eocd.writeUInt16LE(0, 20);
    fs.writeSync(fd, eocd);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { crc32, readCentralDirectory, readEntryData, extractZip, writeZip };
