// The readers that turn a game install into item names, tested on bytes built here rather than on a
// copy of somebody's game: a synthetic table file and a synthetic hotfix cache, written by the same
// descriptions of the formats the readers implement. That is the honest way to test a parser - the
// fixture and the reader have to agree because they were both written down, not because one was read
// out of the other - and it keeps a player's game files out of the repository.
//
// What they must never do is answer "there are no items here" when the truth is "I could not read
// them", so a large part of this file is about failures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildConfigs, cacheStamp, entriesForId, fileDataIdsForName, gameDataDir, openInstall, parseMfst } from '../src/casc.js';
import { STATUS, candidateKeys, merge, readEntries } from '../src/hotfix.js';
import { hashFileName } from '../src/hash64.js';
import { ITEM_SPARSE, cleanName, describe, indexFile, installItemNames, itemNameIndex, itemRowName, readItemIndex, readItemTable, startIndexRefresh } from '../src/item-names.js';
import { readTable, rowBytes } from '../src/wdc5.js';
import { cascNonce, parseEncryptedChunk, salsa20, selfTest } from '../src/salsa20.js';

// --- the shapes, written down -------------------------------------------------------------------

// One ItemSparse row: a description and its terminator, the three zero bytes that follow it, the
// name and its terminator, and the tail of columns the real rows carry. `pad` is the alignment
// padding real rows end with, `tail` the length of everything between the name's NUL and that.
function itemRow(description, name, { tail = 302, pad = 0 } = {}) {
  return Buffer.concat([
    Buffer.from(description, 'utf8'), Buffer.from([0]),
    Buffer.from([0, 0, 0]),
    Buffer.from(name, 'utf8'), Buffer.from([0]),
    Buffer.alloc(tail, 0x5a),
    Buffer.alloc(pad, 0),
  ]);
}

// A sparse WDC5 table, by the layout src/wdc5.js documents: a 204-byte header, a 40-byte record per
// section, the field and column metas, the id list of any section whose key is missing, then each
// section's rows followed by the tables that belong to them. `locked` is how many rows sit in a
// second section the client has no key for, which is what a partly locked table looks like.
const LOCKED_ZERO_BYTES = 48;

function sparseTable({ rows, tableHash = ITEM_SPARSE.tableHash, fields = 3, locked = 0, extra = {} } = {}) {
  const sections2 = locked > 0 ? 2 : 1;
  const header = Buffer.alloc(204);
  header.write('WDC5', 0, 'latin1');
  header.writeUInt32LE(5, 4);                                  // schema version
  header.write('WOWSTATIC_1_60_1_71619', 8, 'latin1');         // the fork's 128-byte schema name
  header.writeInt32LE(rows.length + locked, 136);              // recordCount, locked rows included
  header.writeInt32LE(fields, 140);
  header.writeInt32LE(0, 144);                                 // recordSize: sparse rows have none
  header.writeInt32LE(0, 148);                                 // string table: inline in a sparse table
  header.writeUInt32LE(tableHash, 152);
  header.writeUInt32LE(0x12345678, 156);                       // layoutHash: differs every build, so unused
  header.writeInt32LE(rows.length ? Math.min(...rows.map((r) => r.id)) : 0, 160);
  header.writeInt32LE(rows.length ? Math.max(...rows.map((r) => r.id)) : 0, 164);
  header.writeInt32LE(4, 168);                                 // enUS
  header.writeUInt16LE(extra.flags ?? 0x1, 172);               // sparse
  header.writeUInt16LE(0, 174);                                // the id is column 0
  header.writeInt32LE(fields, 176);
  header.writeInt32LE(0, 180);
  header.writeInt32LE(0, 184);
  header.writeInt32LE(fields * 24, 188);                       // column meta is 24 bytes a column...
  header.writeInt32LE(0, 192);                                 // no common data
  header.writeInt32LE(0, 196);                                 // no pallets
  header.writeInt32LE(sections2, 200);

  // A section record: the TACT key slot as a u64 (0 = the client has these rows), then the eight
  // words that place this section's rows and the tables that follow them.
  const record = (at, { tactKey = 0n, from, count, ids, end }) => {
    const one = Buffer.alloc(40);
    one.writeBigUInt64LE(tactKey, 0);
    one.writeInt32LE(from, 8);
    one.writeInt32LE(count, 12);
    one.writeInt32LE(0, 16);                                   // string table: inline in a sparse table
    one.writeInt32LE(end, 20);
    one.writeInt32LE(0, 24);                                   // no index data: the ids come after the offset map
    one.writeInt32LE(0, 28);                                   // no parent lookups
    one.writeInt32LE(ids, 32);
    one.writeInt32LE(0, 36);
    return one;
  };

  const metasSize = fields * 4 + fields * 24;
  // The ids of the locked section, in the list the reader finds between the column metas and the
  // data: they are the only trace of a section whose rows the client cannot open.
  const lockedIds = Buffer.alloc(locked > 0 ? 4 + 4 * locked : 0);
  if (locked > 0) {
    lockedIds.writeInt32LE(locked, 0);
    for (let i = 0; i < locked; i++) lockedIds.writeInt32LE(2 + i, 4 + 4 * i);
  }
  const dataAt = 204 + 40 * sections2 + metasSize + lockedIds.length;
  const data = Buffer.concat(rows.map((one) => one.bytes));

  // The trailing tables, in the order a table keyed by its own id stores them: the offset map first,
  // then the ids it belongs to.
  const tail = Buffer.alloc(6 * rows.length + 4 * rows.length);
  let t = 0;
  let at = 0;
  for (const one of rows) {
    tail.writeUInt32LE(dataAt + at, t);                        // absolute, as the real tables store it
    tail.writeUInt16LE(one.bytes.length, t + 4);
    t += 6;
    at += one.bytes.length;
  }
  for (const one of rows) { tail.writeInt32LE(one.id, t); t += 4; }

  const metas = Buffer.alloc(metasSize);
  for (let i = 0; i < fields; i++) metas.writeInt16LE(0, i * 4);
  for (let i = 0; i < fields; i++) {
    const at2 = fields * 4 + i * 24;
    metas.writeUInt16LE(0, at2);
    metas.writeUInt16LE(4, at2 + 2);
    metas.writeUInt32LE(0, at2 + 4);
    metas.writeUInt32LE(1, at2 + 8);                           // immediate: no side tables to skip
    metas.writeInt32LE(0, at2 + 12);
    metas.writeInt32LE(32, at2 + 16);
    metas.writeInt32LE(0, at2 + 20);
  }

  const open = record(0, { from: dataAt, count: rows.length, ids: rows.length, end: dataAt + data.length });
  const parts = [header, open];
  // Both section records come before the metas, because that is where the reader reads them from;
  // the locked section's own bytes are what move to the end of the file.
  if (locked > 0) {
    const where = dataAt + data.length + tail.length;
    parts.push(record(0, { tactKey: 1n, from: where, count: locked, ids: 0, end: where + LOCKED_ZERO_BYTES }));
  }
  parts.push(metas, lockedIds, data, tail);
  if (locked > 0) {
    // Zero-filled, as the client leaves a section it has no key for: no rows, no offset map, nothing
    // but the count in its record and the ids in the list above.
    parts.push(Buffer.alloc(LOCKED_ZERO_BYTES));
  }
  return Buffer.concat(parts);
}

// A hotfix cache: the file record with its verification block, then the data records.
function hotfixCache({ build = 71619, records = [] } = {}) {
  const out = [Buffer.alloc(12 + 32)];
  out[0].write('XFTH', 0, 'latin1');
  out[0].writeUInt32LE(1, 4);
  out[0].writeUInt32LE(build, 8);
  for (const one of records) {
    const head = Buffer.alloc(32);
    head.write('XFTH', 0, 'latin1');
    head.writeUInt32LE(91, 4);
    head.writeUInt32LE(one.pushId ?? 1, 8);
    head.writeUInt32LE(one.uniqueId ?? 1, 12);
    head.writeUInt32LE(one.tableHash ?? ITEM_SPARSE.tableHash, 16);
    head.writeUInt32LE(one.recordId ?? 0, 20);
    head.writeUInt32LE(one.payload.length, 24);
    head.writeUInt32LE(one.status ?? STATUS.VALID, 28);
    out.push(head, one.payload);
  }
  return Buffer.concat(out);
}

// A root manifest, by the layout src/casc.js walks: a 'TSFM' header, then v2 blocks of
// [count, locale flags, content flags in three words][count 4-byte id deltas][count 16-byte
// ckeys][count 8-byte name hashes, little-endian - absent when the block sets 0x10000000].
// `names` are hashed with hashFileName, the same function discovery uses, so the fixture places
// the bytes the reader looks for by the same written-down rule it does.
function mfst({ blocks = [], headerSize = 24 } = {}) {
  const total = blocks.reduce((n, one) => n + one.ids.length, 0);
  const named = blocks.filter((one) => !one.unnamed).reduce((n, one) => n + one.ids.length, 0);
  const head = Buffer.alloc(headerSize);
  head.write('TSFM', 0, 'latin1');
  head.writeUInt32LE(headerSize, 4);
  head.writeUInt32LE(2, 8);
  head.writeUInt32LE(total, 12);
  head.writeUInt32LE(named, 16);
  const parts = [head];
  for (const [bi, one] of blocks.entries()) {
    const count = one.ids.length;
    const flags = (one.contentFlags ?? 0) | (one.unnamed ? 0x10000000 : 0);
    const block = Buffer.alloc(17 + count * (4 + 16 + (one.unnamed ? 0 : 8)));
    block.writeUInt32LE(count, 0);
    block.writeUInt32LE(one.localeFlags ?? 2, 4);
    block.writeUInt32LE(flags, 8);
    block.writeUInt32LE(0, 12);
    let at = 17;
    let prev = -1;
    for (const id of one.ids) { block.writeUInt32LE(id - prev - 1, at); at += 4; prev = id; }
    for (let i = 0; i < count; i++, at += 16) block.fill(bi * 16 + i, at, at + 16);
    if (!one.unnamed) {
      one.ids.forEach((id, i) => {
        block.writeBigUInt64LE(BigInt(`0x${hashFileName(one.names[i])}`), at);
        at += 8;
      });
    }
    parts.push(block);
  }
  return Buffer.concat(parts);
}

// --- the cipher ---------------------------------------------------------------------------------

test('the cipher the archives need passes the vectors it was written against', () => {
  for (const one of selfTest()) assert.ok(one.ok, `${one.vector}: wrong keystream`);
});

test('a frame index changes the nonce, which is why the same key opens different frames', () => {
  const iv = Buffer.from([1, 2, 3, 4]);
  assert.equal(cascNonce(iv, 3).toString('hex'), '0202030400000000', 'the index is XORed into the iv and the rest is zero');
  assert.equal(cascNonce(iv, 0x1234).toString('hex'), '3510030400000000', 'and it reaches past the first byte when it is big enough to');
  assert.notEqual(cascNonce(iv, 3).toString('hex'), cascNonce(iv, 4).toString('hex'));
  assert.equal(cascNonce(iv, 3).length, 8, 'the nonce is always eight bytes, whatever the iv was');
  assert.equal(cascNonce(Buffer.alloc(4), 0).toString('hex'), '0000000000000000');
  assert.throws(() => salsa20(Buffer.alloc(8), cascNonce(iv, 0), 0, Buffer.alloc(4)), /key must be 16 bytes/);
  assert.throws(() => salsa20(Buffer.alloc(16), Buffer.alloc(4), 0, Buffer.alloc(4)), /nonce must be 8 bytes/);
});

test('an encrypted frame names its key and its cipher, and refuses shapes this app has not seen', () => {
  const frame = Buffer.concat([Buffer.from([8]), Buffer.from('0011223344556677', 'hex'), Buffer.from([4]), Buffer.from([1, 2, 3, 4]), Buffer.from('S'), Buffer.from('body')]);
  const one = parseEncryptedChunk(frame);
  assert.equal(one.keyName, '0011223344556677');
  assert.equal(one.cipher, 'S');
  assert.equal(one.data.toString(), 'body');
  assert.throws(() => parseEncryptedChunk(Buffer.concat([Buffer.from([7]), Buffer.alloc(20)])), /key name size/);
  assert.throws(() => parseEncryptedChunk(Buffer.concat([Buffer.from([8]), Buffer.alloc(8), Buffer.from([3]), Buffer.alloc(3), Buffer.from('S') ])), /iv size/);
});

// --- a table ------------------------------------------------------------------------------------

test('a sparse table gives back its rows, their ids and their exact bytes', () => {
  const rows = [
    { id: 25, bytes: itemRow('A blunt weapon.', 'Worn Shortsword') },
    { id: 13463, bytes: itemRow('A green herb.', 'Dreamfoil') },
    { id: 19546, bytes: itemRow('', 'Sparkling Tiny Worm') },
  ];
  const table = readTable(sparseTable({ rows }), { label: 'fixture' });
  assert.equal(table.tableHash, ITEM_SPARSE.tableHash, 'the header says which table this is');
  assert.equal(table.recordCount, 3);
  assert.equal(table.rows.length, 3);
  assert.deepEqual(table.rows.map((r) => r.id), [25, 13463, 19546]);
  rows.forEach((one, i) => {
    assert.deepEqual(Buffer.from(rowBytes(table, table.rows[i])), one.bytes, `row ${i} comes back as its own bytes, no more and no less`);
    assert.equal(itemRowName(rowBytes(table, table.rows[i])).name, ['Worn Shortsword', 'Dreamfoil', 'Sparkling Tiny Worm'][i]);
  });
  assert.equal(table.lockedSections, 0);
});

test('a table that is not what it claims to be is refused, not half read', () => {
  assert.throws(() => readTable(Buffer.alloc(400), { label: 'zeros' }), /not a WDC5 table/);
  const fixed = sparseTable({ rows: [{ id: 1, bytes: itemRow('a', 'b') }], extra: { flags: 0 } });
  assert.throws(() => readTable(fixed, { label: 'fixed size' }), /not a sparse table/);
  const short = sparseTable({ rows: [{ id: 1, bytes: itemRow('a', 'b') }] }).subarray(0, 180);
  assert.throws(() => readTable(short, { label: 'truncated' }), /shorter than a WDC5 header|EOF/);
  // An id the header promises but the sections cannot supply: the reader stops rather than inventing.
  const broken = sparseTable({ rows: [{ id: 1, bytes: itemRow('a', 'b') }] });
  broken.writeInt32LE(9, 136);
  assert.throws(() => readTable(broken, { label: 'lying about its count' }), /rows declared|offset map holds|EOF/);
});

test('rows behind a key the client never got are counted, not counted as missing', () => {
  // The two sections of the real table: one the client can open, one zero-filled because its TACT key
  // was never sent. This reader cannot recover the second and does not pretend to - but the arithmetic
  // still closes, which is the only thing that tells "locked" apart from "corrupt" or "half read".
  const open = [{ id: 25, bytes: itemRow('A blunt weapon.', 'Worn Shortsword') }];
  const one = readTable(sparseTable({ rows: open, locked: 2 }), { label: 'partly locked' });
  assert.equal(one.rows.length, 1, 'the rows that could be opened are there');
  assert.equal(one.lockedSections, 1);
  assert.equal(one.lockedRecords, 2);
  assert.equal(one.recordCount, 3, 'and the count still adds up: one read, two locked');
  assert.deepEqual(one.lockedIds, [[2, 3]], 'a locked section brings its own ids, which is how the gap is explained');
  assert.equal(itemRowName(rowBytes(one, one.rows[0])).name, 'Worn Shortsword', 'the rows that came through are still good rows');
});

// --- the row model ------------------------------------------------------------------------------

test('a name only comes out of a row that has the shape every real row has', () => {
  assert.equal(itemRowName(itemRow('Some description.', 'Dreamfoil')).name, 'Dreamfoil');
  assert.equal(itemRowName(itemRow('', 'No Description Here')).name, 'No Description Here', 'the description may be empty, the name may not');
  assert.equal(itemRowName(itemRow('Some description.', 'Aligned Name', { pad: 3 })).name, 'Aligned Name', 'up to three bytes of alignment padding');

  const twoZeros = Buffer.concat([Buffer.from('Desc'), Buffer.from([0, 0]), Buffer.from('Name'), Buffer.from([0]), Buffer.alloc(302, 0x5a)]);
  assert.equal(itemRowName(twoZeros), null, 'two zero bytes where the model says three');
  assert.equal(itemRowName(itemRow('Desc', 'Name', { tail: 301 })), null, 'a tail one byte short is not this table');
  assert.equal(itemRowName(itemRow('Desc', 'Name', { tail: 306 })), null, 'a tail one byte too long is not this table either');
  assert.equal(itemRowName(itemRow('Desc', 'Name', { tail: 40 })), null, 'a row too short to be an item row');
  assert.equal(itemRowName(itemRow('Desc', '', { tail: 302 })), null, 'an item with no name is not a name');
  assert.equal(itemRowName(itemRow('Desc', 'x', { tail: 302 })), null, 'a one-character name fails the rule every name passes');
  assert.equal(itemRowName(Buffer.alloc(400)), null, 'nothing but zeros');
  assert.equal(itemRowName(null), null);
  // Whatever the row said, what comes back is text the tool can print.
  assert.equal(itemRowName(itemRow('Desc', '  Lots \t of   space  ')).name, 'Lots of space');
  assert.equal(itemRowName(itemRow('Desc', 'Two\nLines')).name, 'Two Lines', 'a name the tool prints is one line, always');
  // And the description travels with it, because it is the same read: a name alone is
  // what the tool prints, but a report can say more.
  assert.equal(itemRowName(itemRow('A green herb.', 'Dreamfoil')).description, 'A green herb.');
});

test('the name rule is the same one the game\'s own text is held to', () => {
  assert.equal(cleanName('  Dreamfoil  '), 'Dreamfoil');
  assert.equal(cleanName('12345'), null, 'a number is not a name');
  assert.equal(cleanName('|cffffff00Colourless|r'), null, 'colour and link markup is not a name');
  assert.equal(cleanName('x'.repeat(81)), null, 'nothing that long is an item name');
});

// --- the hotfix cache ---------------------------------------------------------------------------

test('the hotfix cache walks record by record and says how it ended', () => {
  const buffer = hotfixCache({ records: [
    { recordId: 25, payload: itemRow('A blunt weapon.', 'Worn Shortsword') },
    { recordId: 13463, payload: itemRow('A green herb.', 'Dreamfoil') },
    { recordId: 19546, status: STATUS.REMOVED, payload: Buffer.alloc(0) },
    { recordId: 20000, status: STATUS.NOT_PUBLIC, payload: itemRow('x', 'Not For Me') },
    { recordId: 20001, payload: Buffer.from('0011223344556677', 'hex') },
  ] });
  const one = readEntries(buffer);
  assert.equal(one.build, 71619, 'the cache says which build it belongs to');
  assert.equal(one.out.length, 5);
  assert.equal(one.end, 'complete', 'the walk ended exactly on the end of the file');
  assert.deepEqual(one.out.map((r) => r.status), [1, 1, 2, 4, 1]);

  // Cut anywhere inside a record and the walk says so, instead of returning what it happened to
  // reach as if it were the whole cache.
  for (const at of [45, 60, 76, 100, buffer.length - 10, buffer.length - 1]) {
    const half = readEntries(buffer.subarray(0, at));
    assert.notEqual(half.end, 'complete', `truncated at ${at} is reported as truncated`);
    assert.ok(half.out.length < 5, `nothing past the cut is invented (got ${half.out.length})`);
  }
  // A cache with nothing in it is a real thing - a server that has pushed nothing - and it reads as
  // complete with no records. The count is what tells the two apart, which is why it is reported.
  const alone = readEntries(buffer.subarray(0, 44));
  assert.equal(alone.end, 'complete');
  assert.equal(alone.out.length, 0, 'the file record alone is a whole file, and an empty one');
  assert.throws(() => readEntries(Buffer.alloc(64)), /not an ADB hotfix cache/);
});

test('the live rows of a table are the pushes that won, and deletions are deletions', () => {
  const entries = [
    { tableHash: ITEM_SPARSE.tableHash, recordId: 25, pushId: 5, uniqueId: 1, status: STATUS.VALID, payload: itemRow('old', 'First Name'), size: 10, at: 1 },
    { tableHash: ITEM_SPARSE.tableHash, recordId: 25, pushId: 9, uniqueId: 2, status: STATUS.VALID, payload: itemRow('new', 'Second Name'), size: 10, at: 2 },
    { tableHash: ITEM_SPARSE.tableHash, recordId: 30, pushId: 5, uniqueId: 3, status: STATUS.VALID, payload: itemRow('x', 'Doomed'), size: 10, at: 3 },
    { tableHash: ITEM_SPARSE.tableHash, recordId: 30, pushId: 9, uniqueId: 4, status: STATUS.REMOVED, payload: Buffer.alloc(0), size: 0, at: 4 },
    { tableHash: ITEM_SPARSE.tableHash, recordId: 31, pushId: 5, uniqueId: 5, status: STATUS.REMOVED, payload: Buffer.alloc(0), size: 0, at: 5 },
    { tableHash: ITEM_SPARSE.tableHash, recordId: 31, pushId: 8, uniqueId: 6, status: STATUS.VALID, payload: itemRow('x', 'Renamed Back'), size: 10, at: 6 },
    { tableHash: 0xdeadbeef, recordId: 25, pushId: 1, uniqueId: 7, status: STATUS.VALID, payload: itemRow('x', 'Other Table'), size: 10, at: 7 },
    { tableHash: ITEM_SPARSE.tableHash, recordId: 32, pushId: 5, uniqueId: 8, status: STATUS.NOT_PUBLIC, payload: itemRow('x', 'Hidden'), size: 10, at: 8 },
  ];
  const one = merge(entries, ITEM_SPARSE.tableHash);
  assert.equal(one.total, 7, 'records from another table are not this table\'s business');
  assert.deepEqual([...one.live.keys()].sort(), [25, 31]);
  assert.equal(one.live.get(25).pushId, 9, 'a later push replaces the row whole');
  assert.deepEqual([...one.removed].sort((x, y) => x - y), [30, 31], 'a tombstone is remembered even when a later push brings the row back');
  assert.deepEqual([...one.hidden], [32], 'a row that is not live for this player is counted, not silently dropped');
});

test('the keys an install can offer itself are the live sixteen-byte rows, without duplicates', () => {
  const entries = [
    { status: STATUS.VALID, size: 16, payload: Buffer.from('00112233445566778899aabbccddeeff', 'hex') },
    { status: STATUS.VALID, size: 16, payload: Buffer.from('00112233445566778899aabbccddeeff', 'hex') },
    { status: STATUS.VALID, size: 16, payload: Buffer.from('ff'.repeat(16), 'hex') },
    { status: STATUS.REMOVED, size: 16, payload: Buffer.from('ee'.repeat(16), 'hex') },
    { status: STATUS.VALID, size: 15, payload: Buffer.alloc(15) },
  ];
  const keys = candidateKeys(entries);
  assert.equal(keys.length, 2, 'the same key twice is one key, and only live rows of the right size count');
  assert.ok(keys.every((one) => Buffer.isBuffer(one) && one.length === 16));
  assert.notEqual(keys[0], entries[0].payload, 'a candidate is a copy: no caller can change the cache buffer through it');
});

// --- the install, found and not found -------------------------------------------------------------

test('an install is found by its build configuration, newest first', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item-names-'));
  const data = path.join(root, 'World of Warcraft', 'Data');
  const write = (name, build, root2, encoding) => {
    const file = path.join(data, 'config', 'aa', 'bb', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      '# Build Configuration',
      `build-name = WOW-${build}-patch1.60.1_Retail`,
      `root = ${root2}`,
      `encoding = ${encoding} ${encoding.replace(/.$/, 'f')}`,
      'locale = enUS',
    ].join('\n'));
    return file;
  };
  const older = write('one', 70000, 'a'.repeat(32), 'b'.repeat(32));
  const newer = write('two', 71619, 'c'.repeat(32), 'd'.repeat(32));

  const configs = buildConfigs(data);
  assert.equal(configs.length, 2);
  assert.equal(configs[0].build, 71619, 'the newest build is the one to follow: the older one describes files the client no longer has');
  assert.equal(configs[0].file, newer);
  assert.equal(configs[0].root.ckey, 'c'.repeat(32));
  assert.equal(configs[0].encoding.ekey, 'd'.repeat(31) + 'f', 'the encoding line has an encrypted key and this reads it');
  assert.notEqual(configs[1].file, newer);
  assert.ok(older);

  // The flavour folder is what the app is pointed at, and the data folder is beside it.
  const flavour = path.join(root, 'World of Warcraft', '_forever_');
  fs.mkdirSync(flavour, { recursive: true });
  assert.equal(gameDataDir(flavour), data);
  assert.equal(gameDataDir(data), data, 'the data folder itself works too');
  assert.equal(gameDataDir(path.join(flavour, 'Interface', 'AddOns')), data, 'anything inside the install works');
  assert.equal(gameDataDir(os.tmpdir()), null, 'a folder that is not an install says so');
  assert.equal(gameDataDir(null), null);

  // And the stamp the cache trusts moves when a configuration is written, which is what a patch does.
  const before = cacheStamp(data);
  assert.match(before, /^\d+$/);
  write('three', 72000, 'e'.repeat(32), 'f'.repeat(32));
  assert.notEqual(cacheStamp(data), before, 'a new build configuration changes the stamp');
  assert.equal(cacheStamp(null), 'none');
  assert.equal(cacheStamp(path.join(root, 'nowhere')), 'none');
  fs.rmSync(root, { recursive: true, force: true });
});

test('an install that cannot be opened says why, and the item names come back empty rather than wrong', () => {
  const one = installItemNames({ wowDir: path.join(os.tmpdir(), 'no-such-install') });
  assert.equal(one.names.size, 0);
  assert.equal(one.report.ok, false);
  assert.match(one.report.problems.join(' '), /no game data folder/);
  assert.equal(openInstall(null).error, 'no game data folder: this does not look like a WoW Forever install');
  assert.match(describe(one.report), /0 item names/);
  assert.equal(describe(null), 'not read');
});

test('a folder that is not an install fails at the step it fails at, and names nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item-names-bad-'));
  const data = path.join(root, 'Data');
  fs.mkdirSync(path.join(data, 'config', 'aa', 'bb'), { recursive: true });
  fs.writeFileSync(path.join(data, 'config', 'aa', 'bb', 'one'), [
    '# Build Configuration',
    'build-name = WOW-71619patch1.60.1_Retail',
    `root = ${'a'.repeat(32)}`,
    `encoding = ${'b'.repeat(32)} ${'c'.repeat(32)}`,
  ].join('\n'));
  // A build configuration and nothing else: no encoding file, no archives, no hotfix cache.
  const one = installItemNames({ wowDir: root });
  assert.equal(one.names.size, 0);
  assert.equal(one.report.ok, false);
  assert.match(one.report.problems.join(' '), /cannot read the encoding file/);
  assert.match(one.report.problems.join(' '), /hotfix cache/);
  assert.equal(one.report.build, 0, 'no build is claimed for an install that was not read');
  fs.rmSync(root, { recursive: true, force: true });
});

// --- the manifest's own name hashes ---------------------------------------------------------------

const ITEM_NAME = 'dbfilesclient/itemsparse.db2';

// A manifest like the install's: one named block holding the item table among other files, one
// unnamed block whose records have no name hashes at all, and a second named block that carries
// the same name again - a name one encoding key answers to more than once.
function sampleMfst() {
  return mfst({ blocks: [
    { localeFlags: 2, ids: [1234567, 1572924, 2000000], names: ['dbfilesclient/questxp.db2', ITEM_NAME, 'interface/icons/inv_misc_questionmark.blp'] },
    { localeFlags: 4, ids: [5, 6], unnamed: true },
    { localeFlags: 2, ids: [9000001], names: [ITEM_NAME] },
  ] });
}

test('parseMfst records the name-hash region of every named block and none of the unnamed ones', () => {
  const buffer = sampleMfst();
  const one = parseMfst(buffer);
  assert.equal(one.complete, true, 'the walk lands on the end of the file with the promised record count, name-hash regions and all');
  assert.equal(one.records, 6);
  assert.equal(one.blocks[0].namesAt, 24 + 17 + 4 * 3 + 16 * 3, 'right after the ckeys of its own records');
  assert.equal(one.blocks[1].namesAt, null, 'a block that carries no name hashes has no region to record');
  assert.equal(one.blocks[2].namesAt !== null, true);
  // And the ids the discovery walk recovers are the same ones entriesForId walks to: same delta rule.
  assert.equal(entriesForId(one, buffer, 1572924).length, 1);
  assert.equal(entriesForId(one, buffer, 1572924)[0].ckey, '01'.repeat(16), 'the ckey the fixture put in that record');
});

test('a name finds its FileDataIDs through the manifest, and everything else finds nothing', () => {
  const buffer = sampleMfst();
  const one = parseMfst(buffer);
  const bs = String.fromCharCode(92);
  assert.deepEqual(fileDataIdsForName(one, buffer, ITEM_NAME), [1572924, 9000001], 'every block that hashed this name, in manifest order');
  assert.deepEqual(fileDataIdsForName(one, buffer, `DBFilesClient${bs}ItemSparse.db2`), [1572924, 9000001], 'case and slash are normalized, as the manifest hashes them');
  assert.deepEqual(fileDataIdsForName(one, buffer, 'interface/icons/inv_misc_questionmark.blp'), [2000000]);
  assert.deepEqual(fileDataIdsForName(one, buffer, 'dbfilesclient/item-sparse.db2'), [], 'a name this manifest does not carry finds nothing - which is the signal to fall back, not an error');
  assert.deepEqual(fileDataIdsForName(one, buffer, 'interface/icons/nope.blp'), []);
});

test('the unnamed blocks are skipped, not misread as hashes', () => {
  // A hash that happens to equal an unnamed block's ckey bytes must still find nothing: the reader
  // never looks in a block the manifest says carries no hashes. The unnamed block's ckey bytes
  // (0x00..., 0x10...) sit exactly where a hash region would start if one were assumed.
  const buffer = sampleMfst();
  const one = parseMfst(buffer);
  assert.deepEqual(fileDataIdsForName(one, buffer, ''), [], 'not even the all-DEADBEEF name resolves from the unnamed block');
  assert.deepEqual(fileDataIdsForName(one, buffer, ITEM_NAME), [1572924, 9000001], 'and the two hits come from the named blocks only');
});

// --- the item table, found by name or by pin -------------------------------------------------------

// An install openInstall would return, to the extent readItemTable uses it: names to ids, ids to
// files. The files' bytes are the same synthetic tables as everywhere else in this file.
function fakeInstall({ discovered = {}, files = {} } = {}) {
  return {
    discover: (name) => discovered[name] ?? [],
    entries: (id) => (files[id] ? [{ ckey: 'ab'.repeat(16) }] : []),
    file: (id) => files[id] ?? { error: `the item table (ItemSparse.db2) is not in this install's manifest` },
  };
}

test('the item table is found where the install says it is, the pinned id kept as the fallback', () => {
  const good = { buffer: sparseTable({ rows: [{ id: 25, bytes: itemRow('A blunt weapon.', 'Worn Shortsword') }] }) };
  const wrong = { buffer: sparseTable({ rows: [{ id: 25, bytes: itemRow('x', 'Other Table') }], tableHash: 0x11112222 }) };

  // A discovered id that validates wins, and is said to be discovered.
  const byName = readItemTable(fakeInstall({ discovered: { [ITEM_NAME]: [777] }, files: { 777: good, [ITEM_SPARSE.fileDataId]: good } }));
  assert.equal(byName.fileDataId, 777);
  assert.equal(byName.fileDataIdSource, 'name-hash');
  assert.deepEqual(byName.notes, [], 'nothing to note when the install simply agrees with itself');

  // The pinned id alone still works exactly as it did before discovery existed.
  const byPin = readItemTable(fakeInstall({ files: { [ITEM_SPARSE.fileDataId]: good } }));
  assert.equal(byPin.fileDataId, ITEM_SPARSE.fileDataId);
  assert.equal(byPin.fileDataIdSource, 'pin');
  assert.deepEqual(byPin.notes, []);

  // A discovered id that fails the tableHash gate falls back to the pin - and says so, because
  // "the manifest hashed this name to 777 and 777 is not the item table" is worth reading.
  const mixed = readItemTable(fakeInstall({ discovered: { [ITEM_NAME]: [777] }, files: { 777: wrong, [ITEM_SPARSE.fileDataId]: good } }));
  assert.equal(mixed.fileDataId, ITEM_SPARSE.fileDataId, 'the tableHash gate is still the only thing that decides');
  assert.equal(mixed.fileDataIdSource, 'pin');
  assert.match(mixed.notes.join('\n'), /FileDataID 777.*not the item table/);

  // Discovery succeeding while the pinned id is gone from the manifest is a patch that renumbered
  // the table: it works, and the report says so.
  const repinned = readItemTable(fakeInstall({ discovered: { [ITEM_NAME]: [777] }, files: { 777: good } }));
  assert.equal(repinned.fileDataId, 777);
  assert.match(repinned.notes.join('\n'), new RegExp(`pinned FileDataID ${ITEM_SPARSE.fileDataId} is not in this install's manifest`));
});

test('when no candidate is the item table, the complaint names every id it tried', () => {
  const wrong = { buffer: sparseTable({ rows: [{ id: 25, bytes: itemRow('x', 'Other Table') }], tableHash: 0x11112222 }) };
  const both = readItemTable(fakeInstall({ discovered: { [ITEM_NAME]: [777] }, files: { 777: wrong, [ITEM_SPARSE.fileDataId]: wrong } }));
  assert.match(both.error, /FileDataID 777 .* not the item table/);
  assert.match(both.error, new RegExp(`FileDataID ${ITEM_SPARSE.fileDataId} .* not the item table`));
  assert.match(both.error, new RegExp(`0x${ITEM_SPARSE.tableHash.toString(16).toUpperCase()}`), 'the hash the table had to carry is in the complaint too');

  // With no discovery on this install, the message is exactly the one there was before discovery:
  // one candidate, the pinned id.
  const only = readItemTable(fakeInstall({ files: { [ITEM_SPARSE.fileDataId]: wrong } }));
  assert.equal(only.error.match(/FileDataID /g).length, 1);
  assert.match(only.error, new RegExp(`FileDataID ${ITEM_SPARSE.fileDataId} is a table with hash 0x11112222`));

  // An id that is not even in the manifest is reported as that, per candidate.
  const absent = readItemTable(fakeInstall({ discovered: { [ITEM_NAME]: [777] }, files: {} }));
  assert.match(absent.error, /FileDataID 777: .*not in this install's manifest/);
  assert.match(absent.error, new RegExp(`FileDataID ${ITEM_SPARSE.fileDataId}: .*not in this install's manifest`));
});

// --- the index, and the rule it exists to enforce -----------------------------------------------

test('a cached index answers when there is nothing to read, and only a whole read replaces it', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'item-index-'));
  const dataDir = path.join(tmp, 'data');
  const book = { 25: 'Worn Shortsword', 13463: 'Dreamfoil' };
  const file = indexFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, key: 'a-stamp', build: 71619, names: book, report: { ok: true } }));

  assert.deepEqual({ ...readItemIndex(dataDir).names }, book);
  // Nothing on this machine is an install, so the read fails and the cache is what answers: that is
  // the whole point of keeping one. A drive that is asleep is not a server with no items on it.
  const logs = [];
  const one = itemNameIndex({ wowDir: path.join(tmp, 'nowhere'), dataDir, log: (m) => logs.push(m) });
  assert.equal(one.source, 'cache');
  assert.equal(one.rebuilt, false);
  assert.deepEqual({ ...one.names }, book);
  assert.match(logs.join('\n'), /keeping the 2 names/);
  assert.match(one.report.problems.join(' '), /using the cached index/);

  // A cache written for THIS install answers without the install being walked at all: it is the
  // difference between a five-millisecond answer and a second and a half of reading somebody's game
  // files, on the way to every price question. The key is the install's path, its newest build
  // configuration and its hotfix cache, so for a folder that is not an install it reads `none`.
  fs.writeFileSync(file, JSON.stringify({ v: 1, key: 'none|none|absent', build: 71619, names: book, report: { ok: true } }));
  const quiet = [];
  const twice = itemNameIndex({ wowDir: path.join(tmp, 'nowhere'), dataDir, log: (m) => quiet.push(m) });
  assert.equal(twice.source, 'cache');
  assert.deepEqual(quiet, [], 'nothing to say: nothing was attempted');
  assert.ok(!(twice.report?.problems ?? []).some((p) => /using the cached index/.test(p)), 'the cache was not a fallback this time, it was the answer');

  // Something that is not our file is not an index: a half-written or foreign file reads as nothing.
  fs.writeFileSync(file, '{ "v": 99, "names": { "1": "Nope" } }');
  assert.equal(readItemIndex(dataDir), null);
  fs.writeFileSync(file, 'not json at all');
  assert.equal(readItemIndex(dataDir), null);
  assert.equal(readItemIndex(path.join(tmp, 'nothing')), null, 'no file at all');

  // And with nothing cached and nothing to read, the answer is "none", said out loud.
  fs.rmSync(file);
  const none = itemNameIndex({ wowDir: path.join(tmp, 'nowhere'), dataDir, log: (m) => logs.push(m) });
  assert.equal(none.source, 'none');
  assert.deepEqual({ ...none.names }, {});
  assert.match(logs.at(-1), /none available/);
  assert.match(logs.at(-1), /named from what the game sends/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

// The scheduler the watcher starts. The read itself is tested above; what is tested here is when it
// is allowed to happen, which is the part that decides whether a player's question is late.
test("the index is rebuilt on the app's own time, never while a question is waiting", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'item-refresh-'));
  const dataDir = path.join(tmp, 'data');
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Asked for, and not while the app is answering: a read is a second and a half of not answering.
  const logs = [];
  const busy = startIndexRefresh({
    wowDir: path.join(tmp, 'nowhere'), dataDir, log: (m) => logs.push(m),
    isBusy: () => true, firstMs: 5, everyMs: 5,
  });
  await wait(60);
  assert.equal(busy.refresh(), null, "a busy app does not read anybody's game files");
  busy.stop();
  assert.deepEqual(logs, [], 'and it says nothing either, because it did nothing');

  // Idle, with an install that is not there: the tick says so once. The same complaint every few
  // milliseconds is not information, and the log is where a player is pointed for an answer.
  const one = startIndexRefresh({
    wowDir: path.join(tmp, 'nowhere'), dataDir, log: (m) => logs.push(m), firstMs: 5, everyMs: 5,
  });
  await wait(60);
  assert.equal(logs.length, 1, `said once, not ${logs.length} times`);
  assert.match(logs[0], /none available/);
  assert.equal(one.refresh().source, 'none', 'and asked directly, it is the same read');
  assert.equal(fs.existsSync(indexFile(dataDir)), false, 'a read that failed writes nothing: an empty index would look like an empty market');

  // Stopped is stopped.
  one.stop();
  const said = logs.length;
  await wait(60);
  assert.equal(logs.length, said, 'stop() ends the ticking');
  fs.rmSync(tmp, { recursive: true, force: true });
});
