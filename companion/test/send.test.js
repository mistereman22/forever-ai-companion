// End-to-end addon send path: uplink strip encoding, delta hashing, frame/texture limits,
// linked items & vendor trimming, voice fallback/recovery, proactive tips, and channel probes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runLua } from './helpers.js';
import { ALL_ADDON_FILES, FAKE_UI, PRELUDE_DRIVE, decodeDump } from './addon-harness.js';
import { createAssembler } from '../src/voice-inbox.js';

const VOICE_ON = `${FAKE_UI}${PRELUDE_DRIVE}
  SPOKEN = {}
  C_VoiceChat = {
    GetTtsVoices = function() return { { voiceID = 7, name = "WoWCopilot" } } end,
    SpeakText = function(_, text) SPOKEN[#SPOKEN + 1] = text; return true end,
  }
  C_Timer.After = function(_, fn) fn() end
  function UNTIL_IDLE()
    for i = 1, 6000 do
      if not ns.Core.working and not ns.Uplink.busy then return end
      RUN_FRAMES(1)
    end
  end
`;

test('asking shows a thin strip (no screenshot, UI untouched), carries game language, and decodes cleanly', () => {
  const out = runLua(`
    START()
    local first, frames = ASK("test")
    RUN_FRAMES(40)
    RESULT = first .. "#" .. frames .. ";" .. SHOTS .. ";" .. tostring(ns.Uplink.grid.shown) .. ";" .. tostring(ns.Uplink.busy) .. ";" .. UIParent.alpha
  `, {}, ALL_ADDON_FILES, FAKE_UI + PRELUDE_DRIVE);
  const [dump, after] = out.split('#');
  const [frames, shots, shownAfter, busy, alpha] = after.split(';');
  assert.ok(Number(frames) > 1, `preparation spread over frames (took ${frames})`);
  assert.equal(shots, '0');
  assert.equal(alpha, '1');
  assert.equal(shownAfter, 'false');
  assert.equal(busy, 'false');
  const { req, stripPx } = decodeDump(dump);
  assert.equal(req.question, 'test');
  assert.equal(req.lang, 'en');
  assert.equal(req.context.quests.length, 30);
  assert.ok(stripPx <= 60, `strip is ${stripPx}px tall`);

  const dumpEs = runLua('START(); RESULT = ASK("¿Qué hago?")', {}, ALL_ADDON_FILES, 'LOCALE = "esES"\n' + FAKE_UI + PRELUDE_DRIVE);
  assert.equal(decodeDump(dumpEs).req.lang, 'es');
});

test('second question sends only sections whose hash changed after acknowledgement', () => {
  const out = runLua(`
    START()
    local first = ASK("primera")
    RUN_FRAMES(40)
    local msgs = ns.Chats:Current().messages; local id = msgs[#msgs].id
    ns.Core:ApplyInbox({ answers = { { id = id, ok = true, answer = "ok" } } })
    C_QuestLog.GetQuestObjectives = function(qid)
      if qid == 1005 then return { { text = "Algo: 4/10", finished = false } } end
      return { { text = "Algo: 3/10", finished = false } }
    end
    FIRE("QUEST_LOG_UPDATE")
    local second = ASK("segunda")
    RESULT = first .. "#" .. second
  `, {}, ALL_ADDON_FILES, FAKE_UI + PRELUDE_DRIVE);
  const [d1, d2] = out.split('#');
  const first = decodeDump(d1).req;
  const second = decodeDump(d2);
  assert.ok(first.hashes.character && first.hashes.quests);
  assert.deepEqual(Object.keys(second.req.same).sort(), Object.keys(first.hashes).filter((k) => k !== 'quests').sort());
  assert.ok(second.req.context.quests);
  assert.equal(second.req.context.character, undefined);
  assert.ok(JSON.stringify(second.req).length < JSON.stringify(first).length);
});

test('oversized requests trim to MAX_FRAME_BYTES and Fits() enforces the 16384-texture client limit', () => {
  const big = FAKE_UI.replace('return 30 end', 'return 120 end');
  const out = runLua(`
    START()
    ASK("grande")
    RESULT = ns.Uplink.last.bytes .. ";" .. ns.Uplink.MAX_FRAME_BYTES
  `, {}, ALL_ADDON_FILES, big + PRELUDE_DRIVE);
  const [bytes, max] = out.split(';').map(Number);
  assert.ok(bytes <= max, `${bytes} > ${max}`);

  // Invariant: Fits(bytes) returns true iff grid cells <= 16384 (client texture cliff),
  // and common widths fit MAX_FRAME_BYTES while excessive cell counts are refused.
  const limitOut = runLua(`
    local out = {}
    for _, w in ipairs({ 1366, 1920, 2560, 3840 }) do
      GetPhysicalScreenSize = function() return w, 1080 end
      local W = math.floor(w / ns.Uplink.CELL_PX)
      local gw, gh = ns.Uplink.GridSize(ns.Uplink.MAX_FRAME_BYTES, W)
      local fits = ns.Uplink:Fits(ns.Uplink.MAX_FRAME_BYTES)
      out[#out + 1] = w .. "," .. tostring(fits) .. "," .. (gw * gh)
    end
    GetPhysicalScreenSize = function() return 3840, 2160 end
    out[#out + 1] = "huge," .. tostring(ns.Uplink:Fits(ns.Uplink.MAX_FRAME_BYTES * 2))
    RESULT = table.concat(out, "\\n")
  `, {}, ['Uplink.lua']);
  for (const line of limitOut.split('\n')) {
    const [tag, fits, cells] = line.split(',');
    if (tag === 'huge') {
      assert.equal(fits, 'false', 'oversized payload always refused');
    } else if (fits === 'true') {
      assert.ok(Number(cells) <= 16384, `${tag}px accepted ${cells} > 16384 cells`);
    } else {
      assert.ok(Number(cells) > 16000, `${tag}px refused ${cells} cells`);
    }
  }
});

test('linked items travel in context, question text stays clean, recipes are remembered, and large vendor lists fit', () => {
  const out = runLua(`
    START()
    GetTradeSkillLine = function() return "Cocina", 40, 75 end
    GetNumTradeSkills = function() return 1 end
    GetTradeSkillInfo = function() return "Lobo asado", "medium", 0 end
    ns.Core:RememberRecipes("trade")
    local dump = ASK("Is |cff1eff00|Hitem:9999::::|h[Anillo del alba]|h|r better?")
    RESULT = dump .. "#" .. ns.Chats:Current().messages[1].question
  `, {}, ALL_ADDON_FILES, FAKE_UI + PRELUDE_DRIVE);
  const [dump, shownQuestion] = out.split('#');
  const { req } = decodeDump(dump);
  assert.equal(req.question, 'Is [Anillo del alba] better?');
  assert.equal(shownQuestion, 'Is [Anillo del alba] better?');
  assert.equal(req.context.linkedItems[0].name, 'Anillo del alba');
  assert.equal(req.context.knownRecipes[0].profession, 'Cocina');
  assert.equal(req.context.knownRecipes[0].recipes[0].difficulty, 'yellow');

  // Large merchant list still fits the strip and retains leading items.
  const vendorOut = runLua(`
    START()
    GetMerchantNumItems = function() return 60 end
    GetMerchantItemInfo = function(i) return "Espada larga de mercader número " .. i, 0, 1000 + i, 1, -1, true, true, false end
    GetMerchantItemLink = function() return nil end
    ns.Collect.open.merchant = true
    RESULT = ASK("¿Qué le compro?")
  `, {}, ALL_ADDON_FILES, FAKE_UI + PRELUDE_DRIVE);
  const vendorReq = decodeDump(vendorOut).req;
  assert.ok(vendorReq.context.screen.merchant.items.length >= 1);
  assert.equal(vendorReq.context.screen.merchant.items[0].name, 'Espada larga de mercader número 1');
});

test('voice channel: slow resend keeps same id, total timeout marks broken until answer arrives, proactive drops silently', () => {
  // 1. Slow first answer: resent once over strip with same id, voice stays trusted.
  const slow = runLua(`
    START()
    local id = ns.Core:Ask("¿Qué mazmorra me conviene?")
    UNTIL_IDLE()
    local entry = ns.Chats:Current().messages[1]
    local spoke = #SPOKEN
    entry.t = time() - 46
    ns.Core:ExpirePending(); UNTIL_IDLE()
    local resent = (ns.Uplink.last and ns.Uplink.last.bytes or 0) > 0
    ns.Core:ExpirePending(); UNTIL_IDLE()
    ns.Core:ApplyInbox({ answers = { { id = id, ok = true, answer = "Las Minas de la Muerte." } } })
    RESULT = table.concat({ spoke, tostring(resent), #ns.Chats:Current().messages, entry.id == id and "same" or "new",
      entry.status, tostring(ns.Voice.broken), tostring(ns.Voice:Available()) }, "#")
  `, {}, ALL_ADDON_FILES, VOICE_ON);
  assert.equal(slow, '1#true#1#same#done#nil#true');

  // 2. Total timeout marks voice broken; a late answer restores it.
  const timeout = runLua(`
    START()
    ns.Core:Ask("¿Hola?")
    UNTIL_IDLE()
    local entry = ns.Chats:Current().messages[1]
    entry.t = time() - 46; ns.Core:ExpirePending(); UNTIL_IDLE()
    entry.t = time() - 151; ns.Core:ExpirePending()
    local given = entry.status .. "#" .. tostring(ns.Voice.broken)
    ns.Core:ApplyInbox({ answers = { { id = entry.id, ok = true, answer = "Hola, aventurera." } } })
    RESULT = given .. "#" .. entry.status .. "#" .. tostring(ns.Voice.broken)
  `, {}, ALL_ADDON_FILES, VOICE_ON);
  assert.equal(timeout, 'error#true#done#nil');

  // 3. Proactive tip lost over voice is removed without strip resend or marking voice broken.
  const tipLost = runLua(`
    START()
    ns.Core:Ask("We've hit level 12.", { proactive = { kind = "level", key = "level:12" } }, nil, nil, { silent = true })
    UNTIL_IDLE()
    local tip
    for _, c in ipairs(ns.db.chats) do if c.proactive then tip = c.messages[1] end end
    local via = tostring(tip.viaVoice)
    tip.t = time() - 46; ns.Core:ExpirePending(); UNTIL_IDLE()
    local resent = tostring(tip.resent)
    tip.t = time() - 151; ns.Core:ExpirePending()
    local left = 0
    for _, c in ipairs(ns.db.chats) do if c.proactive then left = left + #c.messages end end
    RESULT = table.concat({ via, resent, left, tostring(ns.Voice.broken) }, "#")
  `, {}, ALL_ADDON_FILES, VOICE_ON);
  assert.equal(tipLost, 'true#nil#0#nil');
});

test('proactive tips go out silently via voice without flashing the strip, and skipped tips leave no trace', () => {
  const files = [...ALL_ADDON_FILES.slice(0, -1), 'ZoneLevels.lua', 'Proactive.lua', 'Core.lua'];
  const out = runLua(`
    START()
    local mine = ns.Chats:New()
    mine.messages[1] = { id = "m1", question = "my own question", answer = "an answer", status = "done", t = time() }
    ns.Chats:Select(mine.id)
    ns.Proactive:SetSettings({ enabled = true, level = true, zone = false })
    ns.Core:ApplyInbox({ answers = {}, proactive = { enabled = false, zone = true } })
    local settings = tostring(ns.db.proactive.enabled) .. tostring(ns.db.proactive.zone)
    ns.Live.CheckApp = function() end
    ns.Live.AppState = function() return "ready" end
    ns.Proactive.readyAt = 0
    FIRE("PLAYER_LEVEL_UP", 12)
    HAS_VOICE = false
    for i = 1, 4 do NOW = NOW + 2; ns.Proactive:Tick() end
    local waited = #SPOKEN .. "/" .. #ns.Proactive.queue .. "/" .. tostring(ns.Uplink.grid and ns.Uplink.grid.shown)
    HAS_VOICE = true
    for i = 1, 4 do NOW = NOW + 2; ns.Proactive:Tick() end
    UNTIL_IDLE()
    local tips
    for _, c in ipairs(ns.db.chats) do if c.proactive and c.messages[1] then tips = c end end
    local tip = tips.messages[1]
    local pre = table.concat({
      settings, tostring(ns.UI:IsShown()), ns.db.currentChat == mine.id and "mine" or "other",
      #tips.messages, tostring(tip.proactive.kind), #mine.messages, table.concat(SPOKEN, "\\1"),
      waited, tostring(ns.Uplink.grid and ns.Uplink.grid.shown),
    }, "#")
    ns.Core.working, ns.Uplink.busy = false, false
    ns.Core:ApplyInbox({ answers = { { id = tip.id, ok = false, answer = "", skipped = true } } })
    RESULT = pre .. "#" .. #tips.messages .. "#" .. tostring(tips.unread)
  `, {}, files, `${VOICE_ON}
    HAS_VOICE = true
    C_VoiceChat.GetTtsVoices = function() return HAS_VOICE and { { voiceID = 7, name = "WoWCopilot" } } or {} end
  `);
  const [settings, shown, current, tipCount, kind, myCount, spoken, waited, strip, after, unread] = out.split('#');
  assert.match(waited, /^0\/1\/(nil|false)$/, 'without voice, tip waits and strip stays hidden');
  assert.notEqual(strip, 'true');
  assert.equal(settings, 'truefalse', 'inbox does not overwrite local proactive settings');
  assert.notEqual(shown, 'true');
  assert.equal(current, 'mine');
  assert.equal(tipCount, '1');
  assert.equal(kind, 'level');
  assert.equal(myCount, '1');

  const asm = createAssembler();
  let payload = null;
  for (const s of spoken.split('\x01')) payload = asm.add(s) || payload;
  const req = JSON.parse(payload.toString('utf8'));
  assert.equal(req.proactive.kind, 'level');
  assert.equal(req.proactive.key, 'level:12');
  assert.deepEqual(req.history, []);
  assert.equal(after, '0');
  assert.equal(unread, 'nil');
});

test('channel probe waits for app recording ack, restores state after probing, and times out cleanly if unanswered', () => {
  const probeApis = `
    CALLS = {}
    local function rec(name) return function(...) CALLS[#CALLS + 1] = name; return true end end
    TIMERS = {}
    C_Timer.After = function(d, fn) TIMERS[#TIMERS + 1] = { d = d, fn = fn } end
    function RUN_TIMERS(max)
      local list = TIMERS; TIMERS = {}
      for _, t in ipairs(list) do if t.d <= max then t.fn() else TIMERS[#TIMERS + 1] = t end end
    end
    function UNTIL_STRIP()
      for i = 1, 2000 do if ns.Uplink.grid and ns.Uplink.grid.shown then return end; RUN_FRAMES(1) end
    end
    function UNTIL_SENT()
      for i = 1, 4000 do if not ns.Uplink.busy and not ns.Core.working then return end; RUN_FRAMES(1) end
    end
    RegisterCVar = rec("RegisterCVar")
    SetCVar = function(k, v) CALLS[#CALLS + 1] = "SetCVar:" .. k .. "=" .. tostring(v) end
    C_AddOns = { DisableAddOn = rec("DisableAddOn"), EnableAddOn = rec("EnableAddOn"), SaveAddOns = rec("SaveAddOns"),
                 IsAddOnLoaded = function() return false end, LoadAddOn = function() return false, "MISSING" end }
    GetMacroIndexByName = function() return 0 end
    CreateMacro = rec("CreateMacro")
    local logging = false
    LoggingChat = function(v) if v ~= nil then logging = v end; return logging end
    C_ChatInfo = { RegisterAddonMessagePrefix = rec("RegisterPrefix"), SendAddonMessage = rec("SendAddonMessage") }
    C_VoiceChat = { GetTtsVoices = function() return { { voiceID = 0, name = "Microsoft Helena Desktop" } } end,
                    SpeakText = rec("SpeakText") }
    FlashClientIcon = function() end
  `;
  const out = runLua(`
    START()
    ns.Probe:Run()
    UNTIL_STRIP()
    local start = DUMP()
    local before = #CALLS
    UNTIL_SENT()
    ns.Core:ApplyInbox({ answers = { { id = ns.Probe.waiting.id, ok = true, answer = "Recording." } } })
    RUN_TIMERS(25)
    UNTIL_STRIP()
    RESULT = start .. "#" .. before .. "#" .. DUMP() .. "#" .. tostring(LoggingChat())
  `, {}, ALL_ADDON_FILES, FAKE_UI + PRELUDE_DRIVE + probeApis);
  const [startDump, callsBeforeAnswer, dump, loggingAfter] = out.split('#');
  const start = decodeDump(startDump).req;
  assert.match(start.probeStart, /^\d+$/);
  assert.equal(callsBeforeAnswer, '0', 'nothing probed before app ack');
  assert.equal(loggingAfter, 'false', 'chat logging restored');
  const { req } = decodeDump(dump);
  assert.equal(req.probe.token, start.probeStart);
  assert.equal(req.probe.results.cvar, 'ok');
  assert.equal(req.probe.results.addons, 'ok');
  assert.equal(req.probe.ttsVoices[0].name, 'Microsoft Helena Desktop');

  // Unanswered probeStart times out and clears running state.
  const timedOut = runLua(`
    TIMERS = {}
    C_Timer.After = function(d, fn) TIMERS[#TIMERS + 1] = { d = d, fn = fn } end
    START()
    ns.Probe:Run()
    for _, t in ipairs(TIMERS) do t.fn() end
    RESULT = tostring(ns.Probe.running)
  `, {}, ALL_ADDON_FILES, FAKE_UI + PRELUDE_DRIVE);
  assert.equal(timedOut, 'false');
});
