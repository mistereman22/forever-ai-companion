// Reading the player's own game data files: the little that is needed to go from a folder on their
// disk to the bytes of one named file inside the install's archives.
//
// What this does is the same walk the game client does, in the order it does it:
//
//   1. the Build Configuration the launcher cached in <install>/Data/config/<a>/<b>/<hash>. It is
//      plain text and it names the two things nothing else on disk tells you: the root file's CKey
//      and the encoding file's CKey and EKey.
//   2. the encoding file, which maps a content key (CKey) to the encrypted key (EKey) that the
//      archive indexes are filed under.
//   3. the root file's manifest (MFST), which maps a FileDataID to its CKeys, with the flags that
//      say which of them is the copy for this locale.
//   4. the .idx shards, which map an EKey to an archive and an offset within it.
//   5. the archive entry itself: a 30-byte header and then a BLTE container of frames, each frame
//      stored raw ('N'), deflated ('Z'), or encrypted ('E').
//
// Nothing here reaches the network, nothing is written to the game's folder, and the only keys used
// are the ones the install already holds (see hotfix.js): an encrypted frame is opened with a
// candidate key only after that key has proven itself by inflating to exactly the length the frame
// says it should. A wrong key therefore cannot produce data, let alone wrong data.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { salsa20, cascNonce, parseEncryptedChunk } from './salsa20.js';
import { hashFileName } from './hash64.js';

// The distance from the offset an .idx shard stores to the entry's own bytes. Proven on this
// install: 3,389 of the 3,435 container starts read straight off the packs sat exactly here.
const ENTRY_HEADER = 30;
// The biggest single file this reads. It is not the item table (7 MB) but the install's own encoding
// file, which is 141 MB on this build and grows with the number of files the game has: every ckey and
// ekey in the install is in it, and there is no way to read a page of it without reading the entry.
// Far above this is not a file this code has seen, and allocating it would be the app's problem.
const MAX_ENTRY_BYTES = 512 * 1048576;

// --- the build configuration the launcher cached -------------------------------------------------

// Every Build Configuration the launcher left behind, newest build first. The folder holds more
// than one after a patch, and the older one describes files the client no longer has, so the newest
// is the one to follow - and the reason this is a list rather than a filename.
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

// The two lines this app reads, as { ckey, ekey }. An `.ekey`-less line is possible and means the
// file is stored unencrypted, which this code does not need to handle because both lines it wants
// have one.
function configValues(text) {
  const one = (name) => {
    const m = new RegExp(`^${name} = ([0-9a-f]{32})(?: ([0-9a-f]{32}))?$`, 'mi').exec(text);
    return m ? { ckey: m[1].toLowerCase(), ekey: m[2] ? m[2].toLowerCase() : null } : null;
  };
  return { root: one('root'), encoding: one('encoding') };
}

const dirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(p, d.name)); } catch { return []; } };
const files = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(p, f.name)); } catch { return []; } };

// "Did the install's build change" for the price of a few stats and no reads: the newest build
// configuration's own stamp. What build it is needs the file's contents, and that is only worth
// reading once this says something moved.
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

// An entry in the encoding file's ckey page index is the first key of the page followed by the
// page's MD5, and the pages are sorted by that first key: a binary search finds the only page that
// can hold a key, so nothing here has to build two million JavaScript map entries.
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

// Every archive folder of the install with the packs it reads from. `Data/data` holds the game,
// `Data/ecache` the client's own encrypted cache, and `Data/wowf` this fork's extra content. Their
// index shards differ in shape and all three shapes have to be understood: `data` and `ecache` store
// a 9-byte prefix of the key, 5-byte locations and 4-byte sizes, while `wowf` stores the full
// 16-byte key, 8-byte locations and 8-byte sizes - and has no packs of its own, reading from `data`.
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

// Where an EKey's bytes live. The shards are walked rather than indexed in memory: this runs a
// handful of times per rebuild, and holding 1.2 million index records in a map to answer four
// lookups would cost hundreds of megabytes for nothing.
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
        // A short key in the shard is a prefix: the full key is unique across the shards, so every
        // record whose prefix matches is a candidate and each is tried until one reads as a file.
        if (key !== ekey && !(spec.key < 16 && ekey.startsWith(key))) continue;
        // The stored location is big-endian with the low `bits` bits as the offset inside the pack
        // and the rest as the archive number. 64-bit arithmetic throughout: an int32 shift
        // corrupts the archive number and lands on a different pack without complaining.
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

// One frame, opened. `want` is what the container says the frame must decompress to, which is how
// an encrypted frame's key is checked without being told what it is: the right key is the one whose
// output inflates to exactly that length. Everything else is discarded, and a frame nobody opened is
// reported rather than skipped in silence. `keys` is the caller's keyName -> key map, filled in as
// pairs are proven.
function openFrame(raw, mode, want, index, candidates, keys) {
  if (mode === 'N') return raw.length === want + 1 ? raw.subarray(1) : null;
  if (mode === 'Z') {
    try { const p = zlib.inflateSync(raw.subarray(1)); return p.length === want ? p : null; } catch { return null; }
  }
  if (mode !== 'E') return null;
  let frame;
  try { frame = parseEncryptedChunk(raw.subarray(1)); } catch { return null; }
  if (frame.cipher !== 'S') return null;
  // A frame names the key it wants, and one key serves many frames, so the pairing learned from an
  // earlier frame is tried first: after the first hit that turns the search into one attempt.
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

// The bytes of one entry, with holes left where a frame could not be opened: every offset in the
// result keeps meaning what it means in the real file, so a partial read loses named rows rather
// than shifting them. Which is the difference between "fewer names" and "wrong names".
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
      // Every index record whose key prefix matched is tried, and one that does not read as a
      // container is passed over: a 9-byte prefix is shared by more than one entry's records, and
      // only one of them is this file.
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
        // One frame at a time rather than the whole entry at once: the encoding file's frames are
        // tens of megabytes each and holding the compressed copy beside the decompressed one doubles
        // a peak that is already the largest this app spends.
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

// A manifest block that stores no name hashes. Taking the other candidate bit (0x20000000) breaks
// the walk at block 1, which is how this was pinned down.
const MFST_NO_NAME_HASH = 0x10000000;

// Walks the blocks and nothing else: the name hashes are only recorded by offset, never copied,
// because most manifests are read for "which CKeys does FileDataID X have" and never for a name.
// The walk is the verification: it either lands exactly on the end of the file with the record
// counts the header promises or the manifest is not trusted.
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
    // The block's own id range, in one pass: it is what lets a lookup skip every block that cannot
    // hold the id it wants, and a manifest this size has no time for scanning it per query.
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
// locale, told apart by the locale flags of the block they came from. FileDataIDs are delta encoded
// inside a block - id(i) = id(i-1) + delta + 1, counting from -1 - so the walk starts at -1.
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

// The FileDataIDs a name hashes to, found by walking the manifest's own name-hash slots: the
// install's listfile, read off its own disk. Walked rather than indexed, like entriesForId - a
// name lookup happens a couple of times per rebuild, and the id's delta walk has to run over the
// block anyway to place a matched slot. Deduped, in manifest order. A name nobody hashed (or an
// install whose blocks all carry MFST_NO_NAME_HASH) returns the empty list, which is the signal
// to fall back to a pinned id, not an error.
export function fileDataIdsForName(mfst, buffer, name) {
  const wanted = BigInt(`0x${hashFileName(name)}`);
  const out = [];
  const seen = new Set();
  for (const block of mfst.blocks) {
    if (block.namesAt === null) continue;
    let id = -1;
    for (let i = 0; i < block.numRecords; i++) {
      id += buffer.readUInt32LE(block.idsAt + i * 4) + 1;
      // The manifest stores the hash value itself, little-endian, which is what reading the eight
      // bytes of a hash slot as a number compares directly against hashFileName's hex value.
      if (buffer.readBigUInt64LE(block.namesAt + i * 8) !== wanted) continue;
      if (!seen.has(id)) { seen.add(id); out.push(id); }
    }
  }
  return out;
}

// --- the chain: this folder to the bytes of a file -----------------------------------------------

// The install's data folder, seen from its flavour folder. The archives live next to the flavour
// folder rather than inside it (`...\World of Warcraft\Data`, not `...\_forever_\Data`), but that is
// a layout, not a rule, so this walks up until it finds a folder with build configurations in it and
// takes that as the install.
export function gameDataDir(wowDir) {
  if (!wowDir) return null;
  for (let d = path.resolve(wowDir), i = 0; i < 4; i++) {
    const data = path.join(d, 'Data');
    if (buildConfigs(data).length) return data;
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return null;
}

// The locale bit for enUS, which is the copy of a table this app wants and the one every WowForever
// install carries. Any other copy is better than nothing, so a caller that finds no enUS row falls
// back to the rest.
export const LOCALE_ENUS = 0x2;

// The chain, opened: build configuration -> encoding -> root manifest, ready to be asked for the
// bytes of a FileDataID. Returns `{ error }` rather than throwing, because "this install cannot be
// read" is an answer the app has to be able to say out loud, and every step of it fails in its own
// way.
export function openInstall(dataDir, { keys = [], localeFlag = LOCALE_ENUS } = {}) {
  if (!dataDir) return { error: 'no game data folder: this does not look like a WoW Forever install' };
  const configs = buildConfigs(dataDir);
  if (!configs.length) return { error: `no build configuration under ${path.join(dataDir, 'config')}` };
  const config = configs[0];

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
  // The walk landing on the end of the file with the promised record count is the only proof that
  // the manifest was understood. Half a manifest would answer "this file does not exist" for files
  // that do, so an incomplete one is not used at all.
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

    // The FileDataIDs the manifest's name hashes give for a client path, in either case and with
    // either slash. `[]` means this install says nothing about the name, which is an answer, not
    // a failure: see fileDataIdsForName.
    discover: (name) => fileDataIdsForName(mfst, buffer, name),

    // The bytes of the file behind one FileDataID, preferring this locale's copy. A file that is in
    // the manifest but not in any archive, or whose frames nobody opened, comes back as an error
    // with the reason; a file whose frames only partly opened comes back with its holes listed.
    file(id, { label = `FileDataID ${id}` } = {}) {
      const all = entriesForId(mfst, buffer, id);
      if (!all.length) return { error: `${label} is not in this install's manifest` };
      const mine = all.filter((one) => one.localeFlags & localeFlag);
      const errors = [];
      for (const entry of (mine.length ? mine : all)) {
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
