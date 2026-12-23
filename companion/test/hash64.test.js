// The name hash a CASC 2 manifest files its named records under, tested against the vectors its
// ported sources publish: hashlittle2's own behaviour from lookup3.c, and CascLib-porting projects
// that read real manifests (cascette-rs documents `Interface\Icons\INV_Misc_QuestionMark.blp`
// → 0x9EB59E3C76124837; the empty name is the all-init-values-visible case).
import test from 'node:test';
import assert from 'node:assert/strict';

import { hashFileName } from '../src/hash64.js';

test('the name hash reproduces the vectors the ports of it publish', () => {
  assert.equal(hashFileName(''), 'deadbeefdeadbeef', 'the empty name shows the three init words: 0xDEADBEEF twice');
  assert.equal(hashFileName('interface/icons/inv_misc_questionmark.blp'), '9eb59e3c76124837');
});

test('the normalization is what the manifest does: upper case, backslash, and not sensitive to how it was written', () => {
  const bs = String.fromCharCode(92);
  assert.equal(hashFileName(['Interface', 'Icons', 'INV_Misc_QuestionMark.blp'].join(bs)), '9eb59e3c76124837', 'backslashes in, same hash out');
  assert.equal(hashFileName('INTERFACE/ICONS/INV_MISC_QUESTIONMARK.BLP'), '9eb59e3c76124837', 'upper case in, same hash out');
  assert.notEqual(hashFileName('interface/icons/inv_misc_questionmark.blp '), '9eb59e3c76124837', 'one more byte is a different name: the hash covers the whole path, exactly');
});

test('the item table name hashes consistently for either spelling of it', () => {
  // wowsims/forever's own listfile spells the item table `dbfilesclient/itemsparse.db2` = 1572924.
  const bs = String.fromCharCode(92);
  assert.equal(hashFileName('dbfilesclient/itemsparse.db2'), hashFileName(['DBFilesClient', 'ItemSparse.db2'].join(bs)), 'the retail spelling of the same path hashes the same');
  assert.equal(hashFileName('dbfilesclient/itemsparse.db2'), hashFileName('DBFILESCLIENT\\ITEMSPARSE.DB2'));
  assert.notEqual(hashFileName('dbfilesclient/item-sparse.db2'), hashFileName('dbfilesclient/itemsparse.db2'), 'and the second spelling is a different name, hashed separately');
});
