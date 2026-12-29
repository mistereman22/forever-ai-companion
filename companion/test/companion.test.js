// Companion install, screenshot -> echo -> Inbox.lua round trip, Lua string escaping, and binary Icon.tga preservation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADDON_SRC, loadConfig, wowPaths } from '../src/config.js';
import { install } from '../src/install.js';
import { handleRequest, readRequest } from '../src/watcher.js';
import { buildSystem } from '../src/prompt.js';
import { luaString as toLuaString } from '../src/inbox.js';
import { addonFiles } from '../src/assets.js';
import { decodeTGA } from '../src/image.js';
import { encodePNG, renderGrid, runLua } from './helpers.js';

function tempWow(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-wow-'));
  fs.mkdirSync(path.join(dir, 'Interface', 'AddOns'), { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('install creates addon, LoadOnDemand slots matching bundled interface version, and empty signals', (t) => {
  const cfg = { ...loadConfig(path.join(os.tmpdir(), 'no-config.json')), wowDir: tempWow(t), slots: 3, signals: 5 };
  const p = install(cfg, { log: () => {}, resetState: false });
  assert.ok(fs.existsSync(path.join(p.addonDir, 'WoWCopilot.toc')));
  assert.equal(fs.statSync(p.signal(1)).size, 0);
  assert.ok(fs.statSync(p.okSignal).size > 44);
  const bundledToc = fs.readFileSync(path.join(ADDON_SRC, 'WoWCopilot.toc'), 'utf8');
  const iface = bundledToc.match(/^## Interface:\s*(.+)$/m)?.[1]?.trim();
  const slotToc = fs.readFileSync(path.join(p.slotDir(3), 'WoWCopilot_S03.toc'), 'utf8');
  assert.match(slotToc, /## LoadOnDemand: 1/);
  assert.ok(iface && slotToc.includes(`## Interface: ${iface}`), 'slot TOC matches bundled addon Interface');
});

test('screenshot request -> answer in every slot + signal rung + dedup', async (t) => {
  const cfg = { ...loadConfig(path.join(os.tmpdir(), 'no-config.json')), wowDir: tempWow(t), slots: 3, signals: 5, provider: 'echo' };
  const p = install(cfg, { log: () => {}, resetState: false });

  const out = runLua(`
    local json = ns.Json.Encode({ v = 1, id = "abc123", sig = 2, lang = "es", question = "¿Dónde estoy?",
      context = { character = { name = "Thoradin", class = "Paladín", level = 24, race = "Enano" },
                  position = { zone = "Montañas de Alterac", x = 38.2, y = 46.7 } } })
    local W, H, cells = ns.Uplink.BuildGrid(ns.Uplink.Frame(json), 240)
    RESULT = W .. "," .. H .. "," .. table.concat(cells, ",")`);
  const [W, H, ...cells] = out.split(',').map(Number);
  const shot = path.join(p.screenshots, 'WoWScrnShot_111226_211500.png');
  fs.writeFileSync(shot, encodePNG(renderGrid(W, H, cells, { pitch: 6.2, noise: 5 })));

  const req = readRequest(shot);
  assert.equal(req.question, '¿Dónde estoy?');

  const state = { nextSig: 1, answers: [], processed: [] };
  const answer = await handleRequest(req, { cfg, paths: wowPaths(cfg.wowDir), state, system: buildSystem(''), save: () => {} });
  assert.ok(answer.ok);
  assert.ok(answer.answer.includes('Thoradin'));
  assert.equal(fs.statSync(p.signal(1)).size, 0);
  assert.ok(fs.statSync(p.signal(2)).size > 44);
  assert.equal(state.nextSig, 3);

  // Duplicate screenshot for same request id is ignored.
  assert.equal(await handleRequest(req, { cfg, paths: wowPaths(cfg.wowDir), state, system: '', save: () => {} }), null);

  // Inbox.lua compiles and loads cleanly in Lua.
  const inbox = fs.readFileSync(path.join(p.slotDir(2), 'Inbox.lua'), 'utf8');
  const result = runLua(`
    local chunk = assert(load(INBOX))
    chunk()
    local a = WoWCopilot_Inbox.answers[1]
    RESULT = a.id .. "|" .. tostring(a.ok) .. "|" .. a.answer`, { INBOX: inbox }, []);
  const [id, ok, text] = result.split('|');
  assert.equal(id, 'abc123');
  assert.equal(ok, 'true');
  assert.equal(text, answer.answer);
});

test('inbox escaping survives quotes, backslashes, newlines, Lua brackets, and UTF-8', () => {
  const tricky = 'Dijo "hola" \\ y luego\nnueva línea ]] [[ --[[ ñandú\ttab';
  const out = runLua(`
    local chunk = assert(load(INBOX))
    chunk()
    RESULT = WoWCopilot_Inbox.answers[1].answer`,
  { INBOX: `WoWCopilot_Inbox = { answers = { { answer = ${toLuaString(tricky)} } } }` }, []);
  assert.equal(out, tricky);
});

test('addonFiles preserves binary Icon.tga as a valid 256x256 32-bit TGA buffer', () => {
  const files = addonFiles();
  assert.equal(typeof files['WoWCopilot.toc'], 'string');
  assert.ok(Buffer.isBuffer(files['Icon.tga']), 'Icon.tga must stay a binary Buffer');
  assert.equal(files['Icon.tga'][16], 32, '32-bit BGRA with alpha');
  const decoded = decodeTGA(files['Icon.tga']);
  assert.equal(decoded.width, 256);
  assert.equal(decoded.height, 256);
});
