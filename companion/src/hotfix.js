// The client's own hotfix cache: `<flavour>/Cache/ADB/<locale>/DBCache.bin`.
//
// Every hotfix the server has pushed to this player accumulates here, in one file per locale that
// the client writes and never trims. It is what makes this app's answer better than the game files
// alone: a private server fixes item names by pushing rows, not by patching the client, so the
// archive holds the base table and this cache holds what the server has since said about it.
//
//   file record : "XFTH" | u32 version | u32 build | 32-byte verification block
//   data record : "XFTH" | u32 kind | u32 pushId | u32 uniqueId | u32 tableHash
//                 | u32 recordId | u32 dataSize | u32 status | payload[dataSize]
//
// Verified on a real install: walking 32 + dataSize bytes from record to record lands on the next
// magic for all 111,800 records and stops exactly at end-of-file; `tableHash` is the same value the
// base WDC5 table carries in its own header, which is how a row is matched to its table without any
// name for the table; and `recordId` matches the row ids of that table.
import fs from 'node:fs';
import path from 'node:path';

const MAGIC = 'XFTH';
const HEADER = 32;
// The client keeps writing while the app reads, and a locale's cache is a few megabytes. Something
// far bigger is not that file.
const MAX_CACHE_BYTES = 128 * 1048576;

// Status of a hotfix record, from the same enum the client's own cache uses: only `VALID` rows
// expose data, `REMOVED` deletes the row the base table has, and `INVALID` / `NOT_PUBLIC` rows are
// in the cache but not live for this player.
export const STATUS = { VALID: 1, REMOVED: 2, INVALID: 3, NOT_PUBLIC: 4 };

// The cache for one locale, or the first one that exists: a player who has only ever logged in with
// one locale has one folder, and which locale folder exists says nothing about which one is right.
export function cacheFile(wowDir, locale = 'enUS') {
  const root = path.join(wowDir, 'Cache', 'ADB');
  let names;
  try { names = fs.readdirSync(root); } catch { return null; }
  const withData = names.filter((one) => fs.existsSync(path.join(root, one, 'DBCache.bin')));
  if (!withData.length) return null;
  const chosen = withData.find((one) => one.toLowerCase() === String(locale).toLowerCase()) ?? withData.sort()[0];
  return { file: path.join(root, chosen, 'DBCache.bin'), locale: chosen, others: withData.filter((one) => one !== chosen) };
}

// The records of a cache file, in the order they sit in it. `end` says how the walk finished, and
// anything but 'complete' means the file is not trustworthy: it was being rewritten while it was
// read, which is normal and worth a retry, not an empty cache.
export function readEntries(buffer) {
  if (buffer.length < 44 || buffer.toString('latin1', 0, 4) !== MAGIC) throw new Error('not an ADB hotfix cache');
  const version = buffer.readUInt32LE(4);
  const build = buffer.readUInt32LE(8);
  const out = [];
  let at = 12 + 32; // the first record carries the verification block in place of a payload
  while (at < buffer.length) {
    // A record's 32-byte head has to be there in full before any of it means anything: the client
    // writes this file while the app reads it, and meeting a cut in the middle of a head is normal.
    if (at + HEADER > buffer.length) return { version, build, out, readTo: at, end: 'truncated' };
    if (buffer.toString('latin1', at, at + 4) !== MAGIC) return { version, build, out, readTo: at, end: 'framing' };
    const size = buffer.readUInt32LE(at + 24);
    if (at + HEADER + size > buffer.length) return { version, build, out, readTo: at, end: 'truncated' };
    out.push({
      at,
      kind: buffer.readUInt32LE(at + 4),
      pushId: buffer.readUInt32LE(at + 8),
      uniqueId: buffer.readUInt32LE(at + 12),
      tableHash: buffer.readUInt32LE(at + 16),
      recordId: buffer.readUInt32LE(at + 20),
      size,
      status: buffer.readUInt32LE(at + 28),
      payload: buffer.subarray(at + HEADER, at + HEADER + size),
    });
    at += HEADER + size;
  }
  return { version, build, out, readTo: at, end: 'complete' };
}

export function readCache(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size > MAX_CACHE_BYTES) throw new Error(`hotfix cache of ${size} bytes is not a cache`);
    const buffer = Buffer.alloc(size);
    if (fs.readSync(fd, buffer, 0, size, 0) !== size) throw new Error('short read');
    return readEntries(buffer);
  } finally {
    fs.closeSync(fd);
  }
}

// The live rows of one table. Whole-row replacement, ascending pushId so a later push wins, and a
// tombstone takes the id out of the view. Rows that are not live come back separately, because "the
// server never mentioned this item" and "the server hid this item" are different answers to report.
export function merge(entries, tableHash) {
  const live = new Map();
  const removed = new Set();
  const hidden = new Set();
  const mine = entries
    .filter((one) => one.tableHash === tableHash)
    .sort((x, y) => x.pushId - y.pushId || x.uniqueId - y.uniqueId || x.at - y.at);
  for (const e of mine) {
    if (e.status === STATUS.VALID) live.set(e.recordId, e);
    else if (e.status === STATUS.REMOVED) { live.delete(e.recordId); removed.add(e.recordId); }
    else hidden.add(e.recordId);
  }
  return { live, removed, hidden, total: mine.length };
}

// Every key this install can offer: the hotfix cache stores rows of a table whose whole payload is a
// 16-byte TACT key, so the keys that unlock a player's own game files are already on their disk,
// put there by the client. Which is what lets this app read the item table without shipping key
// material or fetching it from anywhere.
//
// A candidate is only ever *used* after it proves itself on a frame the container describes (see
// casc.js: the right key is the one whose output inflates to exactly the length the frame asks
// for), so a wrong guess here cannot produce data, let alone wrong data.
export function candidateKeys(entries) {
  const seen = new Map();
  for (const e of entries) {
    if (e.status !== STATUS.VALID || e.size !== 16) continue;
    seen.set(e.payload.toString('hex'), Buffer.from(e.payload));
  }
  return [...seen.values()];
}
