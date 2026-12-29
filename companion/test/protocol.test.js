// Cross-language wire protocol contract between JS companion and Lua addon (Live.lua).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, loadConfig } from '../src/config.js';
import { CHOICES, REASONS } from '../src/beacon.js';
import { runLua } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const live = fs.readFileSync(path.resolve(root, '..', 'addon', 'WoWCopilot', 'Live.lua'), 'utf8');

test('Live.lua uses the same slot and signal counts as config defaults', () => {
  const out = runLua('RESULT = ns.Live.SLOTS .. "," .. ns.Live.SIGNALS', {}, ['Live.lua'],
    'C_Timer = { NewTicker = function() end }; CreateFrame = function() return { RegisterEvent = function() end, SetScript = function() end } end');
  const [slots, signals] = out.split(',').map(Number);
  assert.equal(slots, DEFAULTS.slots);
  assert.equal(signals, DEFAULTS.signals);
});

test('Live.lua listens for every beacon status reason and choice file', () => {
  for (const name of [...REASONS, ...CHOICES]) {
    assert.ok(live.includes(`"${name}"`), `Live.lua is missing beacon file "${name}"`);
  }
});

test('config.json cannot override the pinned protocol counts', (t) => {
  const cfg = { ...DEFAULTS, slots: 80, signals: 900 };
  const file = path.join(os.tmpdir(), `wwcp-protocol-${process.pid}.json`);
  t.after(() => fs.rmSync(file, { force: true }));
  fs.writeFileSync(file, JSON.stringify(cfg));
  const loaded = loadConfig(file);
  assert.equal(loaded.slots, DEFAULTS.slots);
  assert.equal(loaded.signals, DEFAULTS.signals);
});
