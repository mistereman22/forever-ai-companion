// Channel probe monitor and report generation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env, loadConfig, wowPaths } from '../src/config.js';
import { install } from '../src/install.js';
import { probeReport, startProbeMonitor } from '../src/probe.js';
import { handleRequest } from '../src/watcher.js';

function bumpMtime(file, ms) {
  const sec = ms / 1000;
  fs.utimesSync(file, sec, sec);
}

test('probe monitor sees which files the game wrote and classifies TTS voice families', async (t) => {
  const wow = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-probe-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-probe-data-'));
  const prevDataDir = env.dataDir;
  env.dataDir = dataDir;
  t.after(() => {
    env.dataDir = prevDataDir;
    fs.rmSync(wow, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const charDir = path.join(wow, 'WTF', 'Account', 'ACC', 'Forever', 'Sharp');
  fs.mkdirSync(charDir, { recursive: true });
  fs.mkdirSync(path.join(wow, 'Logs'), { recursive: true });
  const config = path.join(wow, 'WTF', 'Config.wtf');
  const addons = path.join(charDir, 'AddOns.txt');
  const macros = path.join(wow, 'WTF', 'Account', 'ACC', 'macros-cache.txt');
  fs.writeFileSync(config, 'SET gxMaximize "1"\n');
  fs.writeFileSync(addons, 'WoWCopilot: enabled\nWoWCopilot_S50: enabled\n');
  fs.writeFileSync(macros, 'VER 3 0000 "OTRA" "INV"\nEND\n');

  let clock = 1_700_000_000_000;
  bumpMtime(config, clock);
  bumpMtime(addons, clock);
  bumpMtime(macros, clock);

  const monitor = startProbeMonitor({ wowDir: wow, intervalMs: 60_000, now: () => clock });
  t.after(() => monitor.stop());
  monitor.activate();

  const actionSec = Math.floor(clock / 1000);
  clock += 500;
  fs.writeFileSync(config, 'SET gxMaximize "1"\nSET wwcpProbe "WWCP-PROBE-1234"\n');
  fs.writeFileSync(addons, 'WoWCopilot: enabled\nWoWCopilot_S50: disabled\n');
  bumpMtime(config, clock);
  bumpMtime(addons, clock);
  monitor.scan();

  const probe = {
    token: '1234',
    actions: { cvar: actionSec, addons: actionSec, macro: actionSec, chat: actionSec, tts: actionSec },
    results: { cvar: 'ok', addons: 'ok', macro: 'ok', chat: 'not available', tts: 'not available' },
    ttsVoices: [{ name: 'Microsoft Zira Desktop - English (United States)' }],
    flashClientIcon: true,
  };
  const fakeVoices = { sapi: ['Microsoft Zira Desktop'], onecore: ['Microsoft Mark'] };
  const { report } = await probeReport(probe, monitor, { voices: fakeVoices });

  assert.equal(report.channels.cvar.works, true);
  assert.equal(report.channels.addons.works, true);
  assert.equal(report.channels.macro.works, false);
  assert.equal(report.channels.chat.works, false);
  assert.equal(report.channels.chat.api, 'not available');
  assert.ok(report.channels.cvar.seconds >= 0 && report.channels.cvar.seconds < 2);
  assert.equal(report.tts.family, process.platform === 'darwin' ? 'mac' : 'sapi');
  assert.ok(fs.existsSync(path.join(dataDir, 'probe-report.json')));

  if (process.platform !== 'darwin') {
    const oneCore = await probeReport(
      { ...probe, ttsVoices: [{ name: 'Microsoft Mark - English (United States)' }] },
      monitor,
      { voices: fakeVoices },
    );
    assert.equal(oneCore.report.tts.family, 'onecore');
  }
});

test('the probe monitor stays idle until activated, reads only appended chat tail, and auto-stops after activeMs', (t) => {
  const wow = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-probe-'));
  t.after(() => fs.rmSync(wow, { recursive: true, force: true }));
  fs.mkdirSync(path.join(wow, 'Logs'), { recursive: true });
  fs.mkdirSync(path.join(wow, 'WTF'), { recursive: true });
  const chat = path.join(wow, 'Logs', 'WoWChatLog.txt');
  const config = path.join(wow, 'WTF', 'Config.wtf');
  fs.writeFileSync(chat, 'old chat line\n'.repeat(1000));
  fs.writeFileSync(config, 'SET a "1"\n');

  let clock = 1_700_000_000_000;
  bumpMtime(chat, clock);
  bumpMtime(config, clock);

  const reads = [];
  const realRead = fs.readSync;
  fs.readSync = (fd, buf, off, len, pos) => { reads.push(len); return realRead(fd, buf, off, len, pos); };
  t.after(() => { fs.readSync = realRead; });

  const monitor = startProbeMonitor({ wowDir: wow, intervalMs: 60_000, activeMs: 300, now: () => clock });
  t.after(() => monitor.stop());

  // Idle before activate(): files are not read at all.
  fs.appendFileSync(chat, 'WWCP-PROBE-1 private chat\n');
  bumpMtime(chat, clock + 10);
  assert.equal(monitor.active(), false);
  assert.deepEqual(reads, []);
  assert.deepEqual(monitor.events, []);

  // Activate establishes baseline; only appended bytes are read on the next scan.
  monitor.activate();
  assert.equal(monitor.active(), true);
  clock += 50;
  const line = 'You whisper: WWCP-PROBE-42\n';
  fs.appendFileSync(chat, line);
  bumpMtime(chat, clock);
  monitor.scan();
  assert.deepEqual(monitor.events.map((e) => e.tokens), [['42']]);
  assert.ok(reads.length > 0 && reads.every((n) => n <= line.length), `expected tail-only reads, got ${reads}`);

  // Past activeMs: monitor stops itself on scan and ignores later writes.
  clock += 500;
  monitor.scan();
  assert.equal(monitor.active(), false);
  const before = reads.length;
  fs.appendFileSync(chat, 'WWCP-PROBE-43\n');
  bumpMtime(chat, clock + 10);
  assert.equal(reads.length, before);
});

test('probeStart request activates the monitor and is answered locally without calling the AI', async (t) => {
  const wow = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-wow-'));
  t.after(() => fs.rmSync(wow, { recursive: true, force: true }));
  fs.mkdirSync(path.join(wow, 'Interface', 'AddOns'), { recursive: true });
  const cfg = { ...loadConfig(path.join(os.tmpdir(), 'no-config.json')), wowDir: wow, slots: 2, signals: 3, provider: 'nope' };
  install(cfg, { log: () => {}, resetState: false });
  let activated = 0;
  const probeMonitor = { activate: () => { activated++; }, active: () => true, scan: () => {}, events: [] };
  const state = { nextSig: 1, answers: [], processed: [] };

  const answer = await handleRequest(
    { id: 'p1', question: 'Invisible channel test: start recording', probeStart: '123', lang: 'en' },
    { cfg, paths: wowPaths(wow), state, system: '', save: () => {}, probeMonitor },
  );
  assert.equal(activated, 1);
  assert.equal(answer.ok, true, 'answered locally without invoking provider');
  assert.ok(answer.answer.length > 0);
});
