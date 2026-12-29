// Beacon status files (sig/*.wav): install layout, non-destructive upgrades,
// beat/reason/choice state machine, and silence on stop.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHOICES, REASONS, createStatusFiles, startBeacon, statusFile } from '../src/beacon.js';
import { wowPaths } from '../src/config.js';
import { ensureAddon, install } from '../src/install.js';

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-beacon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const playing = (p, name) => fs.statSync(statusFile(p, name)).size > 0;
const snapshot = (p) => Object.fromEntries(['st', 'beat1', 'beat2', ...REASONS, ...CHOICES].map((n) => [n, playing(p, n)]));

test('the installer creates every status file: only the marker plays', (t) => {
  const dir = tmp(t);
  install({ slots: 2, signals: 3 }, { wowDir: dir, log: () => {}, resetState: false, wowRunning: false });
  const p = wowPaths(dir);
  assert.deepEqual(snapshot(p), { st: true, beat1: false, beat2: false, 'need-ai': false, 'need-login': false, problem: false, strip: false, 'db-ready': false });
});

test('updating an older install adds missing status files and preserves existing ones', (t) => {
  const dir = tmp(t);
  const cfg = { slots: 2, signals: 3 };
  install(cfg, { wowDir: dir, log: () => {}, resetState: false, wowRunning: false });
  const p = wowPaths(dir);
  for (const n of ['st', 'beat1', 'beat2', ...REASONS]) fs.rmSync(statusFile(p, n));
  fs.writeFileSync(statusFile(p, 'beat1'), Buffer.from('RIFF'));
  assert.equal(ensureAddon(cfg, { wowDir: dir, wowRunning: false }), true);
  assert.equal(playing(p, 'st'), true);
  assert.equal(playing(p, 'beat1'), true);
  assert.equal(playing(p, 'need-ai'), false);
});

test('beat, reason, and choice files track state and silence on stop', (t) => {
  const dir = tmp(t);
  const p = wowPaths(dir);
  createStatusFiles(p);
  let reason = 'need-ai';
  let stripOnly = false;
  let dbReady = false;
  const b = startBeacon({
    paths: () => p,
    reason: () => reason,
    stripOnly: () => stripOnly,
    dbReady: () => dbReady,
    intervalMs: 60_000,
  });
  t.after(() => b.stop());

  const first = snapshot(p);
  assert.equal(first.beat1 !== first.beat2, true, 'exactly one beat plays');
  assert.equal(first['need-ai'], true);
  assert.equal(first.strip, false);
  assert.equal(first['db-ready'], false);

  // refresh(): updates reason and choice flags without advancing the beat.
  reason = 'need-login';
  stripOnly = true;
  dbReady = true;
  b.refresh();
  const second = snapshot(p);
  assert.deepEqual([second.beat1, second.beat2], [first.beat1, first.beat2]);
  assert.deepEqual([second['need-ai'], second['need-login'], second.problem], [false, true, false]);
  assert.equal(second.strip, true);
  assert.equal(second['db-ready'], true);

  reason = null;
  stripOnly = false;
  dbReady = false;
  b.refresh();
  assert.deepEqual(REASONS.map((r) => playing(p, r)), [false, false, false]);
  assert.equal(playing(p, 'strip'), false);
  assert.equal(playing(p, 'db-ready'), false);

  stripOnly = true;
  dbReady = true;
  b.refresh();
  b.stop();
  assert.deepEqual(snapshot(p), { st: true, beat1: false, beat2: false, 'need-ai': false, 'need-login': false, problem: false, strip: false, 'db-ready': false });
});

test('the beat switches on every tick without both playing simultaneously', async (t) => {
  const dir = tmp(t);
  const p = wowPaths(dir);
  createStatusFiles(p);
  const b = startBeacon({ paths: () => p, reason: () => null, intervalMs: 30 });
  t.after(() => b.stop());
  const seen = new Set();
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 15));
    const s = snapshot(p);
    assert.equal(s.beat1 && s.beat2, false, 'never both at once');
    if (s.beat1 || s.beat2) seen.add(s.beat1 ? 1 : 2);
  }
  assert.deepEqual([...seen].sort(), [1, 2]);
});

test('no game folder, or an addon without status files: nothing is written', (t) => {
  const dir = tmp(t);
  const p = wowPaths(dir);
  const none = startBeacon({ paths: () => null, reason: () => null });
  none.stop();
  const old = startBeacon({ paths: () => p, reason: () => null });
  old.stop();
  assert.equal(fs.existsSync(p.sigDir), false);
});
