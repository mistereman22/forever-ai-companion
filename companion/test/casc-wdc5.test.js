// Binary game-data parsers: Salsa20/CASC encryption, WDC5 sparse & fixed tables,
// ADB hotfix caches, CASC build configs (.build.info), locale flags, and MFST manifests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  LOCALE_ENUS, LOCALE_FLAGS, buildConfigs, cacheStamp, entriesForId, fileDataIdsForName,
  gameDataDir, localeFlagFor, parseMfst, selectBuildConfig,
} from '../src/casc.js';
import { hashFileName } from '../src/hash64.js';
import { STATUS, candidateKeys, merge, readEntries } from '../src/hotfix.js';
import { ITEM_SPARSE, itemRowName } from '../src/item-names.js';
import { cascNonce, parseEncryptedChunk, salsa20, selfTest } from '../src/salsa20.js';
import {
  COMP_BITPACKED, COMP_BITPACKED_SIGNED, COMP_COMMON, COMP_NONE, COMP_PALLET, COMP_PALLET_ARRAY,
  FLAG_INDEX, decodeInlineRow, decodeRow, readTable, rowBytes,
} from '../src/wdc5.js';

// --- Synthetic fixture builders ---------------------------------------------

function itemRow(description, name, { tail = 302, pad = 0 } = {}) {
  return Buffer.concat([
    Buffer.from(description, 'utf8'), Buffer.from([0]),
    Buffer.from([0, 0, 0]),
    Buffer.from(name, 'utf8'), Buffer.from([0]),
    Buffer.alloc(tail, 0x5a),
    Buffer.alloc(pad, 0),
  ]);
}

const LOCKED_ZERO_BYTES = 48;

function sparseTable({ rows, tableHash = ITEM_SPARSE.tableHash, fields = 3, locked = 0, extra = {} } = {}) {
  const sections2 = locked > 0 ? 2 : 1;
  const header = Buffer.alloc(204);
  header.write('WDC5', 0, 'latin1');
  header.writeUInt32LE(5, 4);
  header.write('WOWSTATIC_1_60_1_71619', 8, 'latin1');
  header.writeInt32LE(rows.length + locked, 136);
  header.writeInt32LE(fields, 140);
  header.writeInt32LE(0, 144);
  header.writeInt32LE(0, 148);
  header.writeUInt32LE(tableHash, 152);
  header.writeUInt32LE(0x12345678, 156);
  header.writeInt32LE(rows.length ? Math.min(...rows.map((r) => r.id)) : 0, 160);
  header.writeInt32LE(rows.length ? Math.max(...rows.map((r) => r.id)) : 0, 164);
  header.writeInt32LE(4, 168);
  header.writeUInt16LE(extra.flags ?? 0x1, 172);
  header.writeUInt16LE(0, 174);
  header.writeInt32LE(fields, 176);
  header.writeInt32LE(0, 180);
  header.writeInt32LE(0, 184);
  header.writeInt32LE(fields * 24, 188);
  header.writeInt32LE(0, 192);
  header.writeInt32LE(0, 196);
  header.writeInt32LE(sections2, 200);

  const record = ({ tactKey = 0n, from, count, ids, end }) => {
    const one = Buffer.alloc(40);
    one.writeBigUInt64LE(tactKey, 0);
    one.writeInt32LE(from, 8);
    one.writeInt32LE(count, 12);
    one.writeInt32LE(0, 16);
    one.writeInt32LE(end, 20);
    one.writeInt32LE(0, 24);
    one.writeInt32LE(0, 28);
    one.writeInt32LE(ids, 32);
    one.writeInt32LE(0, 36);
    return one;
  };

  const metasSize = fields * 4 + fields * 24;
  const lockedIds = Buffer.alloc(locked > 0 ? 4 + 4 * locked : 0);
  if (locked > 0) {
    lockedIds.writeInt32LE(locked, 0);
    for (let i = 0; i < locked; i++) lockedIds.writeInt32LE(2 + i, 4 + 4 * i);
  }
  const dataAt = 204 + 40 * sections2 + metasSize + lockedIds.length;
  const data = Buffer.concat(rows.map((one) => one.bytes));

  const tail = Buffer.alloc(6 * rows.length + 4 * rows.length);
  let t = 0;
  let at = 0;
  for (const one of rows) {
    tail.writeUInt32LE(dataAt + at, t);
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
    metas.writeUInt32LE(1, at2 + 8);
    metas.writeInt32LE(0, at2 + 12);
    metas.writeInt32LE(32, at2 + 16);
    metas.writeInt32LE(0, at2 + 20);
  }

  const open = record({ from: dataAt, count: rows.length, ids: rows.length, end: dataAt + data.length });
  const parts = [header, open];
  if (locked > 0) {
    const where = dataAt + data.length + tail.length;
    parts.push(record({ tactKey: 1n, from: where, count: locked, ids: 0, end: where + LOCKED_ZERO_BYTES }));
  }
  parts.push(metas, lockedIds, data, tail);
  if (locked > 0) parts.push(Buffer.alloc(LOCKED_ZERO_BYTES));
  return Buffer.concat(parts);
}

function buildFixedWdc5() {
  const recordSize = 8;
  const fieldCount = 6;
  const header = Buffer.alloc(204);
  header.write('WDC5', 0, 'latin1');
  header.writeUInt32LE(5, 4);
  header.write('WOWSTATIC_1_60_1_71619', 8, 'latin1');
  header.writeInt32LE(2, 136);
  header.writeInt32LE(fieldCount, 140);
  header.writeInt32LE(recordSize, 144);
  const str0 = Buffer.from('\0Alpha\0', 'utf8');
  const str1 = Buffer.from('Beta\0', 'utf8');
  header.writeInt32LE(str0.length + str1.length, 148);
  header.writeUInt32LE(0xAABBCCDD, 152);
  header.writeUInt32LE(0x11223344, 156);
  header.writeInt32LE(10, 160);
  header.writeInt32LE(30, 164);
  header.writeInt32LE(4, 168);
  header.writeUInt16LE(FLAG_INDEX, 172);
  header.writeUInt16LE(0, 174);
  header.writeInt32LE(fieldCount, 176);
  header.writeInt32LE(4, 180);
  header.writeInt32LE(0, 184);
  header.writeInt32LE(fieldCount * 24, 188);

  const pal4 = Buffer.alloc(8); pal4.writeUInt32LE(100, 0); pal4.writeUInt32LE(200, 4);
  const pal5 = Buffer.alloc(16); pal5.writeUInt32LE(10, 0); pal5.writeUInt32LE(20, 4); pal5.writeUInt32LE(30, 8); pal5.writeUInt32LE(40, 12);
  const common3 = Buffer.alloc(8); common3.writeUInt32LE(20, 0); common3.writeUInt32LE(777, 4);

  header.writeInt32LE(common3.length, 192);
  header.writeInt32LE(pal4.length + pal5.length, 196);
  header.writeInt32LE(2, 200);

  const fmeta = Buffer.alloc(fieldCount * 4);
  fmeta.writeInt16LE(0, 0); fmeta.writeInt16LE(0, 2);
  for (let i = 1; i < fieldCount; i++) { fmeta.writeInt16LE(32, i * 4); fmeta.writeInt16LE(4, i * 4 + 2); }

  const cmeta = Buffer.alloc(fieldCount * 24);
  const setCol = (i, recOff, size, add, comp, a, b, cc) => {
    const o = i * 24;
    cmeta.writeUInt16LE(recOff, o);
    cmeta.writeUInt16LE(size, o + 2);
    cmeta.writeUInt32LE(add, o + 4);
    cmeta.writeUInt32LE(comp, o + 8);
    cmeta.writeInt32LE(a, o + 12);
    cmeta.writeInt32LE(b, o + 16);
    cmeta.writeInt32LE(cc, o + 20);
  };
  setCol(0, 0, 32, 0, COMP_NONE, 0, 0, 0);
  setCol(1, 32, 5, 0, COMP_BITPACKED, 0, 5, 0);
  setCol(2, 37, 6, 0, COMP_BITPACKED_SIGNED, 5, 6, 0);
  setCol(3, 43, 0, common3.length, COMP_COMMON, 99, 0, 0);
  setCol(4, 43, 2, pal4.length, COMP_PALLET, 11, 2, 0);
  setCol(5, 45, 2, pal5.length, COMP_PALLET_ARRAY, 13, 2, 2);

  const sec0Offset = 204 + 2 * 40 + fmeta.length + cmeta.length + pal4.length + pal5.length + common3.length;
  const rec0 = Buffer.alloc(8);
  rec0.writeInt32LE(17, 0);
  rec0.writeUInt32LE(((29) | (59 << 5) | (1 << 11) | (1 << 13)) >>> 0, 4);
  const idx0 = Buffer.alloc(4); idx0.writeInt32LE(10, 0);
  const par0 = Buffer.alloc(20);
  par0.writeInt32LE(1, 0); par0.writeInt32LE(500, 4); par0.writeInt32LE(500, 8);
  par0.writeInt32LE(500, 12); par0.writeInt32LE(0, 16);
  const sec0Bytes = Buffer.concat([rec0, str0, idx0, par0]);

  const sec1Offset = sec0Offset + sec0Bytes.length;
  const rec1 = Buffer.alloc(8);
  rec1.writeInt32LE(15, 0);
  rec1.writeUInt32LE(((7) | (12 << 5) | (0 << 11) | (0 << 13)) >>> 0, 4);
  const idx1 = Buffer.alloc(4); idx1.writeInt32LE(20, 0);
  const copy1 = Buffer.alloc(8); copy1.writeInt32LE(30, 0); copy1.writeInt32LE(10, 4);
  const sec1Bytes = Buffer.concat([rec1, str1, idx1, copy1]);

  const secRec = (fileOffset, numRecords, strLen, idxLen, parLen, copyCount) => {
    const b = Buffer.alloc(40);
    b.writeBigUInt64LE(0n, 0);
    b.writeInt32LE(fileOffset, 8);
    b.writeInt32LE(numRecords, 12);
    b.writeInt32LE(strLen, 16);
    b.writeInt32LE(0, 20);
    b.writeInt32LE(idxLen, 24);
    b.writeInt32LE(parLen, 28);
    b.writeInt32LE(0, 32);
    b.writeInt32LE(copyCount, 36);
    return b;
  };
  return Buffer.concat([
    header,
    secRec(sec0Offset, 1, str0.length, idx0.length, par0.length, 0),
    secRec(sec1Offset, 1, str1.length, idx1.length, 0, 1),
    fmeta, cmeta, pal4, pal5, common3, sec0Bytes, sec1Bytes,
  ]);
}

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
      one.ids.forEach((_, i) => {
        block.writeBigUInt64LE(BigInt(`0x${hashFileName(one.names[i])}`), at);
        at += 8;
      });
    }
    parts.push(block);
  }
  return Buffer.concat(parts);
}

// --- Salsa20 & CASC encryption ----------------------------------------------

test('Salsa20 self-test, CASC nonce XOR, and encrypted chunk parsing', () => {
  for (const one of selfTest()) assert.ok(one.ok, `${one.vector}: wrong keystream`);

  const iv = Buffer.from([1, 2, 3, 4]);
  assert.equal(cascNonce(iv, 3).toString('hex'), '0202030400000000');
  assert.equal(cascNonce(iv, 0x1234).toString('hex'), '3510030400000000');
  assert.equal(cascNonce(iv, 3).length, 8);
  assert.throws(() => salsa20(Buffer.alloc(8), cascNonce(iv, 0), 0, Buffer.alloc(4)), /key must be 16 bytes/);
  assert.throws(() => salsa20(Buffer.alloc(16), Buffer.alloc(4), 0, Buffer.alloc(4)), /nonce must be 8 bytes/);

  const frame = Buffer.concat([Buffer.from([8]), Buffer.from('0011223344556677', 'hex'), Buffer.from([4]), Buffer.from([1, 2, 3, 4]), Buffer.from('S'), Buffer.from('body')]);
  const parsed = parseEncryptedChunk(frame);
  assert.equal(parsed.keyName, '0011223344556677');
  assert.equal(parsed.cipher, 'S');
  assert.equal(parsed.data.toString(), 'body');
  assert.throws(() => parseEncryptedChunk(Buffer.concat([Buffer.from([7]), Buffer.alloc(20)])), /key name size/);
  assert.throws(() => parseEncryptedChunk(Buffer.concat([Buffer.from([8]), Buffer.alloc(8), Buffer.from([3]), Buffer.alloc(3), Buffer.from('S')])), /iv size/);
});

// --- WDC5 sparse & fixed readers --------------------------------------------

test('WDC5 sparse reader decodes rows, counts locked TACT sections, and rejects corrupt tables', () => {
  const rows = [
    { id: 25, bytes: itemRow('A blunt weapon.', 'Worn Shortsword') },
    { id: 13463, bytes: itemRow('A green herb.', 'Dreamfoil') },
    { id: 19546, bytes: itemRow('', 'Sparkling Tiny Worm') },
  ];
  const table = readTable(sparseTable({ rows }), { label: 'fixture' });
  assert.equal(table.tableHash, ITEM_SPARSE.tableHash);
  assert.deepEqual(table.rows.map((r) => r.id), [25, 13463, 19546]);
  rows.forEach((one, i) => {
    assert.deepEqual(Buffer.from(rowBytes(table, table.rows[i])), one.bytes);
    assert.equal(itemRowName(rowBytes(table, table.rows[i])).name, ['Worn Shortsword', 'Dreamfoil', 'Sparkling Tiny Worm'][i]);
  });

  // Partly locked table accounts for missing TACT keys while returning readable rows.
  const locked = readTable(sparseTable({ rows: [rows[0]], locked: 2 }), { label: 'partly locked' });
  assert.equal(locked.rows.length, 1);
  assert.equal(locked.lockedSections, 1);
  assert.equal(locked.lockedRecords, 2);
  assert.equal(locked.recordCount, 3);
  assert.deepEqual(locked.lockedIds, [[2, 3]]);

  // Malformed / truncated / lying counts throw instead of returning partial junk.
  assert.throws(() => readTable(Buffer.alloc(400), { label: 'zeros' }), /not a WDC5 table/);
  assert.throws(() => readTable(sparseTable({ rows: [rows[0]], extra: { flags: 0 } }), { label: 'fixed' }), /not a sparse table/);
  assert.throws(() => readTable(sparseTable({ rows: [rows[0]] }).subarray(0, 180), { label: 'truncated' }), /shorter than a WDC5 header|EOF/);
  const broken = sparseTable({ rows: [rows[0]] });
  broken.writeInt32LE(9, 136);
  assert.throws(() => readTable(broken, { label: 'lying count' }), /rows declared|offset map holds|EOF/);
});

test('WDC5 fixed-size reader decodes all 6 compression modes, multi-section strings, copyTable, relations, and inline hotfixes', () => {
  const schema = [
    { name: 'id', type: 'i32', noninline: 'id' },
    { name: 'name', type: 'str' },
    { name: 'u5', type: 'i32' }, // COMP_BITPACKED stays unsigned even for i32 schema fields
    { name: 's6', type: 'i8' },
    { name: 'commonVal', type: 'u32' },
    { name: 'palVal', type: 'u32' },
    { name: 'palArr', type: 'u32', count: 2 },
    { name: 'parentId', type: 'i32', noninline: 'relation' },
  ];
  const table = readTable(buildFixedWdc5(), { label: 'SyntheticFixed' });
  assert.equal(table.sparse, false);
  assert.equal(table.rows.length, 3);
  const byId = new Map(table.rows.map((r) => [r.id, decodeRow(table, r, schema)]));

  assert.deepEqual(byId.get(10), { id: 10, name: 'Alpha', u5: 29, s6: -5, commonVal: 99, palVal: 200, palArr: [30, 40], parentId: 500 });
  assert.deepEqual(byId.get(20), { id: 20, name: 'Beta', u5: 7, s6: 12, commonVal: 777, palVal: 100, palArr: [10, 20], parentId: null });
  assert.deepEqual(byId.get(30), { id: 30, name: 'Alpha', u5: 29, s6: -5, commonVal: 99, palVal: 200, palArr: [30, 40], parentId: 500 });

  const hotBuf = Buffer.concat([
    Buffer.from('Gamma\0', 'utf8'),
    Buffer.from(new Int32Array([9]).buffer),
    Buffer.from([0xfe]),
    Buffer.from(new Uint32Array([555, 300, 1, 2, 999]).buffer),
  ]);
  assert.deepEqual(decodeInlineRow(hotBuf, 40, schema, { isHotfix: true }), {
    id: 40, name: 'Gamma', u5: 9, s6: -2, commonVal: 555, palVal: 300, palArr: [1, 2], parentId: 999,
  });
});

// --- Hotfix cache -----------------------------------------------------------

test('hotfix cache reports truncation, merges pushes/tombstones, and deduplicates 16-byte candidate keys', () => {
  const buffer = hotfixCache({
    records: [
      { recordId: 25, payload: itemRow('A blunt weapon.', 'Worn Shortsword') },
      { recordId: 13463, payload: itemRow('A green herb.', 'Dreamfoil') },
      { recordId: 19546, status: STATUS.REMOVED, payload: Buffer.alloc(0) },
      { recordId: 20000, status: STATUS.NOT_PUBLIC, payload: itemRow('x', 'Not For Me') },
      { recordId: 20001, payload: Buffer.from('0011223344556677', 'hex') },
    ],
  });
  const parsed = readEntries(buffer);
  assert.equal(parsed.build, 71619);
  assert.equal(parsed.end, 'complete');
  assert.deepEqual(parsed.out.map((r) => r.status), [1, 1, 2, 4, 1]);

  for (const at of [45, 60, 76, 100, buffer.length - 10, buffer.length - 1]) {
    const half = readEntries(buffer.subarray(0, at));
    assert.notEqual(half.end, 'complete', `cut at ${at}`);
    assert.ok(half.out.length < 5);
  }
  assert.equal(readEntries(buffer.subarray(0, 44)).end, 'complete');
  assert.equal(readEntries(buffer.subarray(0, 44)).out.length, 0);
  assert.throws(() => readEntries(Buffer.alloc(64)), /not an ADB hotfix cache/);

  // Push precedence, tombstone tracking, re-add after tombstone, and hidden rows.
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
  const merged = merge(entries, ITEM_SPARSE.tableHash);
  assert.equal(merged.total, 7);
  assert.deepEqual([...merged.live.keys()].sort(), [25, 31]);
  assert.equal(merged.live.get(25).pushId, 9);
  assert.deepEqual([...merged.removed].sort((x, y) => x - y), [30, 31]);
  assert.deepEqual([...merged.hidden], [32]);

  // Candidate key deduplication and defensive buffer copy.
  const keyEntries = [
    { status: STATUS.VALID, size: 16, payload: Buffer.from('00112233445566778899aabbccddeeff', 'hex') },
    { status: STATUS.VALID, size: 16, payload: Buffer.from('00112233445566778899aabbccddeeff', 'hex') },
    { status: STATUS.VALID, size: 16, payload: Buffer.from('ff'.repeat(16), 'hex') },
    { status: STATUS.REMOVED, size: 16, payload: Buffer.from('ee'.repeat(16), 'hex') },
    { status: STATUS.VALID, size: 15, payload: Buffer.alloc(15) },
  ];
  const keys = candidateKeys(keyEntries);
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keyEntries[0].payload);
});

// --- CASC build configs, multi-flavor .build.info, locale flags & MFST ------

test('CASC buildConfigs, selectBuildConfig (.build.info), gameDataDir, cacheStamp, and localeFlagFor', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'casc-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowRoot = path.join(root, 'World of Warcraft');
  const data = path.join(wowRoot, 'Data');
  const forever = path.join(wowRoot, '_forever_');
  fs.mkdirSync(forever, { recursive: true });

  const writeCfg = (name, build, rootKey, encKey, flavor = 'Classic') => {
    const file = path.join(data, 'config', 'aa', 'bb', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      '# Build Configuration',
      `build-name = WOW-${build}patch1.60.1_${flavor}`,
      `root = ${rootKey}`,
      `encoding = ${encKey} ${encKey.replace(/.$/, 'f')}`,
      'locale = enUS',
    ].join('\n'));
    return file;
  };
  writeCfg('a'.repeat(32), 71619, '1'.repeat(32), '2'.repeat(32), 'Classic');
  writeCfg('b'.repeat(32), 99999, '4'.repeat(32), '5'.repeat(32), 'Retail');

  const configs = buildConfigs(data);
  assert.equal(configs.length, 2);
  assert.equal(configs[0].build, 99999, 'newest build sorts first when no .build.info pins flavor');

  // .build.info pins _forever_ to 71619 even when _retail_ has a higher build number.
  fs.writeFileSync(path.join(wowRoot, '.build.info'), [
    'Branch!STRING:0|Active!DEC:1|Build Key!HEX:16|Product!STRING:0',
    `wow|1|${'b'.repeat(32)}|wow`,
    `wow_forever|1|${'a'.repeat(32)}|wow_forever`,
  ].join('\n'));
  assert.equal(selectBuildConfig(data, { wowDir: forever }).build, 71619);

  assert.equal(gameDataDir(forever), data);
  assert.equal(gameDataDir(data), data);
  assert.equal(gameDataDir(path.join(forever, 'Interface', 'AddOns')), data);
  assert.equal(gameDataDir(os.tmpdir()), null);
  assert.equal(gameDataDir(null), null);

  const before = cacheStamp(data);
  writeCfg('c'.repeat(32), 72000, 'e'.repeat(32), 'f'.repeat(32));
  assert.notEqual(cacheStamp(data), before);
  assert.equal(cacheStamp(null), 'none');

  assert.equal(localeFlagFor('enUS'), LOCALE_ENUS);
  assert.equal(localeFlagFor('esmx'), LOCALE_FLAGS.esMX);
  assert.equal(localeFlagFor('deDE'), LOCALE_FLAGS.deDE);
  assert.equal(localeFlagFor('unknown'), LOCALE_ENUS);
});

test('parseMfst and fileDataIdsForName resolve normalized names across named blocks and skip unnamed blocks', () => {
  const ITEM_NAME = 'dbfilesclient/itemsparse.db2';
  const buffer = mfst({
    blocks: [
      { localeFlags: 2, ids: [1234567, 1572924, 2000000], names: ['dbfilesclient/questxp.db2', ITEM_NAME, 'interface/icons/inv_misc_questionmark.blp'] },
      { localeFlags: 4, ids: [5, 6], unnamed: true },
      { localeFlags: 2, ids: [9000001], names: [ITEM_NAME] },
    ],
  });
  const parsed = parseMfst(buffer);
  assert.equal(parsed.complete, true);
  assert.equal(parsed.records, 6);
  assert.equal(parsed.blocks[1].namesAt, null);
  assert.equal(entriesForId(parsed, buffer, 1572924)[0].ckey, '01'.repeat(16));

  const bs = String.fromCharCode(92);
  assert.deepEqual(fileDataIdsForName(parsed, buffer, ITEM_NAME), [1572924, 9000001]);
  assert.deepEqual(fileDataIdsForName(parsed, buffer, `DBFilesClient${bs}ItemSparse.db2`), [1572924, 9000001]);
  assert.deepEqual(fileDataIdsForName(parsed, buffer, 'interface/icons/inv_misc_questionmark.blp'), [2000000]);
  assert.deepEqual(fileDataIdsForName(parsed, buffer, 'dbfilesclient/nope.db2'), []);
});
