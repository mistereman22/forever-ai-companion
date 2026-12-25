// The auction house store: Auctionator's SavedVariables file in, a queryable
// store out. The fixtures here are the real shapes (a CBOR map of price records
// inside a Lua string literal), written out to a folder laid out like WoW's.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  dayDate, ingest, loadPrices, lookup, money, openStore, parseRealm, readSource,
  readSuffixLabels, rememberNames, scanDay, flushNames,
} from '../src/ah-store.js';
import { cleanName, indexFile } from '../src/item-names.js';
import { contextServer } from '../src/context-tools.js';

// --- a small CBOR writer, so the fixtures are bytes, not hopes ---------------

const head = (major, n) => n < 24 ? [(major << 5) | n]
  : n < 256 ? [(major << 5) | 24, n]
  : n < 65536 ? [(major << 5) | 25, n >> 8, n & 0xff]
  : [(major << 5) | 26, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

// Strings become byte strings, because that is what WoW writes for Lua strings.
function cbor(value) {
  if (Number.isInteger(value) && value >= 0) return head(0, value);
  if (typeof value === 'string') { const b = [...Buffer.from(value, 'latin1')]; return [...head(2, b.length), ...b]; }
  if (Array.isArray(value)) return [...head(4, value.length), ...value.flatMap(cbor)];
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    return [...head(5, entries.length), ...entries.flatMap(([k, v]) => [...cbor(k), ...cbor(v)])];
  }
  throw new Error(`fixture cannot encode ${String(value)}`);
}
const doc = (value) => Buffer.from(cbor(value));

// Every byte as \ddd: unambiguous for Lua and for the reader.
const luaStringLiteral = (bytes) => `"${[...bytes].map((b) => `\\${String(b).padStart(3, '0')}`).join('')}"`;

// --- the days the addon counts by --------------------------------------------

test('days are the player\'s own calendar days', () => {
  // The addon's SCAN_DAY_0 is local midnight of Jan 1 2020 (Constants/Main.lua),
  // so day 0 is that date whatever timezone the computer is in, and so is any day
  // built from a timestamp on it.
  assert.equal(dayDate(0), '2020-01-01');
  const noon = new Date(2026, 11, 22, 12, 0, 0).getTime() / 1000;
  assert.equal(dayDate(scanDay(noon)), '2026-12-22');
  const justAfterMidnight = new Date(2026, 11, 22, 0, 5, 0).getTime() / 1000;
  assert.equal(dayDate(scanDay(justAfterMidnight)), '2026-12-22', 'half past midnight is still that day');
});

test('money is written the way the addon writes it', () => {
  assert.equal(money(0), '0g 0s 0c');
  assert.equal(money(36666), '3g 66s 66c');
  assert.equal(money(10000), '1g 0s 0c');
  assert.equal(money(null), null);
  assert.equal(money(-5), null);
});

// --- the realm document -------------------------------------------------------

const realmDoc = doc({
  'gr:14950:2': { a: { 2547: 1 }, h: { 2547: 36666 }, m: 36666 },
  'gr:14950:3': { a: { 2547: 2 }, h: { 2547: 41000 }, m: 41000 },
  '15408': { a: { 2545: 4012, 2547: 1584 }, h: { 2545: 920, 2547: 1228 }, m: 1228 },
  version: 2,
});

test('a realm document reads, both key shapes and its own metadata', () => {
  const out = parseRealm(realmDoc, 2547);
  assert.equal(out.parsed, 3, 'two gear records and one for the material');
  assert.equal(out.skipped, 0);
  assert.equal(out.meta, 1, '"version" is the map\'s bookkeeping, not a price');
  assert.deepEqual(Object.keys(out.items).sort(), ['14950', '15408']);
  assert.deepEqual(out.items['15408'].entries, [{ suffix: null, price: 1228, available: 1584, ageDays: 0 }],
    'the material has one entry: its own price, the quantity on sale that day, its own age');
});

test('gear keeps one entry per suffix, cheapest first, with nothing merged', () => {
  const out = parseRealm(realmDoc, 2547);
  assert.deepEqual(out.items['14950'].entries, [
    { suffix: 2, price: 36666, available: 1, ageDays: 0 },
    { suffix: 3, price: 41000, available: 2, ageDays: 0 },
  ], 'both suffixes, in price order, each keeping the quantity written on its own record');
});

test('an item\'s own record is one entry beside its suffixes, never the one that answers', () => {
  // This is the mistake the whole shape used to make: the bare id is Auctionator's
  // summary of the family (its cheapest buyout and how many it counted), so quoting it
  // for an item the player named by suffix undercuts the real price. Both records are
  // kept and neither is chosen for the model.
  const withOwn = doc({
    'gr:2819:3': { a: { 2547: 9 }, h: { 2547: 500 }, m: 500 },
    '2819': { a: { 2547: 1 }, h: { 2547: 9900 }, m: 9900 },
  });
  assert.deepEqual(parseRealm(withOwn, 2547).items['2819'].entries, [
    { suffix: 3, price: 500, available: 9, ageDays: 0 },
    { suffix: null, price: 9900, available: 1, ageDays: 0 },
  ]);
});

test('nothing is merged across an item\'s records', () => {
  // The old store summed three suffixes into one phantom day - a low of 100, a high of
  // 900 and eight items that no auction house ever had. Twelve records stay twelve
  // records: two on the first day, one on the second.
  const same = doc({
    'gr:25:1': { h: { 2547: 100 }, a: { 2547: 3 }, m: 100 },
    'gr:25:2': { h: { 2547: 900 }, a: { 2547: 5 }, m: 900 },
    'gr:25:3': { h: { 2546: 50 }, a: { 2546: 1 }, m: 50 },
  });
  const item = parseRealm(same, 2547).items['25'];
  assert.deepEqual(item.entries.map((one) => one.price), [50, 100, 900], 'cheapest first');
  assert.deepEqual(item.entries.map((one) => one.available), [1, 3, 5], 'three items, never eight');
});

test('a damaged document costs records, not the app', () => {
  for (const cut of [1, 5, 9, 20, realmDoc.length - 1]) {
    const out = parseRealm(realmDoc.subarray(0, cut), 2547);
    assert.ok(out.parsed <= 3 && out.skipped >= 0, `cut at ${cut} still answered`);
  }
  assert.deepEqual(parseRealm(Buffer.from([0x00]), 2547), { items: {}, parsed: 0, skipped: 0, meta: 0 });
  assert.deepEqual(parseRealm(Buffer.alloc(0), 2547).items, {});
  // A header claiming more entries than the bytes hold must end, not spin.
  const greedy = Buffer.concat([Buffer.from([0xb9, 0xff, 0xff]), realmDoc.subarray(1)]);
  assert.equal(parseRealm(greedy, 2547).parsed, 3);
});

test('records without a price are not records', () => {
  const out = parseRealm(doc({ '15408': { a: {}, h: {}, m: 0 }, '15409': { m: 5 } }), 2547);
  assert.equal(out.skipped, 1, 'a price of zero is no price');
  assert.deepEqual(out.items['15409'].entries, [{ suffix: null, price: 5, available: null, ageDays: null }],
    'a record with no day maps says so rather than inventing one');
});

test('a key written twice keeps the fresher record, not a second row', () => {
  // A CBOR map whose declared entries repeat a key: what a file that was written
  // twice over would look like. The item must still be quoted once, by the newer day.
  const map = (...flat) => {
    const bytes = [...head(5, flat.length / 2)];
    for (let i = 0; i < flat.length; i += 2) bytes.push(...cbor(flat[i]), ...cbor(flat[i + 1]));
    return Buffer.from(bytes);
  };
  const older = { h: { 2545: 100 }, a: { 2545: 2 }, m: 100 };
  const newer = { h: { 2547: 1228 }, a: { 2547: 4 }, m: 1228 };
  for (const one of [map('15408', older, '15408', newer), map('15408', newer, '15408', older)]) {
    const out = parseRealm(one, 2547);
    assert.equal(out.items['15408'].entries.length, 1, 'the same item is not quoted twice because a file was written twice');
    assert.deepEqual(out.items['15408'].entries[0], { suffix: null, price: 1228, available: 4, ageDays: 0 }, 'the fresher of the two, either order');
  }
});

// --- the file it lives in -----------------------------------------------------

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-store-test-'));
const wowDir = path.join(tmp, 'wow');
const savedVars = path.join(wowDir, 'WTF', 'Account', '348892360#1', 'SavedVariables');
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(savedVars, { recursive: true });
fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns', 'Auctionator', 'Data_Forever'), { recursive: true });

const sourceFile = path.join(savedVars, 'Auctionator.lua');
// WoW writes these with CRLF, and the byte order mark matters: this is the shape
// the real file has.
const sourceText = [
  '-- Generated by Mac',
  'AUCTIONATOR_SAVEDVARS = {',
  '["no_price_database"] = false,',
  '["TimeOfLastBrowseScan"] = 1797958692,',
  '}',
  'AUCTIONATOR_PRICE_DATABASE = {',
  '["__dbversion"] = 8,',
  `["PvP Horde"] = ${luaStringLiteral(realmDoc)},`,
  '}',
  'AUCTIONATOR_VENDOR_PRICE_CACHE = {',
  '["15408"] = 123.0,',
  '["14950"] = 2500.0,',
  '}',
  '',
].join('\r\n');
fs.writeFileSync(sourceFile, sourceText, 'latin1');
fs.writeFileSync(path.join(wowDir, 'Interface', 'AddOns', 'Auctionator', 'Data_Forever', 'Suffixes.lua'),
  'Auctionator.Utilities.SuffixLabels = {\n"of Intellect",\n"of the Bear",\n"of the Eagle",\n}\n', 'latin1');

test('the addon\'s file is read out of the Lua', () => {
  const read = readSource(sourceFile);
  assert.equal(read.dbVersion, 8);
  assert.equal(read.priceDatabaseOff, false);
  assert.equal(read.scannedAt, 1797958692);
  assert.deepEqual(Object.keys(read.vendors).sort(), ['14950', '15408']);
  assert.equal(read.vendors['15408'], 123);
  assert.equal(read.realms.length, 1);
  assert.equal(read.realms[0].key, 'PvP Horde');
  assert.ok(read.realms[0].bytes.equals(realmDoc), 'the escapes come back as the exact bytes in');
});

test('a stub file, an off switch and a wrong version all say so', () => {
  const other = path.join(path.dirname(sourceFile), 'Other.lua');
  const write = (text) => fs.writeFileSync(other, text, 'latin1');
  write('-- Generated by Mac\r\nAUCTIONATOR_CONFIG = {\r\n}\r\n');
  assert.equal(readSource(other).dbVersion, null);
  assert.deepEqual(readSource(other).realms, []);

  write('AUCTIONATOR_CONFIG = {\r\n["no_price_database"] = true,\r\n}\r\nAUCTIONATOR_PRICE_DATABASE = {\r\n["__dbversion"] = 8,\r\n}\r\n');
  assert.equal(readSource(other).priceDatabaseOff, true);

  write('AUCTIONATOR_PRICE_DATABASE = {\r\n["__dbversion"] = 9,\r\n}\r\n');
  assert.equal(readSource(other).dbVersion, 9);

  const logs = [];
  assert.deepEqual(ingest({ wowDir: path.join(tmp, 'nowhere'), dataDir, log: (m) => logs.push(m) }),
    { store: null, note: 'not-installed' },
    'no WoW folder at all: no data, no error, and get_prices is told it is not installed');
  assert.deepEqual(logs, []);
});

test('the off switch is found wherever the game wrote it', () => {
  // SavedVariables writes its globals in no guaranteed order: the price database,
  // a couple of megabytes, can sit before the addon's settings, where the switch
  // lives. A window over the head of the file misses it there.
  const late = path.join(path.dirname(sourceFile), 'Late.lua');
  const pad = '["padding"] = "' + 'x'.repeat(24000) + '",';
  const withSavedVars = (flag) => fs.writeFileSync(late, [
    'AUCTIONATOR_PRICE_DATABASE = {',
    '["__dbversion"] = 8,',
    pad,
    '}',
    'AUCTIONATOR_SAVEDVARS = {',
    `["no_price_database"] = ${flag},`,
    '}',
    '',
  ].join('\r\n'), 'latin1');

  withSavedVars('true');
  assert.equal(readSource(late).priceDatabaseOff, true, 'the switch past the old 20 KB window is still found');
  withSavedVars('false');
  assert.equal(readSource(late).priceDatabaseOff, false, 'and it reads false when the database is on');

  // No SavedVars global at all: the whole file is searched, not just its head
  // (the stub above keeps the same fallback for a small file).
  fs.writeFileSync(late, [
    'AUCTIONATOR_PRICE_DATABASE = {',
    '["__dbversion"] = 8,',
    pad,
    '}',
    'AUCTIONATOR_CONFIG = {',
    '["no_price_database"] = true,',
    '}',
    '',
  ].join('\r\n'), 'latin1');
  assert.equal(readSource(late).priceDatabaseOff, true);
});

test('a version this app does not know is still parsed, and the answer says so', () => {
  // The gate is soft: the CBOR walk resyncs past records it does not read, so
  // a newer Auctionator file usually still yields a usable market. The store
  // keeps the observed dbVersion, the log says the versions differ, and every
  // lookup carries it too.
  const wowDir9 = path.join(tmp, 'wow-v9');
  const savedVars9 = path.join(wowDir9, 'WTF', 'Account', '348892360#1', 'SavedVariables');
  const dataDir9 = path.join(tmp, 'data-v9');
  fs.mkdirSync(savedVars9, { recursive: true });
  fs.writeFileSync(path.join(savedVars9, 'Auctionator.lua'), [
    'AUCTIONATOR_PRICE_DATABASE = {',
    '["__dbversion"] = 9,',
    `["PvP Horde"] = ${luaStringLiteral(realmDoc)},`,
    '}',
    '',
  ].join('\r\n'), 'latin1');
  const logs = [];
  const { store } = ingest({ wowDir: wowDir9, dataDir: dataDir9, log: (m) => logs.push(m) });
  assert.ok(store, 'a database from a version this app has never seen is not thrown away');
  assert.equal(store.dbVersion, 9);
  assert.equal(store.realms['PvP Horde'].count, 2);
  assert.match(logs.join('\n'), /version 9[\s\S]*this app reads 8/);

  const out = lookup(openStore(dataDir9), { itemIds: [15408] });
  assert.equal(out.prices.length, 1, 'the prices answer anyway');
  assert.equal(out.dbVersion, 9);
  assert.match(out.versionNote, /version 9[\s\S]*version 8/);
});

test('a version whose records do not parse says exactly that, with both numbers', () => {
  const wowDirBad = path.join(tmp, 'wow-v7');
  const savedVarsBad = path.join(wowDirBad, 'WTF', 'Account', '348892360#1', 'SavedVariables');
  const dataDirBad = path.join(tmp, 'data-v7');
  fs.mkdirSync(savedVarsBad, { recursive: true });
  fs.writeFileSync(path.join(savedVarsBad, 'Auctionator.lua'), [
    'AUCTIONATOR_PRICE_DATABASE = {',
    '["__dbversion"] = 7,',
    `["PvP Horde"] = ${luaStringLiteral(Buffer.from('not a CBOR price document at all'))},`,
    '}',
    '',
  ].join('\r\n'), 'latin1');
  const logs = [];
  assert.deepEqual(ingest({ wowDir: wowDirBad, dataDir: dataDirBad, log: (m) => logs.push(m) }),
    { store: null, note: 'mismatch:7' });
  assert.match(logs.join('\n'), /version 7.*this app reads 8.*none of it parsed/);
  assert.deepEqual(openStore(dataDirBad), { pricesNote: 'mismatch:7' }, 'the MCP child reads the same reason');
});

test('a one-record realm document of 13 bytes is read and stored', () => {
  const tiny = doc({ '15408': { m: 300 } });
  assert.equal(tiny.length, 13, 'one map header, one item key, one record: the whole realm');
  const wowDirTiny = path.join(tmp, 'wow-tiny');
  const savedVarsTiny = path.join(wowDirTiny, 'WTF', 'Account', '348892360#1', 'SavedVariables');
  const dataDirTiny = path.join(tmp, 'data-tiny');
  fs.mkdirSync(savedVarsTiny, { recursive: true });
  const tinyFile = path.join(savedVarsTiny, 'Auctionator.lua');
  fs.writeFileSync(tinyFile, [
    'AUCTIONATOR_PRICE_DATABASE = {',
    '["__dbversion"] = 8,',
    `["PvP Horde"] = ${luaStringLiteral(tiny)},`,
    '}',
    '',
  ].join('\r\n'), 'latin1');
  assert.equal(readSource(tinyFile).realms.length, 1, 'readSource keeps the tiny literal for the parser');
  const { store } = ingest({ wowDir: wowDirTiny, dataDir: dataDirTiny, log: () => {} });
  assert.equal(store.realms['PvP Horde'].count, 1, 'the one priced item lands in the store');
  assert.equal(openStore(dataDirTiny).realms['PvP Horde'].items['15408'].entries[0].price, 300);
});

test('realm documents that do not parse are not called an empty database', () => {
  const wowDirBad2 = path.join(tmp, 'wow-unreadable');
  const savedVarsBad2 = path.join(wowDirBad2, 'WTF', 'Account', '348892360#1', 'SavedVariables');
  const dataDirBad2 = path.join(tmp, 'data-unreadable');
  fs.mkdirSync(savedVarsBad2, { recursive: true });
  fs.writeFileSync(path.join(savedVarsBad2, 'Auctionator.lua'), [
    'AUCTIONATOR_PRICE_DATABASE = {',
    '["__dbversion"] = 8,',
    `["PvP Horde"] = ${luaStringLiteral(Buffer.from('not a CBOR price document at all'))},`,
    '}',
    '',
  ].join('\r\n'), 'latin1');
  const logs = [];
  assert.deepEqual(ingest({ wowDir: wowDirBad2, dataDir: dataDirBad2, log: (m) => logs.push(m) }),
    { store: null, note: 'unreadable' },
    'saved realm documents that all fail to parse must not wear the "has saved no prices yet" note');
  assert.match(logs.join('\n'), /holds 1 realm document and this app parsed none of them/);
  assert.deepEqual(openStore(dataDirBad2), { pricesNote: 'unreadable' });
});

test('a missing or unusable database names its situation to the tool', async () => {
  // Each reason a store can be absent gets its own sentence, and they must not
  // collapse into one another.
  const answered = async (note) => (await contextServer({ id: 'q', context: {} }, { prices: { pricesNote: note } })
    .call('get_prices', { query: 'Thorium' }));
  assert.match(await answered('not-installed'), /Auctionator is not installed/);
  assert.match(await answered('off'), /price database is switched off/);
  assert.match(await answered('empty'), /has saved no prices yet/);
  assert.match(await answered('unreadable'), /none of it was in a shape this app could parse/);
  const mismatch = await answered('mismatch:9');
  assert.match(mismatch, /version 9/);
  assert.match(mismatch, /version 8/);
  // With no note at all (no WoW folder to ask), the all-ones sentence remains.
  assert.match(await contextServer({ id: 'q', context: {} }).call('get_prices', { query: 'Thorium' }),
    /no price database on this computer/);

  // The same reasons are visible in the index, not only in the tool's answer.
  assert.match(await contextServer({ id: 'q', context: {} }, { prices: { pricesNote: 'off' } })
    .call('get_context_index'), /price database is switched off/);
});

test('ingest writes a store the tool can answer from', () => {
  const logs = [];
  // Pinned to the day the fixture's records are dated (2547 = 2026-12-22), the same way every
  // parseRealm call above is handed 2547 explicitly: with the real clock the records would age one
  // day every calendar day and their age would stop matching what the tests ask for.
  const now = new Date(2026, 11, 22, 12, 0, 0).getTime();
  const { store } = ingest({ wowDir, dataDir, log: (m) => logs.push(m), now });
  assert.ok(store);
  assert.equal(store.v, 2);
  assert.equal(store.source, 'Auctionator.lua');
  assert.equal(store.scannedAt, '2026-12-22', 'the day the addon last browsed, in the player\'s calendar');
  assert.deepEqual(store.suffixes, ['of Intellect', 'of the Bear', 'of the Eagle']);
  assert.equal(store.realms['PvP Horde'].count, 2);
  assert.equal(store.realms['PvP Horde'].unread, 0);
  assert.match(logs.join('\n'), /PvP Horde.*2 items.*vendor prices for 2 items/);
  assert.ok(fs.existsSync(path.join(dataDir, 'prices', 'auction-house.json')));

  const again = loadPrices({ wowDir, dataDir, log: () => {} });
  assert.equal(again.realms['PvP Horde'].count, 2, 'the second read comes from the same store');
  assert.equal(openStore(dataDir).realms['PvP Horde'].count, 2, 'the MCP child reads the same file');
});

test('prices answer by name, by id, and by what is missing', () => {
  assert.equal(rememberNames({
    inventory: [
      { itemId: 14950, name: 'Silver Hand Gauntlets' },
      { itemId: 15408, name: 'Thorium Bar' },
      { itemId: 99, name: '|cffffffffColourless|r' },
      { itemId: 98, name: 'Braces {{brace}}' },
      { itemId: 97, name: '12345' },
    ],
    quests: [{ id: 1073, name: 'A Quest' }],
  }, { dataDir }), 2, 'only item ids with clean names count');
  flushNames(dataDir);

  const store = openStore(dataDir);
  const byName = lookup(store, { query: 'thorium' });
  assert.equal(byName.realm, 'PvP Horde', 'the answer says which price list it used');
  assert.deepEqual([byName.matched, byName.returned, byName.entriesReturned], [1, 1, 1]);
  assert.equal(byName.prices.length, 1);
  assert.equal(byName.prices[0].id, 15408, 'ids come back as numbers');
  assert.equal(byName.prices[0].name, 'Thorium Bar');
  assert.deepEqual(byName.prices[0].entries, [
    { suffix: null, price: '0g 12s 28c', copper: 1228, available: 1584, seen: 'today' },
  ], 'a material is one entry: the addon\'s summary for it, with its own quantity');
  assert.equal(byName.prices[0].vendorPrice, '0g 1s 23c');

  const byId = lookup(store, { itemIds: [14950] });
  assert.equal(byId.prices[0].name, 'Silver Hand Gauntlets');
  assert.deepEqual(byId.prices[0].entries, [
    { suffix: 'of the Bear', price: '3g 66s 66c', copper: 36666, available: 1, seen: 'today' },
    { suffix: 'of the Eagle', price: '4g 10s 0c', copper: 41000, available: 2, seen: 'today' },
  ], 'suffix numbers rendered with the addon\'s own labels, cheapest first, each with its own quantity');
  assert.equal(byId.prices[0].vendorPrice, '0g 25s 0c');
  assert.deepEqual(byId.notInDatabase, undefined);

  const missing = lookup(store, { itemIds: [123456] });
  assert.deepEqual(missing.notInDatabase, ['123456']);
  assert.deepEqual(missing.prices, []);
  assert.match(missing.note, /no record for them/);

  assert.match(lookup(store, {}).note, /say what to look for/);
  assert.match(lookup(null, { query: 'x' }).note, /No auction house data/);
  assert.equal(lookup(store, { query: 'zzzz nothing' }).prices.length, 0);
  assert.equal(lookup(store, { query: 'Thorium', limit: 1 }).prices.length, 1);
});

test('the price of the suffix the player named is in the answer, and the item keeps its own name', () => {
  // The bug this pins, from the player's own file: the auction house said "Gryphon Mail
  // Pauldrons of the Tiger" was 2g and the app answered 1g 0s 40c, because the answer
  // was Auctionator's summary for every pauldron of that kind, printed under the Tiger's
  // name. So: the Tiger's own record has to be there, with its own quantity and age, and
  // the item's name must not be one of its suffixes.
  const labels = Array.from({ length: 13 }, (unused, i) => (i === 11 ? 'of the Tiger' : `of Suffix ${i + 1}`));
  const store = {
    v: 2,
    suffixes: labels,
    vendors: { 15628: 2500 },
    names: { 15628: 'Gryphon Mail Pauldrons of the Tiger' },
    catalog: {},
    realms: {
      'PvP Horde': {
        count: 1,
        items: {
          15628: { entries: [
            { suffix: null, price: 10040, available: 12, ageDays: 1 },
            { suffix: 12, price: 20000, available: 1, ageDays: 3 },
            { suffix: 13, price: 41786, available: 1, ageDays: 1 },
          ] },
        },
      },
    },
  };

  const asked = lookup(store, { query: 'Gryphon Mail Pauldrons of the Tiger' });
  assert.equal(asked.matched, 1, 'a question that repeats the whole tooltip still finds the item');
  assert.equal(asked.prices[0].name, 'Gryphon Mail Pauldrons', 'the item, never one of its suffixes');
  assert.deepEqual(asked.prices[0].entries.map((one) => one.price), ['1g 0s 40c', '2g 0s 0c', '4g 17s 86c'],
    'cheapest first: the family summary beside the specific items, not instead of them');
  assert.deepEqual(asked.prices[0].entries.find((one) => one.suffix === 'of the Tiger'), {
    suffix: 'of the Tiger', price: '2g 0s 0c', copper: 20000, available: 1, seen: '3 days ago',
  }, 'that suffix\'s quantity and age, not the family\'s');
  assert.equal(asked.prices[0].vendorPrice, '0g 25s 0c');

  // The install's own name is a name, not a name with a suffix glued on: 47 of this
  // player's 25,230 item names end in something that is also a suffix label.
  const named = { ...store, catalog: { 15628: 'Gryphon Mail Pauldrons of the Tiger' } };
  assert.equal(lookup(named, { itemIds: [15628] }).prices[0].name, 'Gryphon Mail Pauldrons of the Tiger',
    'when this player\'s game calls this very id that, the words stay');

  // A bare suffix is a stat line and not an item: 921 items on a real realm have one,
  // so the answer says what is missing rather than showing ten of them at random.
  const bare = lookup(store, { query: 'of the Tiger' });
  assert.equal(bare.prices.length, 0);
  assert.match(bare.note, /1 priced item has a suffix matching "of the Tiger"/);
  assert.match(bare.note, /a suffix is not an item/);
});

test('a broad search says what it left out and never cuts an item in half', () => {
  const items = {};
  const book = {};
  for (let id = 1; id <= 25; id++) {
    items[id] = { entries: [{ suffix: null, price: id * 1000, available: 1, ageDays: 0 }] };
    book[id] = `Ring ${id}`;
  }
  const store = { v: 2, suffixes: [], vendors: {}, names: {}, catalog: book, realms: { 'PvP Horde': { count: 25, items } } };
  const wide = lookup(store, { query: 'Ring' });
  assert.equal(wide.matched, 25);
  assert.equal(wide.returned, 10, 'the default ten');
  assert.match(wide.more, /Only 10 of the 25 matching items/);
  assert.match(wide.more, /not everything the auction house has/);
  assert.equal(lookup(store, { query: 'Ring', limit: 99 }).returned, 20, 'and twenty at most');
  assert.ok(wide.prices.every((one) => one.entries.length === 1), 'every item that came is complete');

  // The entry cap drops whole items from the end, so the cheapest and the dearest
  // entry of anything in the answer are both there. That is the failure that made a 4g
  // suffix look like a 1g one.
  const forty = Object.fromEntries([...Array(30)].map((unused, i) => [
    i + 1, { entries: [...Array(40)].map((unused2, s) => ({ suffix: s + 1, price: 1000 + s, available: 1, ageDays: 0 })) },
  ]));
  const book30 = Object.fromEntries([...Array(30)].map((unused, i) => [i + 1, `Ring ${i + 1}`]));
  const wide2 = { ...store, catalog: book30, realms: { 'PvP Horde': { count: 30, items: forty } } };
  const capped = lookup(wide2, { query: 'Ring', limit: 20 });
  assert.equal(capped.matched, 30);
  assert.ok(capped.entriesReturned <= 250, `${capped.entriesReturned} entries: the cap held`);
  assert.ok(capped.entriesReturned >= 200, 'and the answer is still a real sample');
  assert.ok(capped.prices.every((one) => one.entries.length === 40), 'no item arrived with its tail cut off');
  assert.ok(capped.prices.every((one) => one.entries[0].price === '0g 10s 0c' && one.entries[39].price === '0g 10s 39c'));
  assert.match(capped.more, /Only \d+ of the 30/);
});

test('a fresh install names items from the index it read off this player\'s install', () => {
  // The seam the app uses: item-names.js reads the game's own item table, leaves it in
  // this app's data folder, and the price tool reads it back from there. Written here as
  // JSON, because what is under test is the reading - test/item-names.test.js is the one
  // that reads it out of a game.
  const book = { 15408: 'Heavy Scorpid Scale', 14950: 'Silver Hand Gauntlets' };
  const file = indexFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, build: 71619, names: book }));

  const store = openStore(dataDir);
  assert.deepEqual({ ...store.catalog }, book, 'openStore brings the install index with it');

  // The two items this fixture prices are ordinary classic ids, so an install that
  // has never been shown anything still names them - which is the whole point.
  const fresh = { ...store, names: {} };
  const byIndex = lookup(fresh, { query: 'scorpid' });
  assert.equal(byIndex.prices.length, 1);
  assert.equal(byIndex.prices[0].id, 15408);
  assert.equal(byIndex.prices[0].name, 'Heavy Scorpid Scale', "the install's own name for that id");

  // What the player was shown wins over the install, item by item: this install was
  // told 15408 is "Thorium Bar", and that is the name it answers with and searches
  // by, even though its own game files call that id something else.
  const learned = lookup(store, { query: 'thorium' });
  assert.equal(learned.prices.length, 1);
  assert.equal(learned.prices[0].name, 'Thorium Bar');
  assert.equal(lookup(store, { itemIds: [15408] }).prices[0].name, 'Thorium Bar');

  // And the item in this very question beats both: it is on the screen now.
  const onScreen = lookup(fresh, { itemIds: [15408], known: { 15408: 'Obsidian Bar' } });
  assert.equal(onScreen.prices[0].name, 'Obsidian Bar');

  // An index that is not there is not a broken question: fewer names, and it says so.
  fs.rmSync(file);
  assert.deepEqual({ ...openStore(dataDir).catalog }, {}, 'no index file, no book, no complaint');
});

test('a name it cannot match says what it could name, not "the market is empty"', () => {
  const store = openStore(dataDir);
  // Every priced item here has a name by now, so a miss is a spelling problem
  // or an item nothing has named: the note says which of the two by counting what
  // could have matched.
  const note = lookup(store, { query: 'ZZZZnothing' }).note;
  assert.match(note, /2 items are priced there, 2 of them by name/);
  assert.match(note, /not proof of an empty market/);
  assert.match(note, /Try a shorter word/);

  // The other case, the one that started all this: nothing can be named at all.
  // Then the app says the fault is its own and never mentions the market.
  const blind = { ...store, names: {}, catalog: {} };
  const lost = lookup(blind, { query: 'Dreamfoil' });
  assert.equal(lost.prices.length, 0);
  assert.match(lost.note, /cannot name any of the 2 priced items/);
  assert.match(lost.note, /could not read the names from this player's own game files/);
  assert.match(lost.note, /fault here, not an empty market/);
});

test('an answer carries no price, average or trend of its own', () => {
  // Nothing is chosen for the model any more: the first version had an item-level
  // price, an average, a trend and a history merged across an item's suffixes, and every
  // one of them was a number the player had not seen on screen. An item row is its id,
  // its name, what a vendor pays for it, and its entries.
  const out = lookup(openStore(dataDir), { itemIds: [15408] });
  assert.deepEqual(out.prices[0].entries, [{ suffix: null, price: '0g 12s 28c', copper: 1228, available: 1584, seen: 'today' }]);
  assert.equal(JSON.stringify(out).includes('average'), false);
  assert.equal(JSON.stringify(out).includes('trend'), false);
  assert.equal(JSON.stringify(out).includes('history'), false);
});

test('the tool serves it, and says so when there is nothing', async () => {
  const withStore = contextServer({ id: 'q1', context: {} }, { prices: openStore(dataDir), priceDataDir: dataDir });
  const index = await withStore.call('get_context_index');
  assert.match(index, /get_prices serves "PvP Horde" \(2 items\)/);
  const answer = await withStore.call('get_prices', { query: 'Gauntlets' });
  const [header, json] = answer.split('\n');
  assert.match(header, /Auctionator, last scan 2026-12-22/);
  assert.equal(JSON.parse(json).prices[0].name, 'Silver Hand Gauntlets');
  assert.equal(withStore.priceDataDir(), dataDir, 'the MCP child gets the folder, not the megabytes');

  const empty = contextServer({ id: 'q2', context: {} }, {});
  assert.match(await empty.call('get_prices', { query: 'anything' }), /no price database on this computer/);
  assert.match(await empty.call('get_context_index'), /get_prices has no data on this computer/);

  // Names the question itself carries reach the tool without waiting for anything
  // to be remembered: this is the item on screen, so it is an id right now.
  const blind = { ...openStore(dataDir), names: {} };
  const fromScreen = contextServer(
    { id: 'q3', context: { inventory: [{ itemId: 15408, name: 'Thorium Bar', count: 4 }] } },
    { prices: blind },
  );
  const answer2 = await fromScreen.call('get_prices', { query: 'Thorium' });
  assert.equal(JSON.parse(answer2.split('\n')[1]).prices[0].id, 15408);
});

test('suffix labels come from the addon\'s data, and are optional', () => {
  assert.deepEqual(readSuffixLabels(wowDir), ['of Intellect', 'of the Bear', 'of the Eagle']);
  assert.deepEqual(readSuffixLabels(path.join(tmp, 'nowhere')), []);
});

test('one realm is picked by name, the largest otherwise', () => {
  const store = { realms: { 'PvP Horde': { count: 2 }, 'Normal Alliance': { count: 9000 } } };
  assert.equal(lookup(store, {}).realm, 'Normal Alliance');
  assert.equal(lookup(store, { realm: 'pvp horde' }).realm, 'PvP Horde');
  assert.equal(lookup(store, { realm: 'no such place' }).realm, 'Normal Alliance');
});

process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* already gone */ } });
