// Every settings save restarts the watcher. An answer still being processed
// by the previous watcher must land in the new one's state, not roll it back.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { env, loadConfig, wowPaths } from '../src/config.js';
import { install } from '../src/install.js';
import { loadState } from '../src/state.js';
import { startWatcher } from '../src/watcher.js';
import { encodePNG, renderGrid, runLua } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, fn) {
  for (let i = 0; i < 250; i++) {
    if (fn()) return;
    await sleep(25);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function shot(dir, id, marker) {
  const out = runLua(`
    local json = ns.Json.Encode({ v = 1, id = "${id}", sig = 1, question = "${marker} question",
      context = { character = { name = "Test", class = "Hunter", level = 24 } } })
    local W, H, cells = ns.Uplink.BuildGrid(ns.Uplink.Frame(json), 240)
    RESULT = W .. "," .. H .. "," .. table.concat(cells, ",")`);
  const [W, H, ...cells] = out.split(',').map(Number);
  fs.writeFileSync(path.join(dir, `WoWScrnShot_${marker}_111226_211500.png`),
    encodePNG(renderGrid(W, H, cells, { pitch: 6.2 })));
}

test('an answer in flight survives the restart a settings save does', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-restart-data-'));
  const wowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-restart-wow-'));
  const prevDataDir = env.dataDir;
  const prevAppData = process.env.APPDATA;
  env.dataDir = dataDir;
  process.env.APPDATA = path.join(dataDir, 'roaming');
  t.after(() => {
    env.dataDir = prevDataDir;
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    fs.rmSync(wowDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  const cfg = { ...loadConfig(path.join(os.tmpdir(), 'no-config.json')), wowDir, slots: 2, signals: 3, provider: 'openai', timeoutMs: 5000, pollMs: 25 };
  cfg.openai = { baseUrl: 'REPLACED', model: 'scripted' };
  install(cfg, { log: () => {}, resetState: false });
  const paths = wowPaths(wowDir);

  // Release ALPHA deterministically only after BETA has arrived post-restart.
  let releaseAlpha;
  const alphaGate = new Promise((r) => { releaseAlpha = r; });
  const hits = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      if (raw.includes('ALPHA')) {
        hits.push('ALPHA');
        await alphaGate;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'Alpha answer.' } }] }));
      } else {
        hits.push('BETA');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'Beta answer.' } }] }));
        releaseAlpha();
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  cfg.openai.baseUrl = `http://127.0.0.1:${srv.address().port}/v1`;

  let first = null;
  let second = null;
  t.after(() => {
    first?.stop();
    second?.stop();
    srv.close();
    srv.closeAllConnections();
  });

  const state = loadState();
  first = startWatcher({ cfg, wowDir, log: () => {}, screenReader: false, state });
  shot(paths.screenshots, 'rs-a', 'ALPHA');
  await waitFor('ALPHA to reach server', () => hits.includes('ALPHA'));

  first.stop();
  second = startWatcher({ cfg, wowDir, log: () => {}, screenReader: false, state });
  shot(paths.screenshots, 'rs-b', 'BETA');

  await waitFor('both answers in state.json', () =>
    ['rs-a', 'rs-b'].every((id) => loadState().answers.some((a) => a.id === id)));
  const saved = loadState();
  assert.ok(saved.answers.every((a) => a.ok));
  assert.equal(saved.nextSig, 3, 'signal numbering moved on twice, never back');
  assert.ok(state.answers.some((a) => a.id === 'rs-a'), 'in-flight answer landed in running state');
  const inbox = fs.readFileSync(path.join(paths.slotDir(1), 'Inbox.lua'), 'utf8');
  assert.ok(inbox.includes('Alpha answer.') && inbox.includes('Beta answer.'));
});
