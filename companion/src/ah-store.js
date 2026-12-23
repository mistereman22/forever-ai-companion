// The auction house prices the player's other price addon already collected.
//
// Auctionator keeps a price database per ruleset and faction in
//   WTF\Account\<ACCOUNT>\SavedVariables\Auctionator.lua
// as one CBOR document per realm (C_EncodingUtil:SerializeCBOR, with LibCBOR
// as its fallback; see its Source/Variables/Main.lua). Each record holds the
// last seen minimum buyout and, per day, the lowest and highest low price and
// the quantity available. We read that file, keep what the AI needs in a JSON
// store next to the context cache, and serve it with the get_prices tool: no
// bytes travel through the game for it, and it costs nothing when the addon is
// not installed.
//
// The file belongs to the player and is only ever read, never written.
import fs from 'node:fs';
import path from 'node:path';
import { containerInfo, decodeCbor } from './cbor.js';
import { savedVariablesDirs } from './migrate.js';
import { normalizeText } from './guide.js';
import { itemCatalogText } from './assets.js';

export const PRICE_DB_VERSION = 8;
const SOURCE_FILE = 'Auctionator.lua';
const DAY_SECONDS = 86400;
// Auctionator's SCAN_DAY_0: local midnight of Jan 1 2020. Prices are stored by
// day number, not by timestamp, so the same day the player sees in game.
const DAY_0 = Math.floor(new Date(2020, 0, 1, 0, 0, 0).getTime() / 1000);
// Re-read the addon's file at most this often (its own date only changes on a
// reload or logout, so anything tighter is wasted).
const RECHECK_MS = 5 * 60 * 1000;
const NAME_FLUSH_MS = 60 * 1000;
// A realm with more records than this is not a real market. Bounded so a file
// that is not what it claims to cannot keep the app busy or fill memory.
const MAX_RECORDS = 200_000;
// The addon's file is a couple of megabytes. Something far bigger is not that
// file, and reading it all into memory would become the app's problem.
const MAX_SOURCE_BYTES = 48 * 1024 * 1024;
// Names reach the model through the tool, so they come from the game as plain
// single-line text of a sane length and nothing else. The shipped catalog is
// held to the same rule (scripts/build-item-catalog.mjs), so nothing that gets
// through here can break the tool's text.
export const cleanName = (name) => {
  const one = String(name).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  if (one.length < 2 || one.length > 80 || /^\d+$/.test(one)) return null;
  return /[{|]/.test(one) ? null : one;
};

export const scanDay = (epochSeconds = Date.now() / 1000) => Math.floor((epochSeconds - DAY_0) / DAY_SECONDS);

// "2547" -> the day it stands for, in YYYY-MM-DD. DAY_0 is local midnight, because
// it is the addon's own SCAN_DAY_0 (Constants/Main.lua:14), and the addon renders
// a day with date() in local time (Database/Mixin.lua:170). So the day is read
// back in local time too: toISOString() would move it a day for anyone who is not
// on Greenwich mean time.
export const dayDate = (day) => {
  const d = new Date((DAY_0 + Number(day) * DAY_SECONDS) * 1000);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};

// Same shape the addon sends money in (Collect.lua's money()).
export const money = (copper) => {
  // Nothing at all is not zero: a missing price written as "0g 0s 0c" is a wrong
  // number, and the model repeats it back to the player.
  const c = typeof copper === 'number' ? Math.round(copper)
    : typeof copper === 'string' && copper.trim() ? Math.round(Number(copper)) : NaN;
  if (!Number.isFinite(c) || c < 0) return null;
  return `${Math.floor(c / 10000)}g ${Math.floor(c / 100) % 100}s ${c % 100}c`;
};

// --- the addon's file -------------------------------------------------------

// Every Auctionator.lua the account left behind, newest first. The account one
// holds the price database; the per-character ones are usually empty stubs.
export function sourceFiles(wowDir) {
  const found = [];
  for (const dir of savedVariablesDirs(wowDir)) {
    const file = path.join(dir, SOURCE_FILE);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size > 0 && st.size <= MAX_SOURCE_BYTES) found.push({ file, mtimeMs: st.mtimeMs, size: st.size });
    } catch { /* not here */ }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs || b.size - a.size);
}

// The suffix number in "gr:<itemId>:<n>" indexes the addon's own label list, a
// plain Lua array of strings in Data_Forever/Suffixes.lua. The tool needs it to
// say "of the Bear" instead of "7". A Lua array starts at 1, so label n is the
// entry at n - 1. Without the file the variants are still usable: they just
// carry the number.
export function readSuffixLabels(wowDir) {
  if (!wowDir) return [];
  const addon = path.join(wowDir, 'Interface', 'AddOns', 'Auctionator');
  const dirs = ['Data_Forever'];
  try {
    for (const one of fs.readdirSync(addon)) if (/^Data_/.test(one) && !dirs.includes(one)) dirs.push(one);
  } catch { /* the addon is not installed */ }
  for (const dir of dirs) {
    try {
      const text = fs.readFileSync(path.join(addon, dir, 'Suffixes.lua'), 'latin1');
      const from = text.indexOf('SuffixLabels = {');
      if (from === -1) continue;
      const end = text.indexOf('}', from);
      const labels = [];
      for (const one of text.slice(from, end === -1 ? text.length : end).matchAll(/"([^"\r\n]{1,48})"/g)) {
        labels.push(one[1].trim());
      }
      if (labels.length) return labels.slice(0, 512);
    } catch { /* try the next set of data */ }
  }
  return [];
}

// The bytes of a Lua string literal, with WoW's escapes resolved to the exact
// bytes the game wrote. Escapes are read as Lua reads them: up to three
// digits, greedy, so what comes out is what Auctionator handed WoW.
function luaString(text, quoteAt) {
  const out = [];
  for (let i = quoteAt + 1; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x5c) { // backslash
      const next = text.charCodeAt(i + 1);
      if (next >= 0x30 && next <= 0x39) {
        let digits = '';
        let j = i + 1;
        while (j < text.length && digits.length < 3 && text.charCodeAt(j) >= 0x30 && text.charCodeAt(j) <= 0x39) {
          digits += text[j]; j++;
        }
        out.push(Number(digits));
        i = j - 1;
      } else if (next === 0x6e) { out.push(10); i++; }
      else if (next === 0x74) { out.push(9); i++; }
      else if (next === 0x72) { out.push(13); i++; }
      else { out.push(next); i++; }
    } else if (code === 0x22) { // the closing quote
      return { bytes: Buffer.from(out), end: i };
    } else out.push(code & 0xff);
  }
  return { bytes: Buffer.from(out), end: -1 };
}

// The globals we want, read out of the file as text. Only the price database
// is binary; the rest is plain `["key"] = value`.
export function readSource(file) {
  // One newline up front, so a global that starts at the very first byte of the
  // file is found the same way as one in the middle of it.
  const text = `\n${fs.readFileSync(file, 'latin1')}`;
  const out = { file, dbVersion: null, realms: [], vendors: {}, scannedAt: null, priceDatabaseOff: false };
  // WoW writes these files with Windows line endings. The end of a global is
  // the next one, searched for after this global's own header: starting at the
  // header's second character would find this header again.
  const region = (name) => {
    const from = new RegExp(`\r?\n${name} = \{`).exec(text);
    if (!from) return null;
    const until = new RegExp('\r?\nAUCTIONATOR_', 'g');
    until.lastIndex = from.index + from[0].length;
    const end = until.exec(text);
    return text.slice(from.index, end ? end.index : text.length);
  };

  const db = region('AUCTIONATOR_PRICE_DATABASE');
  if (db) {
    const version = /"__dbversion"\]\s*=\s*(\d+)/.exec(db);
    out.dbVersion = version ? Number(version[1]) : null;
    const key = /\["([^"]+)"\]\s*=\s*"/g;
    for (let m = key.exec(db); m; m = key.exec(db)) {
      const literal = luaString(db, m.index + m[0].length - 1);
      if (literal.bytes.length > 16 && m[1] !== '__dbversion') out.realms.push({ key: m[1], bytes: literal.bytes });
    }
  }
  const vendors = region('AUCTIONATOR_VENDOR_PRICE_CACHE');
  if (vendors) {
    for (const m of vendors.matchAll(/\["(\d+)"\]\s*=\s*([0-9.]+)/g)) {
      const price = Math.round(Number(m[2]));
      if (Number.isFinite(price) && price >= 0 && price < 1e9) out.vendors[m[1]] = price;
    }
  }
  const state = region('AUCTIONATOR_SAVEDVARS');
  if (state) {
    const seen = /TimeOfLastBrowseScan"\]\s*=\s*(\d+)/.exec(state);
    if (seen) out.scannedAt = Number(seen[1]);
  }
  out.priceDatabaseOff = /\["no_price_database"\]\s*=\s*true/.test(text.slice(0, 20000));
  return out;
}

// --- the realm document -----------------------------------------------------

// Two key shapes, straight out of the addon's own DBKeyFromLink.lua: gear is
// stored under "gr:<itemId>:<suffix>", where the suffix number indexes the label
// list in Data_Forever/Suffixes.lua ("of the Bear"), and everything else under
// the bare item id. Gear is written under both keys at once, so one item is
// usually several records. Two other keys, "version" and "suffixes", are the
// map's own bookkeeping and hold no prices.
const GR_KEY = /^gr:(\d+):(\d+)$/;
const ID_KEY = /^\d+$/;

// A key is a short string and a record is four small day maps. Anything needing
// more room than this is not a record, and the reader says so at once instead of
// following a length the file cannot back up.
const KEY_BUDGET = { maxDepth: 2, maxEntries: 64 };
const RECORD_BUDGET = { maxDepth: 6, maxEntries: 4000 };
// How far to look for the next entry once one has failed to read.
const RESYNC_WINDOW = 65536;

const asText = (value) => (Buffer.isBuffer(value) ? value.toString('latin1') : String(value));

// Where the entries resume after a failed read: the next byte that opens a string
// which reads as a key and is followed by something that reads as a record. Only
// reached when the walk went wrong, which on the addon's own file it does not.
function resync(buf, from) {
  const limit = Math.min(buf.length, from + RESYNC_WINDOW);
  for (let i = from; i < limit; i++) {
    const major = buf[i] >> 5;
    if (major !== 2 && major !== 3) continue; // keys are strings
    try {
      const key = decodeCbor(buf, i, KEY_BUDGET);
      const name = asText(key.value);
      if (!GR_KEY.test(name) && !ID_KEY.test(name)) continue;
      decodeCbor(buf, key.at, RECORD_BUDGET);
      return i;
    } catch { /* not a resumption point: keep looking */ }
  }
  return -1;
}

// The day maps come as objects keyed by the day, and an empty Lua table comes
// back as an empty array: both mean "no days".
const dayMap = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const daysOf = (...maps) => Object.keys(Object.assign({}, ...maps)).map(Number).filter(Number.isFinite).sort((a, b) => a - b);

// One record: { l, h, a, m } -> what the tool will show.
function record(raw, today) {
  // Some versions keep a record as a CBOR document of its own inside the map.
  if (Buffer.isBuffer(raw)) {
    try { raw = decodeCbor(raw, 0, RECORD_BUDGET).value; } catch { return null; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const l = dayMap(raw.l);
  const h = dayMap(raw.h);
  const a = dayMap(raw.a);
  const days = daysOf(l, h, a);
  if (!days.length && typeof raw.m !== 'number') return null;
  const last = days[days.length - 1];
  const low = Number(l[last] ?? h[last] ?? raw.m);
  const price = typeof raw.m === 'number' && Number.isFinite(raw.m) && raw.m > 0 ? raw.m : low;
  if (!Number.isFinite(price) || price <= 0) return null;
  return {
    price,
    available: Number(a[last]) || null,
    ageDays: Number.isFinite(last) ? today - last : null,
    hist: days.slice(-8).map((day) => ({
      day: dayDate(day),
      low: Number(l[day] ?? h[day]) || null,
      high: Number(h[day] ?? l[day]) || null,
      qty: Number(a[day]) || null,
    })),
  };
}

// Folds one item's records into a single entry: its own record, the price of each
// auction suffix the auction house held, and the day by day history merged across
// all of them. Merged means the lowest low, the highest high and the quantities
// summed, which is the market the player actually walks into rather than one
// lucky post.
function mergeItem(found, itemId, suffix, one) {
  let at = found.get(itemId);
  if (!at) found.set(itemId, (at = { own: null, variants: new Map(), days: new Map() }));
  if (suffix) {
    const seen = at.variants.get(suffix);
    if (!seen || (one.ageDays ?? 9999) <= (seen.ageDays ?? 9999)) at.variants.set(suffix, one);
  } else at.own = one;
  for (const point of one.hist) {
    const day = at.days.get(point.day) || { low: null, high: null, qty: null };
    day.low = day.low === null ? point.low : Math.min(day.low, point.low ?? day.low);
    day.high = day.high === null ? point.high : Math.max(day.high, point.high ?? day.high);
    day.qty = (day.qty || 0) + (point.qty || 0) || null;
    at.days.set(point.day, day);
  }
}

// The item's own record answers for it. With none, the cheapest auction suffix
// from the last two days is quoted, because that is the price a buyer meets
// first; if every suffix is old, the freshest one.
function quote(at) {
  if (at.own) return at.own;
  const list = [...at.variants.values()];
  if (!list.length) return null;
  const recent = list.filter((one) => (one.ageDays ?? 9999) <= 2);
  const pool = recent.length ? recent : list;
  return pool.reduce((best, one) => (one.price < best.price ? one : best));
}

function flatten(at) {
  const one = quote(at);
  if (!one) return null;
  const out = {
    ...one,
    hist: [...at.days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(-8)
      .map(([day, p]) => ({ day, low: p.low, high: p.high, qty: p.qty })),
  };
  if (at.variants.size) out.variants = Object.fromEntries([...at.variants].map(([suffix, v]) => [suffix, v.price]));
  return out;
}

// Decodes a realm document into { itemId: record }. The map says how many entries
// it holds, so the walk runs that many times rather than stopping at the first
// key it does not recognise: an unknown key costs one entry, not the file. A
// record that fails to read is counted and the walk resumes at the next one,
// because a partial market is worth far more than none.
export function parseRealm(bytes, today = scanDay()) {
  const found = new Map();
  let parsed = 0;
  let skipped = 0;
  let meta = 0;
  let at;
  let entries;
  try {
    const head = containerInfo(bytes, 0);
    entries = Math.min(head.entries, MAX_RECORDS);
    at = head.at;
  } catch {
    return { items: {}, parsed: 0, skipped: 0, meta: 0 };
  }
  for (let i = 0; i < entries && at < bytes.length; i++) {
    const from = at;
    try {
      const key = decodeCbor(bytes, at, KEY_BUDGET);
      const value = decodeCbor(bytes, key.at, RECORD_BUDGET);
      at = value.at > from ? value.at : from + 1; // always forward, whatever the bytes said
      const name = asText(key.value);
      const gr = GR_KEY.exec(name);
      let id;
      let suffix = null;
      if (gr) { id = Number(gr[1]); suffix = gr[2]; }
      else if (ID_KEY.test(name)) id = Number(name);
      else { meta++; continue; } // "version", "suffixes": the map's own business
      if (!Number.isSafeInteger(id) || id <= 0) { meta++; continue; }
      const one = record(value.value, today);
      if (one) { mergeItem(found, id, suffix, one); parsed++; }
      else skipped++;
    } catch {
      skipped++;
      const next = resync(bytes, from + 1);
      if (next === -1) break;
      at = next;
    }
  }
  const items = {};
  for (const [id, entry] of found) {
    const one = flatten(entry);
    if (one) items[id] = one;
  }
  return { items, parsed, skipped, meta };
}

// --- the store on disk ------------------------------------------------------

const storeDir = (dataDir) => path.join(dataDir, 'prices');
const storeFile = (dataDir) => path.join(storeDir(dataDir), 'auction-house.json');
const namesFile = (dataDir) => path.join(storeDir(dataDir), 'item-names.json');

function writeFileAtomic(file, content) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

// Builds the store from the addon's file. Returns null when there is nothing to
// read, so the app keeps answering with only what the game sends.
export function ingest({ wowDir, dataDir, log = () => {}, now = Date.now() }) {
  let why = null;
  for (const source of sourceFiles(wowDir)) {
    const out = ingestFile(source, { wowDir, dataDir, log, now });
    if (out.store) return out.store;
    why = why || out.why;
  }
  if (why) log(why);
  return null;
}

// One SavedVariables file: the account's holds the price database, the
// per-character ones are usually stubs with nothing in them.
function ingestFile(source, { wowDir, dataDir, log = () => {}, now }) {
  const read = readSource(source.file);
  if (read.dbVersion === null && !read.realms.length) return { store: null };
  if (read.priceDatabaseOff) {
    return { why: 'Auctionator has its price database switched off: no auction house data to read.' };
  }
  if (read.dbVersion !== PRICE_DB_VERSION) {
    return { why: `Auctionator's price database is version ${read.dbVersion ?? '?'}, this app reads ${PRICE_DB_VERSION}: no auction house data.` };
  }
  if (!read.realms.length) return { store: null };
  const today = scanDay(now / 1000);
  const realms = {};
  let records = 0;
  let unread = 0;
  for (const realm of read.realms) {
    const one = parseRealm(realm.bytes, today);
    const count = Object.keys(one.items).length;
    if (!count) continue;
    realms[realm.key] = { count, items: one.items, scanned: one.parsed, unread: one.skipped };
    records += one.parsed;
    unread += one.skipped;
  }
  if (!Object.keys(realms).length) return { store: null };
  const store = {
    v: 1,
    source: path.basename(source.file),
    // Rounded once, here, so the store and the cache below disagree about
    // nothing: this number is compared against the file's own mtime.
    sourceMtimeMs: Math.round(source.mtimeMs),
    importedAt: new Date(now).toISOString(),
    scannedAt: read.scannedAt ? dayDate(scanDay(read.scannedAt)) : null,
    suffixes: readSuffixLabels(wowDir),
    realms,
    vendors: read.vendors,
  };
  writeFileAtomic(storeFile(dataDir), JSON.stringify(store));
  const where = Object.entries(realms).map(([key, one]) => `"${key}" (${one.count} items)`).join(', ');
  log(`Auction house: ${where}${store.scannedAt ? `, last scan ${store.scannedAt}` : ''} · vendor prices for ${Object.keys(read.vendors).length} items` +
    `${unread ? ` · ${unread} of ${records + unread} price records in a format this app does not read` : ''}.`);
  return { store };
}

let cache = { store: null, checked: 0 };

// The store for this question. The addon only writes its file on a reload or a
// logout, so the folder walk and the re-read run on a timer: inside that window,
// and as long as the file the store came from is untouched, a question costs a
// dictionary lookup and no file reads at all. Never throws: an unreadable file
// means no extra data, not a failed question.
export function loadPrices({ wowDir, dataDir, log = () => {}, now = Date.now() }) {
  try {
    if (!wowDir) return null;
    if (cache.store && now - cache.checked < RECHECK_MS) return withNames(cache.store, dataDir);
    cache.checked = now;
    const sources = sourceFiles(wowDir);
    // The store names the file it came from. As long as that file is still there
    // with the same date, the store on disk and the one in memory are both
    // current, and the per-character SavedVariables stubs that sit next to it
    // changing their dates costs a stat and nothing else.
    const current = cache.store && sources.some((one) =>
      Math.round(one.mtimeMs) === cache.store.sourceMtimeMs && path.basename(one.file) === cache.store.source);
    if (current) return withNames(cache.store, dataDir);
    const stored = readStore(dataDir);
    const onDisk = stored && sources.some((one) =>
      Math.round(one.mtimeMs) === stored.sourceMtimeMs && path.basename(one.file) === stored.source);
    cache = { store: onDisk ? stored : ingest({ wowDir, dataDir, log, now }), checked: now };
    return cache.store ? withNames(cache.store, dataDir) : null;
  } catch (e) {
    log(`Auction house data could not be read: ${String(e?.message || e).slice(0, 200)}`);
    cache = { store: null, checked: now };
    return null;
  }
}

// The store this app wrote, or null. A store from another version of this app is
// treated as absent rather than guessed at.
export function readStore(dataDir) {
  try {
    const store = JSON.parse(fs.readFileSync(storeFile(dataDir), 'utf8'));
    return store && store.v === 1 ? store : null;
  } catch {
    return null;
  }
}

// The store this app wrote, with the item names it learned, from disk only: this
// never touches the game's folder. The MCP child serves the same tool from the
// same files (see mcp.js), which is why reading them is worth its own function.
export function openStore(dataDir) {
  const store = readStore(dataDir);
  return store ? withNames(store, dataDir) : null;
}

// --- item names -------------------------------------------------------------

// The addon's database is keyed by item id alone: the names come from what the
// game showed us, and every question teaches us a few more. One dictionary for
// every realm, remembered between runs.
let names = { map: null, dirty: false, flushed: 0 };

function loadNames(dataDir) {
  if (!names.map) {
    try {
      names.map = JSON.parse(fs.readFileSync(namesFile(dataDir), 'utf8'));
    } catch {
      names.map = {};
    }
  }
  return names.map;
}

// --- the item names that ship with the app ----------------------------------

// The addon's database is numbers, and what the app learns from the player's own
// questions arrives one item at a time: without this, an install on its first day
// can give a price for 7,510 items and name none of them, which reads as an empty
// auction house (that is exactly what happened, see the note in lookup).
// data/item-catalog.txt is the id -> name table of the whole classic item space,
// built by scripts/build-item-catalog.mjs and embedded in the built program the
// way the guide and the icons are. It is a floor, never the last word: a name the
// game showed this player wins over its line for that item, every time.
let catalog = null;

// The file's own lines: an id, a tab, a name. A comment, a blank, or anything that
// is not an item is skipped, and a CRLF checkout (this repository is cloned with
// git's autocrlf on Windows) reads exactly like an LF one.
export function parseItemCatalog(text) {
  const map = Object.create(null);
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const tab = line.indexOf('\t');
    if (tab < 1) continue;
    const id = Number(line.slice(0, tab));
    const name = cleanName(line.slice(tab + 1));
    if (name && Number.isSafeInteger(id) && id > 0) map[id] = name;
  }
  return map;
}

export function itemNameCatalog() {
  if (!catalog) {
    try {
      catalog = parseItemCatalog(itemCatalogText());
    } catch {
      // No catalog is not a broken question: the app just knows fewer names, and
      // says so the way it says it for an item nobody has shown it yet.
      catalog = Object.create(null);
    }
  }
  return catalog;
}

const withNames = (store, dataDir) => ({ ...store, names: loadNames(dataDir) });

export function nameCount(dataDir) {
  return Object.keys(loadNames(dataDir)).length;
}

// The {itemId: name} pairs in one question's data: the bags, the bank, the gear,
// the links in the question, the auction house window, a quest's rewards. Pure,
// so the tool can use the names this very question carries as well as the ones
// remembered from earlier ones (see context-tools.js).
export function contextNames(context) {
  return walk(context, 0);
}

// Any object in the question's data that pairs an item id with a name counts:
// the bags, the bank, the gear, the links in the question, the auction house
// window, a quest's rewards.
export function rememberNames(context, { dataDir, now = Date.now() } = {}) {
  try {
    const map = loadNames(dataDir);
    const seen = contextNames(context);
    let changed = 0;
    for (const [id, name] of seen) {
      if (map[id] !== name) { map[id] = name; changed++; }
    }
    names.dirty = names.dirty || changed > 0;
    if (names.dirty && now - names.flushed >= NAME_FLUSH_MS) flushNames(dataDir, now);
    return changed;
  } catch {
    return 0;
  }
}

export function flushNames(dataDir = null, now = Date.now()) {
  if (!dataDir || !names.dirty) return false;
  writeFileAtomic(namesFile(dataDir), JSON.stringify(names.map || {}));
  names.dirty = false;
  names.flushed = now;
  return true;
}

function walk(value, depth, into = new Map()) {
  if (depth > 8 || !value || typeof value !== 'object') return into;
  if (Array.isArray(value)) {
    for (const one of value) walk(one, depth + 1, into);
    return into;
  }
  // Only an item id counts. `id` on its own is a quest, spell or achievement id
  // in the quest and recipe data the same question carries, and mapping that to
  // an item name would teach the app a wrong pairing.
  const id = Number(value.itemId ?? value.itemID);
  const name = typeof value.name === 'string' ? cleanName(value.name) : null;
  if (Number.isInteger(id) && id > 0 && name && !into.has(id)) into.set(id, name);
  for (const one of Object.values(value)) walk(one, depth + 1, into);
  return into;
}

// --- serving ----------------------------------------------------------------

// Realms by the name the player would say, biggest first.
export const realmNames = (store) => Object.entries(store?.realms || {})
  .sort((a, b) => b[1].count - a[1].count)
  .map(([key, value]) => ({ key, count: value.count }));

export function pickRealm(store, wanted) {
  const realms = realmNames(store);
  if (!realms.length) return null;
  if (wanted) {
    const q = normalizeText(String(wanted));
    const hit = realms.find((r) => normalizeText(r.key) === q) || realms.find((r) => normalizeText(r.key).includes(q));
    if (hit) return hit.key;
  }
  return realms[0].key;
}

// How the price moved over the days the addon saw: what makes this database
// worth more than a single number.
export function trend(record) {
  const points = (record?.hist || []).filter((p) => p.low > 0);
  if (points.length < 2) return null;
  const first = points[0];
  const last = points[points.length - 1];
  if (!first.low || first.low === last.low) return null;
  const pct = Math.round(((last.low - first.low) / first.low) * 100);
  if (!Number.isFinite(pct) || Math.abs(pct) < 2) return null;
  return `${pct > 0 ? '+' : ''}${pct}% over ${points.length} days`;
}

// --- answering get_prices -----------------------------------------------------

// One tool answer is for a model to read out loud, not a screen to fill: a few
// rows, each one saying what the thing is worth, how sure we are, and which way
// it is moving.
const MAX_ROWS = 25;
const MAX_SUFFIXES = 6;

// "gr:<item>:7" prices are per auction suffix, and the suffix numbers index the
// addon's label list. Two numbers can share a label ("of Intellect" appears twice
// in the list), so a repeated label carries its number to tell them apart.
function suffixPrices(variants, labels) {
  if (!variants) return null;
  const keys = Object.keys(variants);
  if (!keys.length) return null;
  const times = new Map();
  for (const key of keys) {
    const label = labels[Number(key) - 1] || `suffix ${key}`;
    times.set(label, (times.get(label) || 0) + 1);
  }
  const rows = keys
    .map((key) => {
      const label = labels[Number(key) - 1] || `suffix ${key}`;
      return { text: `${times.get(label) > 1 ? `${label} (#${key})` : label} ${money(variants[key])}`, price: variants[key] };
    })
    .sort((a, b) => a.price - b.price);
  const shown = rows.slice(0, MAX_SUFFIXES).map((one) => one.text);
  if (rows.length > shown.length) shown.push(`${rows.length - shown.length} more suffixes`);
  return shown;
}

function priceRow(id, one, name, { labels, vendors, days }) {
  const out = { id, price: money(one.price), copper: one.price };
  // The addon's database has no names in it: they come from items the player has
  // shown the app, so an id can be priced and still be unknown by name.
  out.name = typeof name === 'string' && name ? name : `item ${id} (this character has not seen it)`;
  if (one.available) out.available = one.available;
  if (one.ageDays !== null && one.ageDays !== undefined) {
    out.ageDays = one.ageDays;
    out.seen = one.ageDays === 0 ? 'today' : `${one.ageDays} day${one.ageDays === 1 ? '' : 's'} ago`;
  }
  const moved = trend(one);
  if (moved) out.trend = moved;
  if (vendors?.[id]) out.vendorPrice = money(vendors[id]);
  const suffixes = suffixPrices(one.variants, labels);
  if (suffixes) out.suffixPrices = suffixes;
  // The mean over the days we actually have, and how many that was. "What is the
  // four day average" is answerable on the second day the addon has written, as
  // long as the answer says it is a two day mean: what the model must not do is
  // call a missing day a missing market.
  const points = one.hist || [];
  const over = points.slice(-days).filter((p) => p.low > 0);
  if (over.length) {
    out.average = money(Math.round(over.reduce((sum, p) => sum + p.low, 0) / over.length));
    out.averageOf = `${over.length} day${over.length === 1 ? '' : 's'}`;
  }
  out.historyDays = points.length;
  if (points.length > 1) {
    out.history = points.slice(-days).map((p) => `${p.day} ${money(p.low)}${p.qty ? ` (${p.qty} up)` : ''}`);
  }
  return out;
}

const cleanLimit = (value, byDefault) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_ROWS, n) : byDefault;
};

const cleanAge = (value) => {
  if (value === null || value === undefined || `${value}`.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

// The tool's whole job in one function: take the store and the arguments, answer
// as compactly as possible, and say what it could not do rather than staying
// silent, because the model has to answer the player either way.
export function lookup(store, params = {}, options = {}) {
  const key = pickRealm(store, params.realm);
  const out = {
    realm: key,
    realms: realmNames(store).map((one) => `${one.key} (${one.count} items)`),
    lastScan: store?.scannedAt ?? null,
    prices: [],
  };
  const realm = key ? store?.realms?.[key] : null;
  if (!realm) {
    out.note = 'No auction house data on this computer: Auctionator is not installed, is switched off, or has not saved a scan since it was installed.';
    return out;
  }
  const labels = Array.isArray(store.suffixes) ? store.suffixes : [];
  // Three places a name can come from, best first: what this question carries
  // with it (its bags, its shift-clicked links, an open auction house window:
  // the item is on the screen this second), what this player has shown the app
  // before, and the table that ships with the app. The last one is what lets a
  // first-day install answer "what is Dreamfoil going for" instead of reporting
  // an item it cannot name as an item nobody is buying.
  const fresh = params.known && typeof params.known === 'object' ? params.known : {};
  const learned = store.names || {};
  const book = options.catalog && typeof options.catalog === 'object' ? options.catalog : itemNameCatalog();
  const nameOf = (id) => fresh[id] ?? learned[id] ?? book[id];
  const vendors = store.vendors || {};
  const maxAge = cleanAge(params.maxAgeDays);
  const limit = cleanLimit(params.limit, 10);
  const days = params.history === true ? 8 : 4;
  const stale = (one) => maxAge !== null && (one.ageDays ?? 9999) > maxAge;

  const ids = (Array.isArray(params.itemIds) ? params.itemIds : [params.itemIds])
    .map((one) => Number(one)).filter((one) => Number.isSafeInteger(one) && one > 0);
  const sort = String(params.sort || '').toLowerCase();

  let hits = [];
  if (ids.length) {
    // Named ids: the order the model asked in, with the ones the database does
    // not know listed separately so it can say so instead of guessing.
    const misses = [];
    for (const id of ids.slice(0, MAX_ROWS)) {
      const one = realm.items[id];
      if (one && !stale(one)) hits.push([id, one, nameOf(id)]);
      else misses.push(id);
    }
    if (misses.length) {
      out.notInDatabase = misses.map((id) => (nameOf(id) ? `${id} (${nameOf(id)})` : String(id)));
    }
  } else if (params.query) {
    const q = normalizeText(String(params.query)).trim();
    if (!q) {
      out.note = 'get_prices: say what to look for, e.g. "Flask of Supreme Mana", or pass item ids.';
      return out;
    }
    for (const [id, one] of Object.entries(realm.items)) {
      if (stale(one)) continue;
      const name = nameOf(Number(id));
      if (typeof name !== 'string' || !normalizeText(name).includes(q)) continue;
      hits.push([Number(id), one, name]);
    }
    // The name the player typed is the one they mean: an exact name wins over a
    // prefix, a prefix over a mention inside a longer name.
    const rank = (name) => {
      const n = normalizeText(name).trim();
      if (n === q) return 0;
      if (n.startsWith(q)) return 1;
      return 2;
    };
    if (sort === 'price' || sort === 'cheap') hits.sort((a, b) => a[1].price - b[1].price);
    else if (sort === 'value' || sort === 'expensive') hits.sort((a, b) => b[1].price - a[1].price);
    else if (sort === 'recent') hits.sort((a, b) => (a[1].ageDays ?? 9999) - (b[1].ageDays ?? 9999));
    else hits.sort((a, b) => rank(a[2]) - rank(b[2]) || a[2].length - b[2].length || a[1].price - b[1].price);
  } else if (sort) {
    // No item named: the whole market, sorted. Only worth doing when asked for.
    hits = Object.entries(realm.items).map(([id, one]) => [Number(id), one, nameOf(Number(id))]).filter(([, one]) => !stale(one));
    if (sort === 'recent' || sort === 'cheap') hits.sort((a, b) => (a[1].ageDays ?? 9999) - (b[1].ageDays ?? 9999) || b[1].price - a[1].price);
    else if (sort === 'price') hits.sort((a, b) => a[1].price - b[1].price);
    else hits.sort((a, b) => b[1].price - a[1].price);
  } else {
    out.note = 'get_prices: name an item ("Flask of Supreme Mana"), pass item ids, or ask for a sort ("expensive", "cheap", "recent").';
    return out;
  }

  // "The market has nothing" and "this app cannot read the name" are different
  // sentences, and mixing them up is how a priced herb gets reported as unpriced.
  // The first is a fact about the server; the second is a fact about us, and the
  // player can fix it in five seconds by shift-clicking the item.
  if (!hits.length) {
    // How many of the priced items a name could have found at all: the line
    // between "nothing is called that" and "nothing could have been found".
    const named = Object.keys(realm.items).reduce((n, id) => (nameOf(Number(id)) ? n + 1 : n), 0);
    const asked = String(params.query || '').slice(0, 60);
    out.note = params.query && !ids.length
      ? named
        ? `Nothing priced in "${key}" is called anything like "${asked}". ${realm.count.toLocaleString('en-US')} items are priced there and ${named.toLocaleString('en-US')} of them by name; the rest are items nothing has named yet (this server's own), so the item the player means may be one of those: that is not proof of an empty market. Try a shorter word, ask the player to shift-click it, or pass itemIds.`
        : `No match for "${asked}", and this app cannot name any of the ${realm.count} priced items in "${key}": its shipped item name table did not load and it has not been shown anything yet. That is a fault here, not an empty market. Ask the player to shift-click the item, or pass itemIds if the question already names one.`
      : `Nothing in "${key}" matches${maxAge !== null ? ` prices from the last ${maxAge} day${maxAge === 1 ? '' : 's'}` : ''} (${realm.count} items priced, ${named.toLocaleString('en-US')} of them known by name).`;
    return out;
  }

  out.found = hits.length;
  const shown = hits.slice(0, limit);
  out.prices = shown.map(([id, one, name]) => priceRow(id, one, name, { labels, vendors, days }));
  if (hits.length > shown.length) out.more = `${hits.length - shown.length} more matches: narrow the search or raise limit.`;
  if (out.prices.some((one) => String(one.name).startsWith('item '))) {
    out.nameNote = 'Names come from items this character has had in hand, so an item can be priced and still be unnamed here.';
  }
  if (maxAge !== null) out.staleNote = `Only prices from the last ${maxAge} day${maxAge === 1 ? '' : 's'} kept, of ${realm.count} items.`;
  return out;
}
