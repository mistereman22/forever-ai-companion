// WoW Forever folder detection, normalization, and process matching.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findWowDir, looksLikeFlavorDir, MAC_WOW_PROCESS, normalizeWowDir, WOW_PROCESS } from '../src/detect.js';

function tmpDir(t, prefix = 'wwcp-detect-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('looksLikeFlavorDir recognizes Interface, WTF, Data, Wow.exe, and macOS .app bundles', (t) => {
  const root = tmpDir(t);
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  assert.equal(looksLikeFlavorDir(empty), false);
  assert.equal(looksLikeFlavorDir(path.join(root, 'missing')), false);

  const file = path.join(root, 'not-a-dir');
  fs.writeFileSync(file, 'x');
  assert.equal(looksLikeFlavorDir(file), false);

  for (const marker of ['Interface', 'WTF', 'Data', 'World of Warcraft.app']) {
    const dir = path.join(root, `dir-${marker}`);
    fs.mkdirSync(path.join(dir, marker), { recursive: true });
    assert.equal(looksLikeFlavorDir(dir), true, marker);
  }

  const exeDir = path.join(root, 'dir-exe');
  fs.mkdirSync(exeDir);
  fs.writeFileSync(path.join(exeDir, 'WowClassic.exe'), '');
  assert.equal(looksLikeFlavorDir(exeDir), true);
});

test('normalizeWowDir resolves WoW root, _forever_, nested subfolders, and custom flavor dirs', (t) => {
  const root = tmpDir(t);
  const wowRoot = path.join(root, 'World of Warcraft');
  const forever = path.join(wowRoot, '_forever_');
  const addons = path.join(forever, 'Interface', 'AddOns');
  fs.mkdirSync(addons, { recursive: true });

  assert.equal(normalizeWowDir(null), null);
  assert.equal(normalizeWowDir(''), null);
  assert.equal(normalizeWowDir(wowRoot), forever);
  assert.equal(normalizeWowDir(forever), forever);
  assert.equal(normalizeWowDir(addons), forever);

  const custom = path.join(root, 'CustomFlavor');
  fs.mkdirSync(path.join(custom, 'WTF'), { recursive: true });
  assert.equal(normalizeWowDir(custom), custom);

  const unrelated = path.join(root, 'Random');
  fs.mkdirSync(unrelated);
  assert.equal(normalizeWowDir(unrelated), null);
});

test('findWowDir returns an existing configured folder and rejects a missing one', async (t) => {
  const root = tmpDir(t);
  const forever = path.join(root, '_forever_');
  fs.mkdirSync(forever);

  assert.equal(await findWowDir({ wowDir: forever }), forever);
  await assert.rejects(() => findWowDir({ wowDir: path.join(root, 'missing') }), /does not exist/);
});

test('process patterns match WoW executables on Windows and macOS without false positives', () => {
  assert.equal(WOW_PROCESS.test('"WowClassic.exe","1234","Console","1","200,000 K"'), true);
  assert.equal(WOW_PROCESS.test('"Wow.exe","5678","Console","1","100,000 K"'), true);
  assert.equal(WOW_PROCESS.test('"Battle.net.exe","1234","Console","1","50,000 K"'), false);
  assert.equal(WOW_PROCESS.test('"mywow.exe","1234","Console","1","50,000 K"'), false);

  assert.equal(MAC_WOW_PROCESS.test('/Applications/World of Warcraft/_forever_/World of Warcraft.app/Contents/MacOS/World of Warcraft'), true);
  assert.equal(MAC_WOW_PROCESS.test('/Applications/Battle.net.app/Contents/MacOS/Battle.net'), false);
});
