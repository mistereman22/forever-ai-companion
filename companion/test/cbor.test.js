// The decode-only CBOR reader. It reads a file another addon wrote, so the
// bounds matter as much as the decoding: every fixture here is the bytes the game
// would have written, checked against what the reader makes of them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { containerInfo, decodeCbor } from '../src/cbor.js';

const hex = (s) => Buffer.from(s.replace(/\s+/g, ''), 'hex');
const at = (bytes, opts) => decodeCbor(bytes, 0, opts).value;

test('integers, negatives and the argument widths', () => {
  assert.equal(at(hex('00')), 0);
  assert.equal(at(hex('17')), 23);              // inline
  assert.equal(at(hex('1819')), 25);            // one more byte
  assert.equal(at(hex('1903e7')), 999);         // two
  assert.equal(at(hex('1a00895449')), 9000009); // four
  assert.equal(at(hex('1b0000000100000000')), 4294967296); // eight
  assert.equal(at(hex('20')), -1);              // negative, major type 1
  assert.equal(at(hex('3903e7')), -1000);
});

test('strings come back as bytes, and text as text', () => {
  const bytes = hex('4a67723a31343935303a37'); // a byte string, how WoW writes them
  const read = decodeCbor(bytes);
  assert.ok(Buffer.isBuffer(read.value));
  assert.equal(read.value.toString('latin1'), 'gr:14950:7');
  assert.equal(read.at, bytes.length, 'the whole string was consumed');
  assert.equal(at(hex('65666c61736b')), 'flask'); // text string
  assert.equal(at(hex('60')), '');
});

test('maps and arrays, nested, keyed by their text', () => {
  // { "a": { "2547": 1 }, "m": 36666 } as the addon writes it
  const value = at(hex('a26161a1643235343701616d198f3a'));
  assert.deepEqual(value, { a: { 2547: 1 }, m: 36666 });
  assert.deepEqual(at(hex('83010203')), [1, 2, 3]);
  assert.deepEqual(at(hex('8181a1616b01')), [[{ k: 1 }]]);
});

test('indefinite lengths are read to their break', () => {
  assert.deepEqual(at(hex('9f0102ff')), [1, 2]);
  assert.equal(at(hex('5f4201024103ff')).toString('hex'), '010203');
  assert.throws(() => at(hex('9f01')), /ends inside a value/);
});

test('floats, booleans and null', () => {
  assert.equal(at(hex('f93800')), 0.5);          // half
  assert.equal(at(hex('f93c00')), 1);            // half
  assert.equal(at(hex('f97c00')), Infinity);     // half, the exponent all ones
  assert.ok(Number.isNaN(decodeCbor(hex('f97e00')).value));
  assert.equal(at(hex('fa42280000')), 42);       // float32
  assert.equal(at(hex('fb405a000000000000')), 104); // float64
  assert.equal(at(hex('f4')), false);
  assert.equal(at(hex('f5')), true);
  assert.equal(at(hex('f6')), null);
});

test('bignums only pass as prices would', () => {
  assert.equal(at(hex('c24401000000')), 16777216); // tag 2, four bytes
  assert.equal(at(hex('c340')), -1);               // tag 3, negative
  assert.throws(() => at(hex('c249010000000000000000')), /too large to be a price/);
  assert.throws(() => decodeCbor(hex('1b8000000000000000')), /past 2\^53/);
});

test('the reader stops where the document does', () => {
  const two = hex('0102');
  assert.deepEqual([decodeCbor(two).value, decodeCbor(two).at], [1, 1]);
  assert.throws(() => at(hex('')), /before a container|ends inside/);
  assert.throws(() => at(hex('5b')), /ends inside/);           // header promises 8 more
  assert.throws(() => at(hex('9f')), /ends inside a value/);   // never broken out of
});

test('a hostile file costs milliseconds, not minutes', () => {
  // A container of a billion entries: refused at its header, never walked.
  assert.throws(() => decodeCbor(hex('9b0000000100000000'), 0, { maxEntries: 1000 }), /over the 1000 limit/);
  // Nested arrays deeper than the reader is willing to follow.
  const deep = Buffer.concat([Buffer.alloc(200, 0x91), hex('01')]);
  assert.throws(() => decodeCbor(deep, 0, { maxDepth: 8 }), /nested past 8 levels/);
  // One container with more values than the node budget allows.
  const many = Buffer.concat([Buffer.from([0x98, 200]), Buffer.alloc(200, 0x01)]);
  assert.throws(() => decodeCbor(many, 0, { maxNodes: 100 }), /node budget exhausted/);
  // Indefinite arrays opening inside indefinite arrays, forever: the depth guard
  // stops it long before the bytes run out.
  assert.throws(() => decodeCbor(Buffer.alloc(50_000, 0x9f), 0, { maxNodes: 5000 }), /nested past|budget/);
  // And an indefinite string that never closes: it runs out of buffer, not time.
  assert.throws(() => decodeCbor(Buffer.concat([Buffer.from([0x5f]), Buffer.alloc(50_000, 0x41)]), 0), /ends inside a value|budget/);
});

test('containerInfo reads a header without walking it', () => {
  assert.deepEqual(containerInfo(hex('b99a83')), { entries: 39555, at: 3 });
  assert.deepEqual(containerInfo(hex('a2616101')), { entries: 2, at: 1 });
  assert.deepEqual(containerInfo(hex('83010203')), { entries: 3, at: 1 });
  assert.equal(containerInfo(hex('9f01ff')).entries, Infinity);
  assert.equal(containerInfo(hex('a0')).entries, 0);
  assert.throws(() => containerInfo(hex('01')), /not a container/);
  assert.throws(() => containerInfo(hex('9b00'), 0), /ends inside a container header/);
});
