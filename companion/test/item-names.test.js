// Item-name extraction (item-names.js): ItemSparse row model, table discovery/fallback,
// cached index fallback, and background refresh gating.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openInstall } from '../src/casc.js';
import {
  ITEM_SPARSE, cleanName, describe, indexFile, installItemNames, itemNameIndex,
  itemRowName, readItemIndex, readItemTable, startIndexRefresh,
} from '../src/item-names.js';

function itemRow(description, name, { tail = 302, pad = 0 } = {}) {
  return Buffer.concat([
    Buffer.from(description, 'utf8'), Buffer.from([0]),
    Buffer.from([0, 0, 0]),
    Buffer.from(name, 'utf8'), Buffer.from([0]),
    Buffer.alloc(tail, 0x5a),
    Buffer.alloc(pad, 0),
  ]);
}

function sparseTable({ rows, tableHash = ITEM_SPARSE.tableHash } = {}) {
  const fields = 3;
  const header = Buffer.alloc(204);
  header.write('WDC5', 0, 'latin1');
  header.writeUInt32LE(5, 4);
  header.write('WOWSTATIC_1_60_1_71619', 8, 'latin1');
  header.writeInt32LE(rows.length, 136);
  header.writeInt32LE(fields, 140);
  header.writeUInt32LE(tableHash, 152);
  header.writeUInt32LE(0x12345678, 156);
  header.writeInt32LE(rows.length ? Math.min(...rows.map((r) => r.id)) : 0, 160);
  header.writeInt32LE(rows.length ? Math.max(...rows.map((r) => r.id)) : 0, 164);
  header.writeInt32LE(4, 168);
  header.writeUInt16LE(0x1, 172);
  header.writeInt32LE(fields, 176);
  header.writeInt32LE(fields * 24, 188);
  header.writeInt32LE(1, 200);

  const metasSize = fields * 4 + fields * 24;
  const dataAt = 204 + 40 + metasSize;
  const data = Buffer.concat(rows.map((one) => one.bytes));
  const tail = Buffer.alloc(10 * rows.length);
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
  for (let i = 0; i < fields; i++) {
    const off = fields * 4 + i * 24;
    metas.writeUInt16LE(4, off + 2);
    metas.writeUInt32LE(1, off + 8);
    metas.writeInt32LE(32, off + 16);
  }
  const sec = Buffer.alloc(40);
  sec.writeInt32LE(dataAt, 8);
  sec.writeInt32LE(rows.length, 12);
  sec.writeInt32LE(dataAt + data.length, 20);
  sec.writeInt32LE(rows.length, 32);
  return Buffer.concat([header, sec, metas, data, tail]);
}

const ITEM_NAME = 'dbfilesclient/itemsparse.db2';

function fakeInstall({ discovered = {}, files = {} } = {}) {
  return {
    discover: (name) => discovered[name] ?? [],
    entries: (id) => (files[id] ? [{ ckey: 'ab'.repeat(16) }] : []),
    file: (id) => files[id] ?? { error: `FileDataID ${id} not in manifest` },
  };
}

test('itemRowName validates ItemSparse row layout boundaries and cleanName filters markup/junk', () => {
  assert.equal(itemRowName(itemRow('Some description.', 'Dreamfoil')).name, 'Dreamfoil');
  assert.equal(itemRowName(itemRow('A green herb.', 'Dreamfoil')).description, 'A green herb.');
  assert.equal(itemRowName(itemRow('', 'No Description Here')).name, 'No Description Here');
  assert.equal(itemRowName(itemRow('Some description.', 'Aligned Name', { pad: 3 })).name, 'Aligned Name');
  assert.equal(itemRowName(itemRow('Desc', '  Lots \t of   space  ')).name, 'Lots of space');
  assert.equal(itemRowName(itemRow('Desc', 'Two\nLines')).name, 'Two Lines');

  const twoZeros = Buffer.concat([Buffer.from('Desc'), Buffer.from([0, 0]), Buffer.from('Name'), Buffer.from([0]), Buffer.alloc(302, 0x5a)]);
  assert.equal(itemRowName(twoZeros), null);
  assert.equal(itemRowName(itemRow('Desc', 'Name', { tail: 301 })), null);
  assert.equal(itemRowName(itemRow('Desc', 'Name', { tail: 306 })), null);
  assert.equal(itemRowName(itemRow('Desc', 'Name', { tail: 40 })), null);
  assert.equal(itemRowName(itemRow('Desc', '', { tail: 302 })), null);
  assert.equal(itemRowName(itemRow('Desc', 'x', { tail: 302 })), null);
  assert.equal(itemRowName(Buffer.alloc(400)), null);
  assert.equal(itemRowName(null), null);

  assert.equal(cleanName('  Dreamfoil  '), 'Dreamfoil');
  assert.equal(cleanName('12345'), null);
  assert.equal(cleanName('|cffffff00Colourless|r'), null);
  assert.equal(cleanName('x'.repeat(81)), null);
});

test('readItemTable prefers validated name-hash discovery, falls back to pinned id, and reports all failures', () => {
  const good = { buffer: sparseTable({ rows: [{ id: 25, bytes: itemRow('A blunt weapon.', 'Worn Shortsword') }] }) };
  const wrong = { buffer: sparseTable({ rows: [{ id: 25, bytes: itemRow('x', 'Other Table') }], tableHash: 0x11112222 }) };

  const byName = readItemTable(fakeInstall({ discovered: { [ITEM_NAME]: [777] }, files: { 777: good, [ITEM_SPARSE.fileDataId]: good } }));
  assert.equal(byName.fileDataId, 777);
  assert.equal(byName.fileDataIdSource, 'name-hash');
  assert.deepEqual(byName.notes, []);

  const byPin = readItemTable(fakeInstall({ files: { [ITEM_SPARSE.fileDataId]: good } }));
  assert.equal(byPin.fileDataId, ITEM_SPARSE.fileDataId);
  assert.equal(byPin.fileDataIdSource, 'pin');

  // Discovered id fails tableHash gate -> falls back to pin with a note.
  const mixed = readItemTable(fakeInstall({ discovered: { [ITEM_NAME]: [777] }, files: { 777: wrong, [ITEM_SPARSE.fileDataId]: good } }));
  assert.equal(mixed.fileDataId, ITEM_SPARSE.fileDataId);
  assert.equal(mixed.fileDataIdSource, 'pin');
  assert.ok(mixed.notes.some((n) => n.includes('777')));

  // Discovery succeeds even when pinned id is absent (patch renumbering).
  const repinned = readItemTable(fakeInstall({ discovered: { [ITEM_NAME]: [777] }, files: { 777: good } }));
  assert.equal(repinned.fileDataId, 777);
  assert.ok(repinned.notes.some((n) => n.includes(String(ITEM_SPARSE.fileDataId))));

  // All candidates failing includes both candidate ids in the error.
  const bothBad = readItemTable(fakeInstall({ discovered: { [ITEM_NAME]: [777] }, files: { 777: wrong, [ITEM_SPARSE.fileDataId]: wrong } }));
  assert.ok(bothBad.error.includes('777') && bothBad.error.includes(String(ITEM_SPARSE.fileDataId)));
});

test('unreadable or partial installs fail cleanly with empty names and diagnostics', (t) => {
  const missing = installItemNames({ wowDir: path.join(os.tmpdir(), 'no-such-install') });
  assert.equal(missing.names.size, 0);
  assert.equal(missing.report.ok, false);
  assert.ok(missing.report.problems.length > 0);
  assert.ok(openInstall(null).error);
  assert.equal(describe(null), 'not read');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item-names-bad-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfgDir = path.join(root, 'Data', 'config', 'aa', 'bb');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'one'), [
    '# Build Configuration',
    'build-name = WOW-71619patch1.60.1_Retail',
    `root = ${'a'.repeat(32)}`,
    `encoding = ${'b'.repeat(32)} ${'c'.repeat(32)}`,
  ].join('\n'));
  const partial = installItemNames({ wowDir: root });
  assert.equal(partial.names.size, 0);
  assert.equal(partial.report.ok, false);
  assert.equal(partial.report.build, 0);
});

test('cached index answers on unreadable install, rejects corrupt/wrong-version files, and refresh respects isBusy', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'item-index-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, 'data');
  const book = { 25: 'Worn Shortsword', 13463: 'Dreamfoil' };
  const file = indexFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, key: 'a-stamp', build: 71619, names: book, report: { ok: true } }));

  assert.deepEqual({ ...readItemIndex(dataDir).names }, book);

  const fallback = itemNameIndex({ wowDir: path.join(tmp, 'nowhere'), dataDir, log: () => {} });
  assert.equal(fallback.source, 'cache');
  assert.equal(fallback.rebuilt, false);
  assert.deepEqual({ ...fallback.names }, book);

  // Corrupt or unsupported index version is ignored.
  fs.writeFileSync(file, '{ "v": 99, "names": { "1": "Nope" } }');
  assert.equal(readItemIndex(dataDir), null);
  fs.writeFileSync(file, 'not json at all');
  assert.equal(readItemIndex(dataDir), null);
  fs.rmSync(file);

  const none = itemNameIndex({ wowDir: path.join(tmp, 'nowhere'), dataDir, log: () => {} });
  assert.equal(none.source, 'none');
  assert.deepEqual({ ...none.names }, {});

  // Scheduler never runs while busy, deduplicates repeated failure logs, and does not write an empty index.
  const logs = [];
  const busy = startIndexRefresh({
    wowDir: path.join(tmp, 'nowhere'), dataDir, log: (m) => logs.push(m),
    isBusy: () => true, firstMs: 60_000, everyMs: 60_000,
  });
  t.after(() => busy.stop());
  assert.equal(busy.refresh(), null);
  assert.deepEqual(logs, []);

  const idle = startIndexRefresh({
    wowDir: path.join(tmp, 'nowhere'), dataDir, log: (m) => logs.push(m),
    firstMs: 60_000, everyMs: 60_000,
  });
  t.after(() => idle.stop());
  assert.equal(idle.refresh().source, 'none');
  const firstCount = logs.length;
  assert.ok(firstCount >= 1);
  assert.equal(idle.refresh().source, 'none');
  assert.equal(logs.length, firstCount, 'identical failure is not logged repeatedly');
  assert.equal(fs.existsSync(file), false, 'failed read writes no empty index file');
});
