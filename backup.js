// Архив всех данных Орбиты (для переезда на другой сервер) и восстановление из него. Без зависимостей.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { zip } = require('./xlsx.js');

const SKIP = /^(import.*\.zip|.*\.tmp|\.running|\.planned-restart)$/;

// Все файлы из папки данных. Из старых копий Смотрителя берём только 3 последние: остальное — история, не нужна для переезда.
function collect(dir) {
  const out = [];
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? rel + '/' + e.name : e.name, a = path.join(abs, e.name);
      if (SKIP.test(e.name)) continue;
      if (e.isDirectory()) {
        if (r === 'backups') { fs.readdirSync(a).filter(f => /^state-.*\.json$/.test(f)).sort().slice(-3).forEach(f => out.push({ name: 'backups/' + f, data: fs.readFileSync(path.join(a, f)) })); continue; }
        walk(a, r);
      } else if (e.isFile()) out.push({ name: r, data: fs.readFileSync(a) });
    }
  };
  walk(dir, '');
  return out;
}

function makeArchive(dir) {
  const files = collect(dir);
  files.push({ name: 'ORBITA-ARCHIVE.json', data: JSON.stringify({ app: 'orbita-p2p', made: new Date().toISOString(), files: files.length }) });
  return zip(files);
}

// Распаковка zip (deflate/store) — только наши архивы; защита от путей вида ../
function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('это не zip-архив');
  const n = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16); const out = [];
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('архив повреждён');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString('utf8'); p += 46 + nlen + xlen + clen;
    const lnl = buf.readUInt16LE(off + 26), lxl = buf.readUInt16LE(off + 28), raw = buf.slice(off + 30 + lnl + lxl, off + 30 + lnl + lxl + csize);
    if (name.endsWith('/')) continue;
    out.push({ name, data: method === 8 ? zlib.inflateRawSync(raw) : raw });
  }
  return out;
}

function isOurs(files) { return files.some(f => f.name === 'ORBITA-ARCHIVE.json'); }

// Восстановление: старые данные не удаляются, а откладываются в папку before-restore-<время>
function restoreArchive(buf, dir) {
  const files = unzip(buf);
  if (!isOurs(files)) throw new Error('это не архив Орбиты');
  const safe = files.filter(f => f.name !== 'ORBITA-ARCHIVE.json' && !f.name.split('/').some(s => s === '..' || s === '') && !path.isAbsolute(f.name));
  const keep = path.join(dir, 'before-restore-' + new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(keep, { recursive: true });
  for (const e of fs.readdirSync(dir)) { if (e.startsWith('before-restore-') || /^import.*\.zip$/.test(e)) continue; fs.renameSync(path.join(dir, e), path.join(keep, e)); }
  for (const f of safe) { const a = path.join(dir, f.name); fs.mkdirSync(path.dirname(a), { recursive: true }); fs.writeFileSync(a, f.data); }
  return { files: safe.length, keep };
}

module.exports = { makeArchive, restoreArchive, unzip };
