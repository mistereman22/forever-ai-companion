// Static syntax and asset-wiring checks for JS entrypoints, addon Lua files, and window assets.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ADDON_SRC } from '../src/config.js';
import { luaSyntaxError } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? jsFiles(p) : /\.[cm]?js$/.test(e.name) ? [p] : [];
  });
}

test('every JavaScript file parses', () => {
  for (const file of [...jsFiles(path.join(root, 'src')), ...jsFiles(path.join(root, 'bin')), ...jsFiles(path.join(root, 'scripts'))]) {
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${path.relative(root, file)}: ${r.stderr}`);
  }
});

test('every addon Lua file compiles', () => {
  for (const f of fs.readdirSync(ADDON_SRC).filter((n) => n.endsWith('.lua'))) {
    assert.equal(luaSyntaxError(fs.readFileSync(path.join(ADDON_SRC, f), 'utf8'), f), null, f);
  }
});

test("the app window's linked /ui/ assets exist and i18n module wiring resolves", async () => {
  const html = fs.readFileSync(path.join(root, 'src', 'app', 'ui.html'), 'utf8');
  const refs = [...html.matchAll(/(?:href|src)="(\/ui\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length >= 2, 'the page links style and script assets');
  for (const ref of refs) {
    const file = path.join(root, 'src', 'app', ...ref.slice(1).split('/'));
    assert.ok(fs.existsSync(file), `${ref} exists`);
  }
  await import('../src/app/ui/i18n/index.js');
});
