// The auction house store: Auctionator's SavedVariables file in, a queryable
// store out. The fixtures here are the real shapes (a CBOR map of price records
// inside a Lua string literal), written out to a folder laid out like WoW's.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanName, dayDate, ingest, itemNameCatalog, loadPrices, lookup, money, openStore, parseItemCatalog, parseRealm, readSource,
  readSuffixLabels, rememberNames, scanDay, flushNames,
} from '../src/ah-store.js';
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
  assert.equal(out.items['15408'].price, 1228);
  assert.equal(out.items['15408'].available, 1584, 'the quantity on sale that day');
  assert.equal(out.items['15408'].ageDays, 0);
  assert.deepEqual(out.items['15408'].hist.map((p) => p.day), ['2026-12-20', '2026-12-22'],
    'day 2545 and day 2547, oldest first');
});

test('gear with only suffix records quotes the cheapest, and keeps them all', () => {
  const out = parseRealm(realmDoc, 2547);
  const gloves = out.items['14950'];
  assert.equal(gloves.price, 36666, 'the price a buyer meets first');
  assert.deepEqual(gloves.variants, { 2: 36666, 3: 41000 });
  assert.equal(gloves.available, 1, 'the quantity of the record being quoted');
});

test('an item\'s own record answers for it, whatever the suffixes say', () => {
  const withOwn = doc({
    'gr:2819:3': { a: { 2547: 9 }, h: { 2547: 500 }, m: 500 },
    '2819': { a: { 2547: 1 }, h: { 2547: 9900 }, m: 9900 },
  });
  assert.equal(parseRealm(withOwn, 2547).items['2819'].price, 9900);
});

test('suffix histories merge into one market per day', () => {
  const merged = doc({
    'gr:25:1': { h: { 2547: 100 }, a: { 2547: 3 }, m: 100 },
    'gr:25:2': { h: { 2547: 900 }, a: { 2547: 5 }, m: 900 },
    'gr:25:3': { h: { 2546: 50 }, a: { 2546: 1 }, m: 50 },
  });
  const item = parseRealm(merged, 2547).items['25'];
  assert.deepEqual(item.hist, [
    { day: '2026-12-21', low: 50, high: 50, qty: 1 },
    { day: '2026-12-22', low: 100, high: 900, qty: 8 },
  ], 'the spread and the total quantity, not one lucky post');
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
  assert.equal(out.items['15409'].price, 5);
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
  assert.equal(ingest({ wowDir: path.join(tmp, 'nowhere'), dataDir, log: (m) => logs.push(m) }), null,
    'no WoW folder at all: no data, no error');
  assert.deepEqual(logs, []);
});

test('ingest writes a store the tool can answer from', () => {
  const logs = [];
  const store = ingest({ wowDir, dataDir, log: (m) => logs.push(m) });
  assert.ok(store);
  assert.equal(store.v, 1);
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
  assert.equal(byName.prices.length, 1);
  assert.equal(byName.prices[0].id, 15408, 'ids come back as numbers');
  assert.equal(byName.prices[0].price, '0g 12s 28c');
  assert.match(byName.prices[0].trend, /\+33% over 2 days/);

  const byId = lookup(store, { itemIds: [14950], history: true });
  assert.equal(byId.prices[0].name, 'Silver Hand Gauntlets');
  assert.deepEqual(byId.prices[0].suffixPrices, ['of the Bear 3g 66s 66c', 'of the Eagle 4g 10s 0c'],
    'suffix numbers rendered with the addon\'s own labels, cheapest first');
  assert.equal(byId.prices[0].vendorPrice, '0g 25s 0c');
  assert.deepEqual(byId.notInDatabase, undefined);

  const missing = lookup(store, { itemIds: [123456] });
  assert.deepEqual(missing.notInDatabase, ['123456']);
  assert.deepEqual(missing.prices, []);

  assert.match(lookup(store, {}).note, /name an item/);
  assert.match(lookup(null, { query: 'x' }).note, /No auction house data/);
  assert.equal(lookup(store, { query: 'zzzz nothing' }).prices.length, 0);
  assert.equal(lookup(store, { query: 'Thorium', limit: 1, maxAgeDays: 0 }).prices.length, 1);
  assert.match(lookup(store, { query: 'Thorium', maxAgeDays: 0 }).staleNote, /last 0 days/);
});

test('a fresh install names items from the table that ships with the app', () => {
  const store = openStore(dataDir);
  // The two items in this fixture are ordinary classic ids, so the shipped table
  // knows them even on an install that has never been shown anything: which is the
  // whole point of the file. Here the app is pretending to be that install.
  const fresh = { ...store, names: {} };
  const byCatalog = lookup(fresh, { query: 'scorpid' });
  assert.equal(byCatalog.prices.length, 1);
  assert.equal(byCatalog.prices[0].id, 15408);
  assert.equal(byCatalog.prices[0].name, 'Heavy Scorpid Scale', "the shipped table's own name");

  // What the player was shown wins over the table, item by item: this install was
  // told 15408 is "Thorium Bar", and that is the name it answers with and searches
  // by, even though the table calls that id something else.
  const learned = lookup(store, { query: 'thorium' });
  assert.equal(learned.prices.length, 1);
  assert.equal(learned.prices[0].name, 'Thorium Bar');
  assert.equal(lookup(store, { itemIds: [15408] }).prices[0].name, 'Thorium Bar');

  // And the item in this very question beats both: it is on the screen now.
  const onScreen = lookup(fresh, { itemIds: [15408], known: { 15408: 'Obsidian Bar' } });
  assert.equal(onScreen.prices[0].name, 'Obsidian Bar');
});

test('a name it cannot match says what it could name, not "the market is empty"', () => {
  const store = openStore(dataDir);
  // The catalog is loaded and covers every priced item here, so a miss is a
  // spelling problem or an item the table does not carry: the note says which of
  // the two by counting what could have matched.
  const note = lookup(store, { query: 'ZZZZnothing' }).note;
  assert.match(note, /2 items are priced there and 2 of them by name/);
  assert.match(note, /not proof of an empty market/);
  assert.match(note, /Try a shorter word/);

  // The other case, the one that started all this: nothing can be named at all.
  // Then the app says the fault is its own and never mentions the market.
  const blind = { ...store, names: {} };
  const lost = lookup(blind, { query: 'Dreamfoil' }, { catalog: {} });
  assert.equal(lost.prices.length, 0);
  assert.match(lost.note, /cannot name any of the 2 priced items/);
  assert.match(lost.note, /shipped item name table did not load/);
  assert.match(lost.note, /fault here, not an empty market/);
});

test('the shipped item name catalog is real, parsed and usable', () => {
  const book = itemNameCatalog();
  const ids = Object.keys(book).length;
  assert.ok(ids > 40_000, `${ids} ids: the whole classic item space, not a stub`);
  assert.equal(book[13463], 'Dreamfoil', 'the herb whose price was read as "no data"');
  assert.equal(book[25], 'Worn Shortsword');
  assert.ok(Object.keys(book).every((id) => /^\d+$/.test(id)), 'comment lines never become items');
  assert.ok(Object.values(book).every((name) => cleanName(name) === name), 'every name passes the tool\'s own rule');
});

test('the catalog reads the same with the line endings git hands out', () => {
  // This repository is cloned with core.autocrlf on: the file a developer checks
  // out is not the file in git. An id whose name ends in \r would be a name with
  // an invisible character in it, in every answer the app gives.
  const lf = parseItemCatalog('# comment\n25\tWorn Shortsword\n13463\tDreamfoil\n');
  const crlf = parseItemCatalog('# comment\r\n25\tWorn Shortsword\r\n13463\tDreamfoil\r\n');
  assert.deepEqual({ ...crlf }, { ...lf });
  assert.deepEqual(Object.keys(parseItemCatalog('')).length, 0, 'no text, no names');
  assert.deepEqual({ ...parseItemCatalog('25\tWorn Shortsword\nnope\tno id here\n0\tZero\nabc\tJunk\n') },
    { 25: 'Worn Shortsword' }, 'a line that is not an item is dropped, not guessed at');
});

test('an average comes with the days it was taken over', () => {
  const row = lookup(openStore(dataDir), { itemIds: [15408] }).prices[0];
  assert.equal(row.historyDays, 2, 'the addon has written two days');
  assert.equal(row.averageOf, '2 days');
  // 920 and 1228 copper on the two days it has.
  assert.equal(row.average, money((920 + 1228) / 2));
  assert.equal(row.price, '0g 12s 28c', 'the standing price is still its own number');
});

test('the tool serves it, and says so when there is nothing', async () => {
  const withStore = contextServer({ id: 'q1', context: {} }, { prices: openStore(dataDir), priceDataDir: dataDir });
  const index = await withStore.call('get_context_index');
  assert.match(index, /get_prices serves "PvP Horde" \(2 items\)/);
  const answer = await withStore.call('get_prices', { query: 'Gauntlets' });
  const [header, json] = answer.split('\n');
  assert.match(header, /Auctionator's own database, last auction house scan 2026-12-22/);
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
