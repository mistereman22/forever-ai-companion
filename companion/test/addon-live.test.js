// Live.lua beacon state machine and deferred C_Sound.IsPlaying mailbox signal protocol.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runLua } from './helpers.js';
import { ALL_ADDON_FILES, FAKE_UI, PRELUDE_DRIVE } from './addon-harness.js';

const STATUS_UI = `${FAKE_UI}${PRELUDE_DRIVE}
  PLAYING = {}
  PlaySoundFile = function(path) return PLAYING[path:match("sig\\\\([%w%-]+)%.wav$") or ""] == true end
`;

const DEFERRED_SOUND = (isMac) => `${FAKE_UI}${PRELUDE_DRIVE}
  IsMacClient = function() return ${isMac} end
  REAL = { ok = true, st = true }
  HANDLES = {}
  PlaySoundFile = function(path)
    HANDLES[#HANDLES + 1] = path:match("sig\\\\([%w%-]+)%.wav$") or ""
    return true, #HANDLES
  end
  StopSound = function() end
  C_Sound = { IsPlaying = function(h) return REAL[HANDLES[h]] == true end }
  TIMERS = {}
  C_Timer.After = function(_, fn) TIMERS[#TIMERS + 1] = fn end
  function FLUSH() local list = TIMERS; TIMERS = {}; for _, fn in ipairs(list) do fn() end end
  LOADS, LOADED = 0, {}
  C_AddOns = {
    IsAddOnLoaded = function(n) return LOADED[n] end,
    LoadAddOn = function(n) LOADED[n] = true; LOADS = LOADS + 1; return true end,
    EnableAddOn = function() end,
  }
`;

test('Live:CheckApp tracks closed, ready, reason, stale/stuck, restart, nosound, and unknown states', () => {
  const out = runLua(`
    START()
    ns.UI:Show()
    local function step(dt) NOW = NOW + (dt or 2); return ns.Live:CheckApp() end

    PLAYING = { ok = true, st = true }
    local s0 = step()                                      -- checking
    local sClosed = step()                                 -- closed
    PLAYING.beat1 = true; local sStillClosed = step()      -- one beat not yet switched
    PLAYING.beat1, PLAYING.beat2 = nil, true
    local sReady = step()                                  -- beat switched -> ready
    PLAYING["need-login"] = true; PLAYING.beat1, PLAYING.beat2 = true, nil
    local sLogin = step()                                  -- need-login
    PLAYING["need-login"] = nil; PLAYING.beat1, PLAYING.beat2 = nil, true
    step()
    PLAYING.beat1, PLAYING.beat2 = nil, nil
    local sGap = step()                                    -- single silent check tolerated -> ready
    PLAYING.beat1 = true; step()
    local sStuck = ""
    for i = 1, 10 do sStuck = step(); if sStuck == "stuck" then break end end
    PLAYING.beat1, PLAYING.beat2 = nil, true
    local sRecovered = step()
    local sAfterSleep = step(60)                           -- long gap does not false-stuck
    PLAYING.st = nil; local sRestart = step()
    PLAYING.ok = nil; local sNoSound = step()
    PLAYING = { ok = true, st = true, beat1 = true, beat2 = true }
    local sUnknown = ""
    for i = 1, 6 do sUnknown = step(); if sUnknown == "unknown" then break end end
    local unknownBar = ns.UI.channel.textValue or ""

    RESULT = table.concat({
      s0, sClosed, sStillClosed, sReady, sLogin, sGap, sStuck, sRecovered,
      sAfterSleep, sRestart, sNoSound, sUnknown, tostring(#unknownBar > 0),
    }, "|")
  `, {}, ALL_ADDON_FILES, STATUS_UI);
  assert.equal(out, 'checking|closed|closed|ready|need-login|ready|stuck|ready|ready|restart|nosound|unknown|true');
});

for (const [label, isMac] of [['macOS', true], ['Windows', false]]) {
  test(`deferred C_Sound.IsPlaying (${label}): opens a mailbox only when the signal actually plays`, () => {
    const out = runLua(`
      START()
      FLUSH()
      ns.Core.AnyPending = function() return true end
      local first = ns.db.nextSig
      for i = 1, 15 do ns.Live:Tick(); FLUSH() end
      local idle = LOADS .. "/" .. ns.db.nextSig
      REAL[string.format("%03d", ns.db.nextSig)] = true
      ns.Live:Tick(); FLUSH()
      local rung = LOADS .. "/" .. ns.db.nextSig
      for i = 1, 5 do ns.Live:Tick(); FLUSH() end
      RESULT = first .. "#" .. idle .. "#" .. rung .. "#" .. LOADS .. "#" .. tostring(ns.Live.deferred)
    `, {}, ALL_ADDON_FILES, DEFERRED_SOUND(isMac));
    const [first, idle, rung, after, deferred] = out.split('#');
    assert.equal(deferred, 'true');
    assert.equal(idle, `0/${first}`);
    assert.equal(rung, `1/${Number(first) + 1}`);
    assert.equal(after, '1');
  });
}

test('deferred startup scan skips pre-rung signals, tracks app state, and falls back safely without C_Sound', () => {
  const scan = runLua(`
    REAL["001"], REAL["002"], REAL["003"] = true, true, true
    START()
    local during = tostring(ns.Live.scanning)
    for i = 1, 5 do FLUSH() end
    RESULT = during .. "#" .. ns.db.nextSig .. "#" .. tostring(ns.Live.scanning)
  `, {}, ALL_ADDON_FILES, DEFERRED_SOUND(true));
  assert.equal(scan, 'true#4#false');

  const states = runLua(`
    START()
    ns.UI:Show()
    FLUSH()
    local out = {}
    local function check() NOW = NOW + 2; ns.Live:CheckApp(); FLUSH(); out[#out + 1] = ns.Live:AppState() end
    check(); check()
    REAL.beat1 = true; check()
    REAL.beat1, REAL.beat2 = nil, true; check()
    REAL["need-ai"] = true; REAL.beat1, REAL.beat2 = true, nil; check()
    RESULT = table.concat(out, ",")
  `, {}, ALL_ADDON_FILES, DEFERRED_SOUND(true));
  assert.equal(states.split(',').slice(-4).join(','), 'closed,closed,ready,need-ai');

  const noCSound = runLua(`
    START()
    ns.Core.AnyPending = function() return true end
    for i = 1, 10 do ns.Live:Tick() end
    RESULT = LOADS .. "#" .. tostring(ns.Live.soundOK) .. "#" .. ns.Live:CheckApp()
  `, {}, ALL_ADDON_FILES, `${DEFERRED_SOUND(true)}C_Sound = nil\n`);
  assert.equal(noCSound, '0#false#unknown');
});
