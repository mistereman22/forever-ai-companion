import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveContext } from '../src/context-cache.js';

test('unchanged sections are filled in from the cache', () => {
  const cache = {};
  const first = {
    charKey: 'Sharp-Forever',
    context: { character: { name: 'Sharp' }, quests: [1, 2], localTime: 'x' },
    hashes: { character: 11, quests: 22 },
    same: {},
  };
  assert.deepEqual(resolveContext(first, cache), []);

  const second = {
    charKey: 'Sharp-Forever',
    context: { quests: [1, 2, 3], localTime: 'y' },
    hashes: { quests: 33 },
    same: { character: 11 },
  };
  assert.deepEqual(resolveContext(second, cache), []);
  assert.deepEqual(second.context.character, { name: 'Sharp' });
  assert.deepEqual(second.context.quests, [1, 2, 3]);
  assert.equal(cache['Sharp-Forever'].quests.hash, 33);
  assert.equal(cache['Sharp-Forever'].localTime, undefined, 'unhashed sections are not cached');
});

test('a section the cache does not have is reported as missing', () => {
  const cache = { 'Sharp-Forever': { character: { hash: 1, value: {} } } };
  const req = { charKey: 'Sharp-Forever', context: {}, hashes: {}, same: { character: 2, bank: 9 } };
  assert.deepEqual(resolveContext(req, cache).sort(), ['bank', 'character']);
  assert.equal(req.context.character, undefined);
});

test('characters do not mix', () => {
  const cache = {};
  resolveContext({ charKey: 'A-R', context: { stats: { a: 1 } }, hashes: { stats: 5 } }, cache);
  const req = { charKey: 'B-R', context: {}, same: { stats: 5 } };
  assert.deepEqual(resolveContext(req, cache), ['stats']);
});

test('stale sections serve the cached copy, marked, and the mark clears on fresh data', () => {
  const cache = {};
  resolveContext({
    charKey: 'Sharp-Forever',
    context: { bank: { items: [1] }, gear: { a: 1 } },
    hashes: { bank: 7, gear: 8 },
    same: {},
  }, cache);

  // The addon changed the bank but could not fit it: we keep our copy, mark it
  // out of date, and hand it to the AI as if it had arrived.
  const cut = { charKey: 'Sharp-Forever', context: {}, hashes: {}, same: {}, stale: ['bank', 'neverSeen'] };
  assert.deepEqual(resolveContext(cut, cache), []);
  assert.deepEqual(cut.context.bank, { items: [1] }, 'the cached copy rides along');
  assert.equal(cut.context.neverSeen, undefined, 'a section we never received stays absent');
  assert.deepEqual(cut.staleResolved, ['bank']);
  assert.ok(cache['Sharp-Forever'].bank.staleAt, 'the cache entry is marked');
  assert.equal(cache['Sharp-Forever'].gear.staleAt, undefined, 'only the cut section is marked');

  // The mark clears when a full copy arrives again.
  resolveContext({
    charKey: 'Sharp-Forever',
    context: { bank: { items: [1, 2] } },
    hashes: { bank: 9 },
    same: {},
  }, cache);
  assert.equal(cache['Sharp-Forever'].bank.staleAt, undefined, 'fresh data clears the mark');

  // A matching hash (same) clears it too: our copy is what the game has.
  resolveContext({ charKey: 'Sharp-Forever', context: {}, hashes: {}, same: {}, stale: ['bank'] }, cache);
  assert.ok(cache['Sharp-Forever'].bank.staleAt);
  resolveContext({ charKey: 'Sharp-Forever', context: {}, hashes: {}, same: { bank: 9 } }, cache);
  assert.equal(cache['Sharp-Forever'].bank.staleAt, undefined);
});
