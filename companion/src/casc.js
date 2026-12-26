// Reading the player's own game data files: from a folder on their disk to the bytes of one named
// file inside the install's archives. The same walk the game client does, in its order:
//
//   1. the Build Configuration the launcher cached in <install>/Data/config/<a>/<b>/<hash>. Plain
//      text, and it names the two things nothing else on disk tells you: the root file's CKey and
//      the encoding file's CKey and EKey.
//   2. the encoding file, which maps a content key (CKey) to the encrypted key (EKey) that the
//      archive indexes are filed under.
//   3. the root file's manifest (MFST), which maps a FileDataID to its CKeys, with the flags that
//      say which of them is the copy for this locale.
//   4. the .idx shards, which map an EKey to an archive and an offset within it.
//   5. the archive entry itself: a 30-byte header and then a BLTE container of frames, each frame
//      stored raw ('N'), deflated ('Z'), or encrypted ('E').
//
// Nothing reaches the network, nothing is written to the game's folder, and the only keys used are
// the ones the install already holds (see hotfix.js): an encrypted frame is opened with a candidate
// key only after that key has proven itself by inflating to exactly the length the frame says it
// should. A wrong key therefore cannot produce data, let alone wrong data.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { salsa20, cascNonce, parseEncryptedChunk } from './salsa20.js';
import { hashFileName } from './hash64.js';

// The distance from the offset an .idx shard stores to the entry's own bytes. Proven on this
// install: container starts sit exactly here.
const ENTRY_HEADER = 30;
// The biggest single file this reads: not the item table but the install's encoding file, which
// holds every ckey and ekey and cannot be read page by page. Far above this is not a file this
// code has seen; allocating it would be the app's problem.
const MAX_ENTRY_BYTES = 512 * 1048576;

// --- the build configuration the launcher cached -------------------------------------------------

// Every Build Configuration the launcher left behind, newest build first. The folder holds more
// than one after a patch and the older ones describe files the client no longer has.
export function buildConfigs(dataDir) {
  const root = path.join(dataDir, 'config');
  const out = [];
  for (const a of dirs(root)) {
    for (const b of dirs(a)) {
      for (const one of files(b)) {
        let text;
        try { text = fs.readFileSync(one, 'utf8'); } catch { continue; }
        if (!text.startsWith('# Build Configuration')) continue;
        const build = Number(/^build-name = \w+-(\d+)/m.exec(text)?.[1] ?? 0);
        const keys = configValues(text);
        if (!keys.root || !keys.encoding) continue;
        out.push({ file: one, build, buildName: /^build-name = (.*)$/m.exec(text)?.[1] ?? '', root: keys.root, encoding: keys.encoding });
      }
    }
  }
  return out.sort((x, y) => y.build - x.build);
}

// The two lines this app reads, as { ckey, ekey }. An `.ekey`-less line means the file is stored
// unencrypted; both lines this wants have one.
function configValues(text) {
  const one = (name) => {
    const m = new RegExp(`^${name} = ([0-9a-f]{32})(?: ([0-9a-f]{32}))?$`, 'mi').exec(text);
    return m ? { ckey: m[1].toLowerCase(), ekey: m[2] ? m[2].toLowerCase() : null } : null;
  };
  return { root: one('root'), encoding: one('encoding') };
}

const dirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(p, d.name)); } catch { return []; } };
const files = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(p, f.name)); } catch { return []; } };

// "Did the install's build change" for a few stats and no reads: the newest build configuration's
// stamp; its contents are only worth reading once this says something moved.
export function cacheStamp(dataDir) {
  if (!dataDir) return 'none';
  let newest = null;
  for (const a of dirs(path.join(dataDir, 'config'))) {
    for (const b of dirs(a)) {
      for (const one of files(b)) {
        let s;
        try { s = fs.statSync(one); } catch { continue; }
        if (!newest || s.mtimeMs > newest) newest = Math.round(s.mtimeMs);
      }
    }
  }
  return newest === null ? 'none' : String(newest);
}

// --- the encoding file: ckey to ekey -------------------------------------------------------------

// An encoding-file ckey page index entry is the page's first key plus the page's MD5; pages are
// sorted by that key, so binary search finds the only page that can hold a key — no two-million-entry map.
export class Encoding {
  constructor(buffer) {
    if (buffer.length < 22 || buffer.toString('latin1', 0, 2) !== 'EN') throw new Error('not an encoding file');
    this.buffer = buffer;
    this.ckeySize = buffer.readUInt8(3);
    this.ekeySize = buffer.readUInt8(4);
    this.ckeyPageKB = buffer.readUInt16BE(5);
    this.ekeyPageKB = buffer.readUInt16BE(7);
    this.ckeyPages = buffer.readUInt32BE(9);
    this.ekeyPages = buffer.readUInt32BE(13);
    const specSize = buffer.readUInt32BE(18);
    this.ckeyIndexAt = 22 + specSize;
    this.ckeyIndexEntry = this.ckeySize + 16;
    this.ckeyDataAt = this.ckeyIndexAt + this.ckeyIndexEntry * this.ckeyPages;
    this.ckeyPageSize = this.ckeyPageKB * 1024;
    this.ekeyIndexAt = this.ckeyDataAt + this.ckeyPageSize * this.ckeyPages;
    this.ekeyIndexEntry = this.ekeySize + 16;
    this.ekeyDataAt = this.ekeyIndexAt + this.ekeyIndexEntry * this.ekeyPages;
    this.ekeyPageSize = this.ekeyPageKB * 1024;
  }

  static page(buffer, indexAt, entry, count, keySize, key) {
    let lo = 0, hi = count - 1, best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (buffer.toString('hex', indexAt + mid * entry, indexAt + mid * entry + keySize) <= key) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return best;
  }

  // ckey -> { fileSize, ekeys }
  lookupCkey(ckey) {
    const page = Encoding.page(this.buffer, this.ckeyIndexAt, this.ckeyIndexEntry, this.ckeyPages, this.ckeySize, ckey);
    let p = this.ckeyDataAt + page * this.ckeyPageSize;
    const end = Math.min(p + this.ckeyPageSize, this.buffer.length);
    while (p + 6 + this.ckeySize <= end) {
      const keyCount = this.buffer[p]; p += 1;
      if (keyCount === 0) break;
      const fileSize = this.buffer.readUIntBE(p, 5); p += 5;
      const one = this.buffer.toString('hex', p, p + this.ckeySize); p += this.ckeySize;
      const ekeys = [];
      for (let i = 0; i < keyCount && p + this.ekeySize <= end; i++, p += this.ekeySize) ekeys.push(this.buffer.toString('hex', p, p + this.ekeySize));
      if (one === ckey) return { fileSize, ekeys };
    }
    return null;
  }
}

// --- the archive indexes: ekey to a place in a pack ----------------------------------------------

// Every archive folder of the install with the packs it reads from. `Data/data` is the game,
// `Data/ecache` the client's encrypted cache, `Data/wowf` this fork's extra content. Shard shapes
// differ and all three must be understood: `data`/`ecache` store a 9-byte key prefix, 5-byte
// locations, 4-byte sizes; `wowf` stores the full 16-byte key, 8-byte locations and sizes, and has
// no packs of its own, reading from `data`.
function cascDirs(dataDir) {
  const out = [];
  for (const name of ['data', 'ecache', 'wowf']) {
    const full = path.join(dataDir, name);
    let entries;
    try { entries = fs.readdirSync(full); } catch { continue; }
    const packs = entries.filter((f) => /^data\.\d+$/.test(f)).sort();
    // The shard names are hex, not decimal: `0a00000033.idx` is one of the sixteen.
    const shards = entries.filter((f) => /\.idx$/i.test(f)).sort();
    if (shards.length) out.push({ name, full, packs, shards });
  }
  const main = out.find((d) => d.name === 'data');
  return { out, main };
}

// Where an EKey's bytes live. Shards are walked, not indexed in memory: this runs a handful of
// times per rebuild, and a map of over a million records for four lookups costs hundreds of MB.
export function locationsFor(dataDir, ekey) {
  const { out, main } = cascDirs(dataDir);
  if (!out.length) return { error: 'no archive folders in this install', found: [] };
  const found = [];
  for (const dir of out) {
    for (const shard of dir.shards) {
      let b;
      try { b = fs.readFileSync(path.join(dir.full, shard)); } catch { continue; }
      if (b.length < 0x28) continue;
      const spec = { size: b[12], offset: b[13], key: b[14], bits: b[15] };
      if (spec.key !== 9 && spec.key !== 16) continue;
      const stride = spec.key + spec.offset + spec.size;
      for (let i = 0x28; i + stride <= b.length; i += stride) {
        const key = b.toString('hex', i, i + spec.key);
        // A short key in the shard is a prefix; full keys are unique across shards, so every
        // prefix match is a candidate until one reads as a file.
        if (key !== ekey && !(spec.key < 16 && ekey.startsWith(key))) continue;
        // The stored location is big-endian: the low `bits` bits are the offset inside the pack,
        // the rest the archive number. 64-bit arithmetic throughout — an int32 shift corrupts the
        // archive number and lands on a different pack without complaining.
        const raw = b.readBigUInt64BE(i + spec.key) >> BigInt((8 - spec.offset) * 8);
        const offset = Number(raw & BigInt((1 << spec.bits) - 1));
        const archive = Number((raw >> BigInt(spec.bits)) & BigInt((1 << (spec.offset * 8 - spec.bits)) - 1));
        const size = spec.size === 8 ? Number(b.readBigUInt64LE(i + spec.key + spec.offset)) : b.readUInt32LE(i + spec.key + spec.offset);
        const packs = dir.packs.length ? dir.packs : main?.packs ?? [];
        const from = dir.packs.length ? dir.full : main?.full ?? dir.full;
        const pack = packs[archive] ?? null;
        if (pack) found.push({ dir: dir.name, shard, offset, size, packFile: path.join(from, pack) });
      }
    }
  }
  return { found };
}

// --- a BLTE container: the frames of one entry ---------------------------------------------------

function containerInfo(read, at) {
  const head = read(at, 12);
  if (!head || head.toString('latin1', 0, 4) !== 'BLTE') throw new Error(`no BLTE at ${at}`);
  const headerSize = head.readUInt32BE(4);
  const frames = (head[9] << 16) | (head[10] << 8) | head[11];
  if (headerSize !== 12 + 24 * frames) throw new Error(`BLTE headerSize ${headerSize} does not match ${frames} frames`);
  const spans = read(at + 12, frames * 24);
  let compressed = 0, decompressed = 0;
  for (let i = 0; i < frames; i++) { compressed += spans.readUInt32BE(i * 24); decompressed += spans.readUInt32BE(i * 24 + 4); }
  return { headerSize, frames, compressed, decompressed, spans };
}

// One frame, opened. `want` is what the container says the frame must decompress to — how an
// encrypted frame's key is checked without being told what it is: the right key inflates to
// exactly that length. Unopened frames are reported, not skipped in silence. `keys` is the
// caller's keyName -> key map, filled in as pairs are proven.
function openFrame(raw, mode, want, index, candidates, keys) {
  if (mode === 'N') return raw.length === want + 1 ? raw.subarray(1) : null;
  if (mode === 'Z') {
    try { const p = zlib.inflateSync(raw.subarray(1)); return p.length === want ? p : null; } catch { return null; }
  }
  if (mode !== 'E') return null;
  let frame;
  try { frame = parseEncryptedChunk(raw.subarray(1)); } catch { return null; }
  if (frame.cipher !== 'S') return null;
  // A frame names the key it wants and one key serves many frames, so a pairing learned earlier is
  // tried first: after the first hit the search is one attempt.
  const known = keys.get(frame.keyName);
  for (const key of known ? [known, ...candidates] : candidates) {
    const inner = salsa20(key, cascNonce(frame.iv, index), 0, frame.data);
    const innerMode = String.fromCharCode(inner[0]);
    if (innerMode === 'Z') {
      try { const p = zlib.inflateSync(inner.subarray(1)); if (p.length === want) { keys.set(frame.keyName, key); return p; } } catch { /* not this key */ }
    } else if (innerMode === 'N' && inner.length - 1 === want) { keys.set(frame.keyName, key); return inner.subarray(1); }
  }
  return null;
}

// The bytes of one entry, with holes left where a frame could not be opened: offsets keep their
// meaning in the real file, so a partial read loses named rows rather than shifting them — fewer
// names, not wrong names.
export function readEntry(dataDir, ekey, candidates = [], { maxSize = MAX_ENTRY_BYTES } = {}) {
  const { found, error } = locationsFor(dataDir, ekey);
  if (error) return { error, buffer: null };
  if (!found.length) return { error: 'not in any archive index', buffer: null };
  const reasons = [];
  for (const loc of found) {
    const where = `${loc.dir}/${path.basename(loc.packFile)}@${loc.offset}`;
    let fd;
    try { fd = fs.openSync(loc.packFile, 'r'); } catch (e) { reasons.push(`${where}: ${e.code ?? e.message}`); continue; }
    try {
      const read = (at, bytes) => {
        if (bytes > maxSize) throw new RangeError(`container of ${bytes} bytes is not a game table`);
        const b = Buffer.alloc(bytes);
        if (fs.readSync(fd, b, 0, bytes, loc.offset + ENTRY_HEADER + at) !== bytes) throw new Error('short read');
        return b;
      };
      // Every index record whose key prefix matched is tried; one that does not read as a
      // container is passed over — a 9-byte prefix is shared, and only one record is this file.
      const info = containerInfo(read, 0);
      if (info.headerSize + info.compressed > maxSize) throw new RangeError(`container of ${info.headerSize + info.compressed} bytes is not a game table`);
      const buffer = Buffer.alloc(info.decompressed);
      const holes = [];
      const keyNames = new Set();
      const keys = new Map();
      let opened = 0, at = 0, dOff = 0;
      for (let i = 0; i < info.frames; i++) {
        const size = info.spans.readUInt32BE(i * 24);
        const want = info.spans.readUInt32BE(i * 24 + 4);
        // One frame at a time rather than the whole entry: the encoding file's frames are tens of
        // megabytes each, and holding compressed beside decompressed doubles an already-maximal peak.
        const frame = read(info.headerSize + at, size);
        at += size;
        const mode = String.fromCharCode(frame[0] ?? 0);
        if (mode === 'E') { try { keyNames.add(parseEncryptedChunk(frame.subarray(1)).keyName); } catch { /* counted as a hole below */ } }
        const part = openFrame(frame, mode, want, i, candidates, keys);
        if (part) { part.copy(buffer, dOff); opened++; } else holes.push({ frame: i, at: dOff, want, mode });
        dOff += want;
      }
      const missing = [...keyNames].filter((one) => !keys.has(one));
      return {
        buffer, frames: info.frames, opened, holes, keyNames: [...keyNames], missing,
        compressed: info.compressed, decompressed: info.decompressed, from: path.basename(loc.packFile), offset: loc.offset,
      };
    } catch (e) {
      reasons.push(`${where}: ${e.message}`);
    } finally {
      fs.closeSync(fd);
    }
  }
  return { error: `none of the ${found.length} index records for this key read as a file (${reasons.join('; ') || 'none of their archives could be opened'})`, buffer: null };
}

// --- the root manifest: FileDataID to ckeys ------------------------------------------------------

// A manifest block that stores no name hashes. (The other candidate bit, 0x20000000, breaks the
// walk at block 1 — which is how this value was pinned down.)
const MFST_NO_NAME_HASH = 0x10000000;

// Walks the blocks and nothing else: name hashes are only recorded by offset, never copied. The
// walk is the verification — it must land exactly on the end of the file with the record counts
// the header promises, or the manifest is not trusted.
export function parseMfst(buffer) {
  if (buffer.length < 20 || buffer.readUInt32LE(0) !== 0x4d465354) throw new Error('not a file manifest');
  const headerSize = buffer.readUInt32LE(4);
  const version = buffer.readUInt32LE(8);
  const totalFiles = buffer.readUInt32LE(12);
  const namedFiles = buffer.readUInt32LE(16);
  const blocks = [];
  let p = headerSize, records = 0;
  while (p + 4 <= buffer.length) {
    const numRecords = buffer.readUInt32LE(p);
    let localeFlags, contentFlags;
    if (version >= 2) {
      localeFlags = buffer.readUInt32LE(p + 4);
      contentFlags = (buffer.readUInt32LE(p + 8) | buffer.readUInt32LE(p + 12) | (buffer.readUInt8(p + 16) << 17)) >>> 0;
      p += 17;
    } else {
      contentFlags = buffer.readUInt32LE(p + 4) >>> 0;
      localeFlags = buffer.readUInt32LE(p + 8);
      p += 12;
    }
    const idsAt = p, ckeysAt = p + 4 * numRecords;
    p = ckeysAt + 16 * numRecords;
    const named = !(contentFlags & MFST_NO_NAME_HASH);
    const namesAt = named ? p : null;
    if (named) p += 8 * numRecords;
    // The block's own id range, in one pass, so a lookup skips every block that cannot hold the
    // id it wants.
    let first = null, last = null, id = -1;
    for (let i = 0; i < numRecords; i++) {
      id += buffer.readUInt32LE(idsAt + i * 4) + 1;
      if (i === 0) first = id;
      last = id;
    }
    blocks.push({ index: blocks.length, numRecords, localeFlags, contentFlags, idsAt, ckeysAt, namesAt, first, last });
    records += numRecords;
  }
  return {
    headerSize, version, totalFiles, namedFiles, blocks, records, endAt: p,
    complete: p === buffer.length && records === totalFiles,
  };
}

// Every manifest entry for one FileDataID: usually several copies of the same table, one per
// locale, told apart by their blocks' locale flags. FileDataIDs are delta encoded inside a block:
// id(i) = id(i-1) + delta + 1, counting from -1.
export function entriesForId(mfst, buffer, wanted) {
  const out = [];
  for (const block of mfst.blocks) {
    if (wanted < block.first || wanted > block.last) continue;
    let id = -1;
    for (let i = 0; i < block.numRecords; i++) {
      id += buffer.readUInt32LE(block.idsAt + i * 4) + 1;
      if (id !== wanted) continue;
      out.push({
        block: block.index, localeFlags: block.localeFlags, contentFlags: block.contentFlags,
        ckey: buffer.toString('hex', block.ckeysAt + i * 16, block.ckeysAt + i * 16 + 16),
      });
    }
  }
  return out;
}

// The FileDataIDs a name hashes to, by walking the manifest's own name-hash slots (the install's
// listfile, off its own disk). Walked rather than indexed, like entriesForId; deduped, in manifest
// order. An empty list (nobody hashed that name, or blocks all carry MFST_NO_NAME_HASH) is the
// signal to fall back to a pinned id, not an error.
export function fileDataIdsForName(mfst, buffer, name) {
  const wanted = BigInt(`0x${hashFileName(name)}`);
  const out = [];
  const seen = new Set();
  for (const block of mfst.blocks) {
    if (block.namesAt === null) continue;
    let id = -1;
    for (let i = 0; i < block.numRecords; i++) {
      id += buffer.readUInt32LE(block.idsAt + i * 4) + 1;
      // The manifest stores the hash itself, little-endian, so a hash slot read as a number
      // compares directly against hashFileName's value.
      if (buffer.readBigUInt64LE(block.namesAt + i * 8) !== wanted) continue;
      if (!seen.has(id)) { seen.add(id); out.push(id); }
    }
  }
  return out;
}

// --- the chain: this folder to the bytes of a file -----------------------------------------------

// Parses Battle.net's `.build.info` next to `Data/` (pipe-delimited table)
// to find the active Build Key for a specific flavor folder (`_forever_`,
// `_classic_`, `_retail_`, etc.) when multiple WoW flavors share one `Data/`.
const FLAVOR_PRODUCTS = {
  _forever_: ['wow_forever', 'wow_classic_forever', 'forever'],
  _classic_era_: ['wow_classic_era'],
  _classic_: ['wow_classic'],
  _retail_: ['wow'],
};

function buildKeyFromBuildInfo(dataDir, wowDir) {
  if (!dataDir || !wowDir) return null;
  const infoFile = path.join(path.dirname(dataDir), '.build.info');
  let text;
  try { text = fs.readFileSync(infoFile, 'utf8'); } catch { return null; }
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return null;
  const cols = lines[0].split('|').map((c) => c.split('!')[0].trim().toLowerCase());
  const iProduct = cols.indexOf('product');
  const iKey = cols.indexOf('build key');
  const iActive = cols.indexOf('active');
  if (iProduct < 0 || iKey < 0) return null;

  const flavor = path.basename(path.resolve(wowDir)).toLowerCase();
  const wanted = FLAVOR_PRODUCTS[flavor] || [flavor.replace(/^_+|_+$/g, '')];
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split('|');
    const product = (parts[iProduct] || '').trim().toLowerCase();
    const key = (parts[iKey] || '').trim().toLowerCase();
    const active = iActive >= 0 ? (parts[iActive] || '').trim() === '1' : true;
    if (product && key) rows.push({ product, key, active });
  }
  for (const w of wanted) {
    const hit = rows.find((r) => r.active && r.product === w) || rows.find((r) => r.product === w);
    if (hit) return hit.key;
  }
  return null;
}

// Selects the build configuration for this install: prefers `.build.info`
// matching the flavor folder, then an explicit `preferredBuild` (e.g. from the
// flavor's own DBCache.bin header), then the newest build config on disk.
export function selectBuildConfig(dataDir, { wowDir = null, preferredBuild = 0 } = {}) {
  const configs = buildConfigs(dataDir);
  if (!configs.length) return null;
  const infoKey = buildKeyFromBuildInfo(dataDir, wowDir);
  if (infoKey) {
    const byKey = configs.find((c) => path.basename(c.file).toLowerCase() === infoKey);
    if (byKey) return byKey;
  }
  const want = Number(preferredBuild) || 0;
  if (want > 0) {
    const byBuild = configs.find((c) => c.build === want);
    if (byBuild) return byBuild;
  }
  return configs[0];
}

// The install's data folder, seen from its flavour folder: archives live next to the flavour
// folder, not inside it, but that is a layout not a rule — walk up until a folder has build
// configurations in it and take that as the install.
const dataDirCache = new Map();
export function gameDataDir(wowDir) {
  if (!wowDir) return null;
  const resolved = path.resolve(wowDir);
  const cached = dataDirCache.get(resolved);
  if (cached && cacheStamp(cached.data) === cached.stamp) return cached.data;
  for (let d = resolved, i = 0; i < 4; i++) {
    const data = path.join(d, 'Data');
    const stamp = cacheStamp(data);
    if (stamp !== 'none' && buildConfigs(data).length) {
      dataDirCache.set(resolved, { data, stamp });
      return data;
    }
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  dataDirCache.delete(resolved);
  return null;
}

// Locale bitmask values used in the root manifest (CascLib / WoW LocaleFlags).
export const LOCALE_ENUS = 0x2;
export const LOCALE_FLAGS = {
  enUS: 0x2, enGB: 0x2,
  koKR: 0x4,
  frFR: 0x10,
  deDE: 0x20,
  zhCN: 0x40,
  esES: 0x80,
  zhTW: 0x100,
  esMX: 0x1000,
  ruRU: 0x2000,
  ptBR: 0x4000,
  itIT: 0x8000,
};

export function localeFlagFor(locale) {
  if (!locale) return LOCALE_ENUS;
  const direct = LOCALE_FLAGS[locale];
  if (direct) return direct;
  const lower = String(locale).toLowerCase();
  for (const [k, v] of Object.entries(LOCALE_FLAGS)) {
    if (k.toLowerCase() === lower) return v;
  }
  return LOCALE_ENUS;
}

// The chain, opened: build configuration -> encoding -> root manifest, ready for a FileDataID.
// Returns `{ error }` rather than throwing: "this install cannot be read" is an answer the app has
// to say out loud, and every step fails in its own way.
export function openInstall(dataDir, { keys = [], localeFlag = LOCALE_ENUS, locale = null, wowDir = null, preferredBuild = 0 } = {}) {
  const wantedLocale = locale ? localeFlagFor(locale) : localeFlag;
  if (!dataDir) return { error: 'no game data folder: this does not look like a WoW Forever install' };
  const config = selectBuildConfig(dataDir, { wowDir, preferredBuild });
  if (!config) return { error: `no build configuration under ${path.join(dataDir, 'config')}` };

  const encodingRead = readEntry(dataDir, config.encoding.ekey, keys);
  if (!encodingRead.buffer) return { error: `cannot read the encoding file: ${encodingRead.error}` };
  let encoding;
  try { encoding = new Encoding(encodingRead.buffer); } catch (e) { return { error: `the encoding file is not one: ${e.message}` }; }

  const root = encoding.lookupCkey(config.root.ckey);
  if (!root?.ekeys.length) return { error: 'the encoding file has no entry for the root file the build configuration names' };
  const manifestRead = readEntry(dataDir, root.ekeys[0], keys);
  if (!manifestRead.buffer) return { error: `cannot read the root file: ${manifestRead.error}` };
  let mfst;
  try { mfst = parseMfst(manifestRead.buffer); } catch (e) { return { error: `the root file is not a manifest: ${e.message}` }; }
  // The walk landing on the end with the promised record count is the only proof the manifest was
  // understood; half a manifest would answer "this file does not exist" for files that do, so an
  // incomplete one is never used.
  if (!mfst.complete) {
    return { error: `the manifest walk found ${mfst.records} of ${mfst.totalFiles} files and ended at byte ${mfst.endAt ?? '?'} of ${manifestRead.buffer.length}` };
  }

  const { buffer } = manifestRead;
  return {
    dataDir,
    build: config.build,
    buildName: config.buildName,
    frames: { encoding: encodingRead.frames, manifest: manifestRead.frames },
    entries: (id) => entriesForId(mfst, buffer, id),

    // The FileDataIDs the manifest's name hashes give for a client path, either case, either
    // slash. `[]` means the install says nothing about the name: an answer, not a failure.
    discover: (name) => fileDataIdsForName(mfst, buffer, name),

    // The bytes of the file behind one FileDataID, preferring this locale's copy
    // (then enUS, then any other locale). Missing or unopenable: an error with
    // the reason; partly opened: returned with its holes listed.
    file(id, { label = `FileDataID ${id}` } = {}) {
      const all = entriesForId(mfst, buffer, id);
      if (!all.length) return { error: `${label} is not in this install's manifest` };
      const mine = all.filter((one) => one.localeFlags & wantedLocale);
      const en = !mine.length && wantedLocale !== LOCALE_ENUS ? all.filter((one) => one.localeFlags & LOCALE_ENUS) : [];
      const errors = [];
      for (const entry of (mine.length ? mine : en.length ? en : all)) {
        const ckey = encoding.lookupCkey(entry.ckey);
        if (!ckey?.ekeys.length) { errors.push(`${entry.ckey}: no encrypted key for it`); continue; }
        const read = readEntry(dataDir, ckey.ekeys[0], keys);
        if (read.buffer) return { ...read, label, entries: all.length, locales: all.map((one) => one.localeFlags) };
        errors.push(`${entry.ckey}: ${read.error}`);
      }
      return { error: `${label} could not be read: ${errors.join('; ')}` };
    },
  };
}
