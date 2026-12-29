// The encoder must keep every key it is given; only looking at string keys
// would drop the numeric ones of sparse, mixed and zero-based tables.
import test from 'node:test';
import assert from 'node:assert/strict';

import { runLua } from './helpers.js';

const enc = (lua) => runLua(`RESULT = ns.Json.Encode(${lua})`, {}, ['Json.lua']);

test('dense arrays and the empty table still encode as arrays', () => {
  assert.equal(enc('{1, 2, 3}'), '[1,2,3]');
  assert.equal(enc('{}'), '[]');
});

test('a sparse table keeps its values under string keys', () => {
  assert.equal(enc('{[1] = "a", [3] = "c"}'), '{"1":"a","3":"c"}');
});

test('a table with a hole picks the object path, whatever # reports', () => {
  assert.equal(enc('{1, nil, 3}'), '{"1":1,"3":3}');
  assert.equal(enc('{1, 2, nil, nil, 5}'), '{"1":1,"2":2,"5":5}');
});

test('a mixed table keeps both its array part and its fields', () => {
  assert.equal(enc('{1, 2, x = "y"}'), '{"1":1,"2":2,"x":"y"}');
});

test('a zero-based table keeps its values', () => {
  assert.equal(enc('{[0] = "zero", [2] = "b"}'), '{"0":"zero","2":"b"}');
});

test('numeric keys come first and in numeric order, strings after, sorted', () => {
  assert.equal(enc('{x = 1, [10] = "j", [2] = "b", [1] = "a", a = 2}'),
    '{"1":"a","2":"b","10":"j","a":2,"x":1}');
  assert.equal(enc('{[10] = "j", [2] = "b", [1] = "a"}'), enc('{[1] = "a", [2] = "b", [10] = "j"}'));
});

test('t[1] and t["1"] settle to one "1" entry, the numeric one', () => {
  assert.equal(enc('{[1] = "num", ["1"] = "str"}'), '{"1":"num"}');
});

test('fractional numeric keys encode through tostring', () => {
  assert.equal(enc('{[1.5] = "x"}'), '{"1.5":"x"}');
});

test('secret string keys are still skipped', () => {
  const json = runLua(`
    issecretvalue = function(v) return v == "SECRET" end
    RESULT = ns.Json.Encode({ SECRET = 1, ok = 2 })
  `, {}, ['Json.lua']);
  assert.equal(json, '{"ok":2}');
});

test('text escaping and UTF-8 strings round-trip through JSON.parse', () => {
  const json = runLua(`
    RESULT = ns.Json.Encode({
      question = '¿Cuál es la mejor mazmorra? "comillas" \\\\ barra | pipe\\nlínea 2',
      class = "Paladín",
      y = 46.75,
    })
  `, {}, ['Json.lua']);
  assert.deepEqual(JSON.parse(json), {
    question: '¿Cuál es la mejor mazmorra? "comillas" \\ barra | pipe\nlínea 2',
    class: 'Paladín',
    y: 46.75,
  });
});

test('unreadable or secret values encode as null instead of throwing', () => {
  const json = runLua(`
    issecretvalue = function(v) return v == "SECRET" end
    RESULT = ns.Json.Encode({ ok = 1, secret = "SECRET", fn = function() end })
  `, {}, ['Json.lua']);
  assert.deepEqual(JSON.parse(json), { ok: 1, secret: null, fn: null });
});
