// Invisible voice channel: addon base64 + chunking (real Lua), app reassembly,
// voice inbox privacy, and machine-wide engine safety checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runLua } from './helpers.js';
import { createAssembler, startVoiceInbox } from '../src/voice-inbox.js';
import { ttsEngineSource } from '../src/assets.js';
import {
  ENGINE_CLSID, elevatedBootstrap, machineDll, machineEngineVerdict, machineRegFile, psQuote,
} from '../src/tts-voice.js';

test('Lua base64 matches the standard encoding', () => {
  for (const s of ['', 'a', 'ab', 'abc', 'hola ñandú {"x":1}', '\u0000ÿ\u0010binario']) {
    const out = runLua('RESULT = ns.Voice.Base64(S)', { S: s }, ['Voice.lua']);
    assert.equal(out, Buffer.from(s, 'utf8').toString('base64'), JSON.stringify(s));
  }
});

test('a request spoken in chunks by the addon is reassembled by the app', () => {
  const out = runLua(`
    SPOKEN = {}
    C_VoiceChat = {
      GetTtsVoices = function() return { { voiceID = 0, name = "Microsoft Zira Desktop - English (United States)" },
                                         { voiceID = 3, name = "WoWCopilot - English (United States)" } } end,
      SpeakText = function(id, text, rate, volume, overlap)
        assert(id == 3, "wrong voice"); assert(overlap == true, "must queue"); assert(volume == 0, "must be silent")
        SPOKEN[#SPOKEN + 1] = text
      end,
    }
    assert(ns.Voice:Available())
    local parts = {}
    for i = 1, 400 do parts[i] = '{"quest":"Misión ' .. i .. ' ñ","n":' .. i .. '}' end
    local json = '{"id":"v1","question":"¿Me oyes?","context":{"quests":[' .. table.concat(parts, ",") .. ']}}'
    local frame = ns.Uplink.Frame(json)
    assert(ns.Voice:Send(frame, "v0"))
    assert(#SPOKEN == 1, "expected a single phrase, got " .. #SPOKEN)
    SPOKEN = {}
    ns.Voice.CHUNK = 1000
    assert(ns.Voice:Send(frame, "v1"))
    RESULT = json .. "\\0" .. table.concat(SPOKEN, "\\0")
  `, {}, ['Json.lua', 'Uplink.lua', 'Voice.lua']);
  const [json, ...spoken] = out.split('\0');
  assert.ok(spoken.length > 1, 'should be split in several messages');
  for (const s of spoken) assert.ok(s.length <= 1000 + 20);
  for (const s of spoken) assert.match(s, /^WWCP:v1:\d+\/\d+:/);
  assert.equal(Buffer.from(spoken[0].split(':')[3], 'base64').toString('latin1', 0, 4), 'WWCP', 'frame mark');
  const asm = createAssembler();
  assert.equal(asm.add('Hola, esto lo lee el chat'), null);
  let payload = null;
  for (const s of [...spoken].reverse()) payload = asm.add(s) || payload;
  assert.ok(payload);
  assert.equal(payload.toString('utf8'), json);
});

test('a real-sized question is one phrase, and no phrase reaches the game\'s cut', () => {
  const GAME_CUT = 29997;
  const out = runLua(`
    SPOKEN = {}
    C_VoiceChat = {
      GetTtsVoices = function() return { { voiceID = 3, name = "WoWCopilot" } } end,
      SpeakText = function(id, text) SPOKEN[#SPOKEN + 1] = #text end,
    }
    assert(ns.Voice:Available())
    local function ask(base64Chars)
      SPOKEN = {}
      local bytes = {}
      for i = 1, math.floor(base64Chars * 3 / 4) do bytes[i] = string.char((i * 37) % 256) end
      assert(ns.Voice:Send(table.concat(bytes), "17946751069423"))
      return #SPOKEN .. ":" .. math.max(table.unpack(SPOKEN))
    end
    RESULT = ask(17800) .. "," .. ask(23900) .. "," .. ask(ns.Voice.MAX_FRAME_BYTES * 4 / 3)
  `, {}, ['Json.lua', 'Uplink.lua', 'Voice.lua']);
  const [normal, big, max] = out.split(',').map((s) => s.split(':').map(Number));
  assert.equal(normal[0], 1, 'a normal question is a single phrase');
  assert.equal(big[0], 1);
  assert.ok(max[0] > 1);
  for (const [, longest] of [normal, big, max]) assert.ok(longest < GAME_CUT - 4000, `phrase of ${longest} characters`);
});

test('messages wrapped in the game\'s "Start"/"End" bookmarks still reassemble', () => {
  const out = runLua(`
    SPOKEN = {}
    C_VoiceChat = {
      GetTtsVoices = function() return { { voiceID = 3, name = "WoWCopilot - English (United States)" } } end,
      SpeakText = function(id, text) SPOKEN[#SPOKEN + 1] = text end,
    }
    assert(ns.Voice:Available())
    local json = '{"id":"w1","question":"' .. string.rep("¿Gnomeregan? ", 300) .. '"}'
    assert(ns.Voice:Send(ns.Uplink.Frame(json), "w1"))
    RESULT = json .. "\\0" .. table.concat(SPOKEN, "\\0")
  `, {}, ['Json.lua', 'Uplink.lua', 'Voice.lua']);
  const [json, ...spoken] = out.split('\0');
  const asm = createAssembler();
  let payload = null;
  for (const s of spoken) payload = asm.add(`Start${s}End`) || payload;
  assert.ok(payload);
  assert.equal(payload.toString('utf8'), json);
});

test('Voice:Find and Voice:Available select the WoWCopilot voice or fall back cleanly', () => {
  const pick = (names) => runLua(`
    C_VoiceChat = { GetTtsVoices = function() local l = {} for i, n in ipairs(NAMES) do l[i] = { voiceID = i, name = n } end return l end }
    RESULT = tostring(ns.Voice:Available()) .. ":" .. tostring(ns.Voice:Find())`,
  {}, ['Voice.lua'], `NAMES = { ${names.map((n) => JSON.stringify(n)).join(', ')} }`);
  assert.equal(pick(['Microsoft Zira', 'WoWCopilot - English']), 'true:2');
  assert.equal(pick(['Microsoft Zira']), 'false:nil');
});

test('machine registration stays out of AppData, clears old CLSID first, and matches the C# engine GUID', () => {
  const reg = machineRegFile();
  assert.ok(
    reg.indexOf(`[-HKEY_LOCAL_MACHINE\\SOFTWARE\\Classes\\CLSID\\${ENGINE_CLSID}]`) <
    reg.indexOf(`[HKEY_LOCAL_MACHINE\\SOFTWARE\\Classes\\CLSID\\${ENGINE_CLSID}]`),
    'old CLSID cleared before registering',
  );
  assert.doesNotMatch(reg, /AppData/i, 'machine-wide CodeBase never points into a user folder');
  assert.ok(ttsEngineSource().includes(`Guid("${ENGINE_CLSID.replace(/[{}]/g, '')}")`), 'JS and C# share the same CLSID');
});

test('PowerShell quoting escapes ASCII and typographic apostrophes and bootstrap stays under ShellExecuteEx limit', () => {
  assert.equal(psQuote("a'b‘c’d"), "'a''b‘‘c’’d'");
  const boot = elevatedBootstrap('C:\\Users\\Ana Pérez Rodríguez\\AppData\\Roaming\\WoWCopilot\\wow-copilot-voice-1731700000000.ps1', 'f'.repeat(64));
  assert.ok(boot.length < 1800, `bootstrap is ${boot.length} characters`);
  const decoded = Buffer.from(boot, 'base64').toString('utf16le');
  assert.ok(decoded.includes('f'.repeat(64)));
});

test('the app reads the voice inbox and deletes processed messages', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-voice-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'WoWCopilot', 'tts-inbox');
  const frameText = (id, json) => {
    const b64 = runLua('RESULT = ns.Voice.Base64(ns.Uplink.Frame(J))', { J: json }, ['Json.lua', 'Uplink.lua', 'Voice.lua']);
    return `WWCP:${id}:1/1:${b64}`;
  };
  const got = [];
  const inbox = startVoiceInbox({ dir, intervalMs: 1_000_000, onPayload: (p) => got.push(p.toString('utf8')) });
  t.after(() => inbox.stop());
  assert.ok(fs.existsSync(dir));
  fs.writeFileSync(path.join(dir, '1.txt'), frameText('n1', '{"id":"n1"}'));
  inbox.poll();
  assert.deepEqual(got, ['{"id":"n1"}']);
  assert.deepEqual(fs.readdirSync(dir), [], 'read messages are removed');
});

test('machineEngineVerdict classifies user-folder, up-to-date, stale, and missing registrations', () => {
  const marker = (v) => () => v;
  const none = () => { throw new Error('missing'); };
  const prot = `file:///${machineDll().replace(/\\/g, '/')}`;
  const userCopy = 'file:///C:/Users/x/AppData/Local/Programs/WoWCopilot/WoWCopilotTts.dll';
  assert.equal(machineEngineVerdict({ codeBase: userCopy }, { sourceHash: 'h1', readMarker: marker('h1') }), 'outside');
  assert.equal(machineEngineVerdict({ codeBase: prot }, { sourceHash: 'h1', readMarker: marker('h1\n') }), 'ok');
  assert.equal(machineEngineVerdict({ codeBase: prot.toUpperCase().replace('FILE:', 'file:') }, { sourceHash: 'h1', readMarker: marker('h1') }), 'ok');
  assert.equal(machineEngineVerdict({ codeBase: prot }, { sourceHash: 'h2', readMarker: marker('h1') }), 'stale');
  assert.equal(machineEngineVerdict({ codeBase: prot }, { sourceHash: 'h2', readMarker: none }), 'stale');
  assert.equal(machineEngineVerdict(null, { sourceHash: 'h1', readMarker: none }), 'none');
});

test('voice inbox never logs foreign speech and deletes processed files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-voice-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'tts-inbox');
  const logs = [];
  const inbox = startVoiceInbox({ dir, intervalMs: 1_000_000, onPayload: () => {}, log: (m) => logs.push(m) });
  t.after(() => inbox.stop());
  fs.writeFileSync(path.join(dir, '1.txt'), 'Your bank PIN is 4321, reading it aloud');
  fs.writeFileSync(path.join(dir, '2.txt'), 'WWCP-VOICE-TEST volume0 1731700000');
  inbox.poll();
  assert.ok(!logs.some((l) => /PIN|4321|aloud/.test(l)), logs.join('\n'));
  assert.ok(logs.length >= 1, 'voice test marker is logged');
  assert.deepEqual(fs.readdirSync(dir), [], 'everything read is removed');
});
