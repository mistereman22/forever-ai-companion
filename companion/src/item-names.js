// The item names this app answers with, read out of the player's own game install.
//
// A private server's item space is its own, so a name table copied from somewhere else is wrong
// for a good part of it; the install is the only authority. `ItemSparse.db2` in the player's
// archives is the table the game's tooltips read, and the client's hotfix cache holds every row
// the server has said about it since the build. This reads both, in that order:
//
//   base table  the install's archives, opened with the keys the install itself holds (see casc.js
//               and hotfix.js: a key is used only once it has proven itself on a frame)
//   hotfix      the rows the server pushed, whole-row replacement, tombstones respected
//
// What it never does is guess: every name returned satisfies the byte model below; the table is
// trusted only when its own header says it is the item table; and a short read is reported as
// short, never passed on as "this server has no names" — an empty name list and an empty market
// look the same to a model unless the difference is said out loud. The multi-second walk is
// cached as JSON in this app's data folder: once per patch or push, never on the way to an answer.
import fs from 'node:fs';
import path from 'node:path';

import { cacheStamp, gameDataDir, openInstall } from './casc.js';
import { cacheFile, candidateKeys, merge, readCache } from './hotfix.js';
import { readTable, rowBytes } from './wdc5.js';

// ItemSparse: the table a tooltip's name line comes from. Both numbers are this fork's own,
// verified on a real install (the file decodes to a WDC5 table with this tableHash, its rows
// satisfy the byte model below, and the hotfix cache files item pushes under the same hash). A
// name is only returned from a matching table, so a wrong id here means no names, not wrong
// names. The id is the fallback: the install's manifest name hashes are tried first.
export const ITEM_SPARSE = { fileDataId: 1572924, tableHash: 0x919BE54E };

const INDEX_VERSION = 1;
// A table with fewer named rows than this was not read as a whole: well below a full read, above
// any partial one. Catches "half a manifest", "wrong file" and "the archive folder was on a
// sleeping drive" without rejecting a legitimately partial read.
const MIN_ROWS = 5_000;
// How many of the rows read must satisfy the byte model. On the real table this is 100%; the
// slack is for the odd row a fork adds between measurements.
const MIN_NAMED_RATE = 0.99;
// A row's tail: after the name's terminating NUL the real rows carry 302 bytes, plus up to 3 of
// alignment padding; no real row falls outside it. A row that does not fit is not named.
const TAIL_MIN = 302;
const TAIL_MAX = 305;

// Where the index lives: next to the price store, under its own name - the file called
// item-names.json is the different thing the app learns from the player's questions.
export const indexFile = (dataDir) => path.join(dataDir, 'prices', 'install-item-names.json');

// --- what counts as an item name -------------------------------------------------------------

// Names reach the model through the tool, so they come out as plain single-line text of a sane
// length — whether the game sent them, the player showed them, or this module read a table row:
// a row's bytes pass the same test as a shift-clicked link before they may sit next to a price.
export const cleanName = (name) => {
  const one = String(name).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  if (one.length < 2 || one.length > 80 || /^\d+$/.test(one)) return null;
  return /[{|]/.test(one) ? null : one;
};

// --- one row's name ---------------------------------------------------------------------------

// The name in one ItemSparse row, or null when the bytes are not the shape the real rows always
// are. The table is sparse, so every row is its own run of bytes with this shape:
//
//   [description, a C string][3 zero bytes][name, a C string][302 bytes of the rest of the columns]
//   [0-3 bytes of padding]
//
// Every part of it must be there — the terminator, the three zeros, a tail of the right length —
// and the name must pass cleanName. Getting this wrong on one row prints the wrong item next to a
// real price, worse than printing nothing, so a row that does not fit is counted and left unnamed.
export function itemRowName(bytes) {
  if (!bytes || bytes.length < TAIL_MIN) return null;
  const desc = bytes.indexOf(0);
  if (desc < 0) return null;
  if (bytes[desc + 1] !== 0 || bytes[desc + 2] !== 0 || bytes[desc + 3] !== 0) return null;
  const end = bytes.indexOf(0, desc + 4);
  if (end < 0) return null;
  const tail = bytes.length - end - 1;
  if (tail < TAIL_MIN || tail > TAIL_MAX) return null;
  const name = cleanName(bytes.toString('utf8', desc + 4, end));
  if (!name) return null;
  return { name, description: bytes.toString('utf8', 0, desc) };
}

// --- the install, read ------------------------------------------------------------------------

// The hotfix cache's file, read twice when the first read came out half-written: the client runs
// while this happens and rewrites on login or push. `EBUSY` and a half read are normal here and
// are reported, never mistaken for an empty cache.
function readHotfixCache(file) {
  let first;
  try {
    first = readCache(file);
  } catch (e) {
    return { entries: [], error: e.message };
  }
  let best = first;
  if (first.end !== 'complete') {
    try {
      const again = readCache(file);
      if (again.out.length > first.out.length) best = again;
    } catch { /* the first read stands, with whatever it reached */ }
  }
  return {
    entries: best.out, build: best.build, end: best.end,
    error: best.end === 'complete' ? null : `read ${best.out.length} records and stopped (${best.end})`,
  };
}

// The names a WowForever install hashes ItemSparse under (the manifest hashes the upper-cased
// backslashed path, see hash64.js, so case and slash here do not matter). Both spellings are tried;
// guessing wrong only means falling back to the pinned id.
const ITEM_SPARSE_NAMES = ['dbfilesclient/itemsparse.db2', 'dbfilesclient/item-sparse.db2'];

// The item table, looked for where the install says it is: the FileDataIDs its manifest's name
// hashes give, in manifest order, then the pinned id. The tableHash gate is the only thing that
// names a table the item table, so a wrong discovery — or none — costs extra candidate reads but
// never a wrong table. Returns `{ file, table, fileDataId, fileDataIdSource, notes }` or
// `{ error }` naming every candidate tried.
export function readItemTable(install) {
  const discovered = [];
  for (const name of ITEM_SPARSE_NAMES) {
    for (const id of install.discover(name)) if (!discovered.includes(id)) discovered.push(id);
  }
  const candidates = [...new Set([...discovered, ITEM_SPARSE.fileDataId])];
  // Whether the pin is still in the manifest at all: a successful discovery never tries the
  // pin, and "the patch renumbered the table" is worth saying even when discovery worked.
  const pinAbsent = discovered.length > 0 && !install.entries(ITEM_SPARSE.fileDataId).length;
  const reasons = [];
  const mismatched = [];
  for (const id of candidates) {
    const one = install.file(id, { label: 'the item table (ItemSparse.db2)' });
    if (!one.buffer) {
      reasons.push(`FileDataID ${id}: ${one.error}`);
      continue;
    }
    let table;
    try {
      table = readTable(one.buffer, { label: 'ItemSparse.db2' });
    } catch (e) {
      reasons.push(`FileDataID ${id}: ${e.message}`);
      continue;
    }
    if (table.tableHash !== ITEM_SPARSE.tableHash) {
      mismatched.push(id);
      reasons.push(`FileDataID ${id} is a table with hash 0x${table.tableHash.toString(16).toUpperCase()}, not the item table (0x${ITEM_SPARSE.tableHash.toString(16).toUpperCase()})`);
      continue;
    }
    const notes = [];
    const wrong = mismatched.filter((one2) => discovered.includes(one2));
    if (wrong.length) notes.push(`the manifest's name hashes gave FileDataID ${wrong.join(', ')}, which is not the item table; used FileDataID ${id}`);
    if (pinAbsent) notes.push(`the pinned FileDataID ${ITEM_SPARSE.fileDataId} is not in this install's manifest; the item table came from its name hashes (FileDataID ${id})`);
    return {
      file: one, table, fileDataId: id,
      fileDataIdSource: discovered.includes(id) ? 'name-hash' : 'pin',
      notes,
    };
  }
  return { error: reasons.join('; ') };
}

// Both sources, composed: the base table, then the rows the server pushed over it. Returns the names
// and a report that says how much of the install was actually readable.
export function installItemNames({ wowDir, locale = 'enUS' } = {}) {
  const report = {
    ok: false, problems: [], notes: [],
    dataDir: null, build: 0, buildName: '',
    hotfixFile: null, hotfixLocale: null, hotfixBuild: 0, hotfixRecords: 0, hotfixEnd: '',
    keys: 0, frames: 0, opened: 0, holes: 0, keyNames: 0, keysMissing: 0,
    rows: 0, declared: 0, sectionsLocked: 0, unnamed: 0, baseNames: 0,
    hotfixRows: 0, hotfixNames: 0, hotfixUnnamed: 0, tombstones: 0, hidden: 0,
    fileDataId: null, fileDataIdSource: null,
    names: 0,
  };
  const names = new Map();

  const dataDir = gameDataDir(wowDir);
  if (!dataDir) {
    report.problems.push(`no game data folder above ${wowDir || 'the folder this app was pointed at'}`);
    return { names, report };
  }
  report.dataDir = dataDir;

  // The hotfix cache comes first because it is also where the install's own keys are.
  const hot = cacheFile(wowDir, locale);
  let entries = [];
  if (!hot) {
    report.problems.push('the client has not written a hotfix cache here yet (Cache/ADB): the server has not pushed anything to this install, or it has never logged in with this app installed');
  } else {
    report.hotfixFile = hot.file;
    report.hotfixLocale = hot.locale;
    const read = readHotfixCache(hot.file);
    entries = read.entries;
    report.hotfixRecords = entries.length;
    report.hotfixBuild = read.build ?? 0;
    report.hotfixEnd = read.end ?? '';
    if (read.error) report.problems.push(`the hotfix cache: ${read.error}`);
  }
  const keys = candidateKeys(entries);
  report.keys = keys.length;

  const install = openInstall(dataDir, { keys });
  if (install.error) {
    report.problems.push(install.error);
    return { names, report };
  }
  report.build = install.build;
  report.buildName = install.buildName;

  const found = readItemTable(install);
  if (found.error) {
    report.problems.push(found.error);
    return { names, report };
  }
  report.fileDataId = found.fileDataId;
  report.fileDataIdSource = found.fileDataIdSource;
  report.notes.push(...found.notes);
  const file = found.file;
  report.frames = file.frames;
  report.opened = file.opened;
  report.holes = file.holes.length;
  report.keyNames = file.keyNames.length;
  report.keysMissing = file.missing.length;
  // Frames nobody opened are a gap, not a failure: their rows stay missing and the hotfix overlay
  // usually covers them. Still said out loud: "names for some of the table" and "names for the
  // whole table" are different answers, and an uncovered closed frame is an item named by number only.
  if (file.missing.length) {
    report.notes.push(`${file.missing.length} of ${file.keyNames.length} key names had no candidate on this computer, so ${file.holes.length} of ${file.frames} frames stayed closed`);
  }

  const table = found.table;
  report.rows = table.rows.length;
  report.declared = table.recordCount;
  report.sectionsLocked = table.lockedSections;

  let unnamed = 0;
  let bad = 0;
  for (const row of table.rows) {
    const hit = itemRowName(rowBytes(table, row));
    if (!hit) { unnamed++; continue; }
    if (!Number.isSafeInteger(row.id) || row.id <= 0) { bad++; continue; }
    names.set(row.id, hit.name);
  }
  report.unnamed = unnamed;
  report.baseNames = names.size;
  if (bad) report.problems.push(`${bad} rows had an id outside the item id range and were skipped`);

  // The overlay: whole-row replacement by the pushes this install received, then the tombstones.
  const merged = merge(entries, table.tableHash);
  report.hotfixRows = merged.total;
  report.tombstones = merged.removed.size;
  report.hidden = merged.hidden.size;
  for (const [id, entry] of merged.live) {
    const hit = itemRowName(entry.payload);
    if (!hit) { report.hotfixUnnamed++; continue; }
    names.set(id, hit.name);
    report.hotfixNames++;
  }
  // An id the server deleted is deleted from the answer too, unless a later push put it back —
  // a rename looks like that in this cache, so `live` wins over `removed`.
  let withdrawn = 0;
  for (const id of merged.removed) {
    if (merged.live.has(id)) continue;
    if (names.delete(id)) withdrawn++;
  }
  report.names = names.size;
  // Worth counting: the difference between "this app could not read a name" and "this item does
  // not exist here", which is a question players ask.
  report.withdrawn = withdrawn;

  // The gate: a read that came out short is not passed on as the truth about this server.
  const rate = table.rows.length ? (table.rows.length - unnamed) / table.rows.length : 0;
  if (table.rows.length < MIN_ROWS) {
    report.problems.push(`only ${table.rows.length.toLocaleString('en-US')} of ${table.recordCount.toLocaleString('en-US')} rows of the item table could be read`);
  } else if (rate < MIN_NAMED_RATE) {
    report.problems.push(`${unnamed.toLocaleString('en-US')} of ${table.rows.length.toLocaleString('en-US')} rows did not look like item rows (${(rate * 100).toFixed(2)}% did)`);
  }
  report.ok = report.problems.length === 0;
  return { names, report };
}

// One line that says what a read achieved, for the log and for anything that shows the player.
export function describe(report) {
  if (!report) return 'not read';
  const parts = [`${(report.names ?? 0).toLocaleString('en-US')} item names`];
  if (report.fileDataId) parts.push(`item table ${report.fileDataId} via ${report.fileDataIdSource}`);
  if (report.build) parts.push(`build ${report.build}`);
  if (report.baseNames) parts.push(`${report.baseNames.toLocaleString('en-US')} from the game files`);
  if (report.hotfixNames) parts.push(`${report.hotfixNames.toLocaleString('en-US')} from ${report.hotfixRows.toLocaleString('en-US')} hotfix rows`);
  if (report.holes) parts.push(`${report.holes} of ${report.frames} frames closed`);
  if (report.withdrawn) parts.push(`${report.withdrawn} of ${report.tombstones} rows the server deleted were names this app had`);
  if (report.problems?.length) parts.push(`problems: ${report.problems.join('; ')}`);
  return parts.join(', ');
}

// --- the cached index -------------------------------------------------------------------------

// The cached index, or null. Written by this module, read by the price tool: the tool never walks
// the game's folder itself. Remembered between calls until the file underneath it changes — the
// price tool asks on the way to every answer, and ~800 KB of JSON parsed per question is a poor
// way to spend the time the player is waiting.
let cache = { file: '', stamp: '', json: null };
export function readItemIndex(dataDir) {
  const file = indexFile(dataDir);
  let stamp = 'unreadable';
  try {
    const s = fs.statSync(file);
    stamp = `${Math.round(s.mtimeMs)}-${s.size}`;
  } catch {
    return null; // nothing cached yet
  }
  if (cache.file === file && cache.stamp === stamp) return cache.json;
  let json = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    json = parsed && parsed.v === INDEX_VERSION && parsed.names && typeof parsed.names === 'object' ? parsed : null;
  } catch {
    // Half-written, or not ours: the same answer as having none, and it gets rebuilt.
    json = null;
  }
  cache = { file, stamp, json };
  return json;
}

// What would make the cached index out of date: two cheap stamps — the newest build configuration
// under `Data/config` (a patch writes one) and the hotfix cache (every push and login rewrites
// it). Between those two there is no way for the answer to change unnoticed.
function installStamp(wowDir) {
  const dataDir = gameDataDir(wowDir);
  const hot = cacheFile(wowDir);
  let hotStamp = 'absent';
  if (hot) {
    try {
      const s = fs.statSync(hot.file);
      hotStamp = `${Math.round(s.mtimeMs)}-${s.size}`;
    } catch { /* absent is the honest answer */ }
  }
  // The path is part of the key: two installs on two drives can have files of the same size and
  // age, and an index built for one is not an index for the other.
  return { dataDir, key: `${dataDir ?? 'none'}|${cacheStamp(dataDir)}|${hotStamp}`, hotfixLocale: hot?.locale ?? null };
}

// The names to answer with: from the cache when it still matches the install, from the install
// when it does not. Only a full, verified read is ever written, and a failed read keeps the
// existing cache.
export function itemNameIndex({ wowDir, dataDir, log = () => {}, force = false, now = Date.now() } = {}) {
  const stamp = installStamp(wowDir);
  const cached = readItemIndex(dataDir);
  if (!force && cached && cached.key === stamp.key) {
    return { names: cached.names, source: 'cache', rebuilt: false, report: cached.report ?? null };
  }

  const { names, report } = installItemNames({ wowDir });
  if (report.ok) {
    const json = {
      v: INDEX_VERSION,
      key: stamp.key,
      build: report.build,
      generatedAt: now,
      counts: { names: report.names, base: report.baseNames, hotfix: report.hotfixNames },
      report,
      names: Object.fromEntries(names),
    };
    try {
      const file = indexFile(dataDir);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(json));
      fs.renameSync(tmp, file);
    } catch (e) {
      // The names are still right for this question; it just has to be worked out again next time.
      log(`item names: read from this install but not cached (${e.message})`);
      return { names: json.names, source: 'install', rebuilt: false, report };
    }
    log(`item names: read from this install - ${describe(report)}`);
    return { names: json.names, source: 'install', rebuilt: true, report };
  }

  const problem = report.problems.join('; ') || 'the read was incomplete';
  if (cached) {
    log(`item names: keeping the ${Object.keys(cached.names).length.toLocaleString('en-US')} names read on ${new Date(cached.generatedAt ?? 0).toLocaleDateString()} (${problem})`);
    return { names: cached.names, source: 'cache', rebuilt: false, report: { ...report, problems: [...(report.problems ?? []), 'using the cached index'] } };
  }
  log(`item names: none available (${problem}); items will be named from what the game sends`);
  return { names: {}, source: 'none', rebuilt: false, report };
}

// The index, kept current while nothing is waiting on it.
//
// A read is a slow, hundred-megabyte-scale walk of the install, so the question path only reads
// the file this leaves behind (`readItemIndex`); an unchanged install costs two folder stats
// (`installStamp`). The first wait gives a fresh install names before anyone asks; ten minutes is
// how long a patch or login can go unnoticed.
export function startIndexRefresh({
  wowDir, dataDir, log = () => {}, isBusy = () => false,
  firstMs = 4_000, everyMs = 10 * 60 * 1000,
} = {}) {
  // Repeating the same message every tick is noise: the first saying is the one worth reading.
  let said = '';
  const say = (message) => {
    if (message === said) return;
    said = message;
    log(message);
  };
  const refresh = () => {
    if (isBusy()) return null;
    try {
      return itemNameIndex({ wowDir, dataDir, log: say });
    } catch (e) {
      // A read that throws is a read that did not happen: nothing is written, the existing index
      // stays, and the next tick tries again.
      say(`item names: ${e.message}`);
      return null;
    }
  };
  const first = setTimeout(refresh, firstMs);
  const timer = setInterval(refresh, everyMs);
  // Housekeeping: neither holds the process open.
  first.unref?.();
  timer.unref?.();
  return { refresh, stop: () => { clearTimeout(first); clearInterval(timer); } };
}
