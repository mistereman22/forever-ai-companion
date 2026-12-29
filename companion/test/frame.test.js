// Core:BuildFrame drop ladder, keyword protection, and same-second ID uniqueness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeImage } from '../src/image.js';
import { decodeGrid } from '../src/grid.js';
import { encodePNG, renderGrid, runLua } from './helpers.js';

const ADDON_FILES = ['Json.lua', 'Uplink.lua', 'Core.lua'];

const STUBS = `
  function CreateFrame() return {
    RegisterEvent = function() end, SetScript = function() end,
    SetParent = function() end, Hide = function() end,
  } end
  C_Timer = { After = function() end, NewTicker = function() end }
  function GetPhysicalScreenSize() return 2560, 1440 end
  function UnitName() return "Tester" end
  function GetRealmName() return "Forever" end
  function GetTime() return 0 end
  SlashCmdList = {}
`;

const PADDING_HELPER = `
  ns.L = setmetatable({}, { __index = function(_, k) return k end })
  ns.db = { chars = {}, prices = {} }
  local function padding(n, tag)
    local out = {}
    for i = 1, n do
      out[i] = {
        name = tag .. " item number " .. i .. " of the " .. (i % 7 + 1) .. "th kind",
        count = i, quality = "common", slot = "chest", itemId = 1000 + i,
        itemLevel = 20 + (i % 13), reqLevel = 18 + (i % 9),
        stats = { STAMINA = i % 11, AGILITY = i % 8, CRIT = i % 5 },
      }
    end
    return out
  end
  local function buildMeta(snap)
    local meta = {}
    for k, v in pairs(snap) do
      local json = ns.Json.Encode(v)
      meta[k] = { value = v, json = json, hash = ns.Json.Hash(json) }
    end
    return meta
  end
`;

const SCRIPT = `${PADDING_HELPER}
  local answer = ""
  for i = 1, 22 do
    answer = answer .. "Turn " .. i .. ": the Outlaw Sabre swings for " .. (38 + i) .. " to " .. (72 + i * 2)
      .. " damage at 2." .. (i % 9) .. " seconds, roughly " .. (21 + i) .. "." .. (i % 10) .. " DPS. "
  end
  local snap = {
    character = { name = "Tester", class = "Rogue", level = 35, money = "55g 47s 36c" },
    position = { zone = "Thousand Needles", x = 67.1, y = 82.4 },
    stats = { agility = 104, stamina = 97, attackPower = 369 },
    buffs = { { name = "Poised" } },
    recentErrors = { { text = "Out of range.", minutesAgo = 0 } },
    bags = { freeSlots = 29, totalSlots = 68 },
    gearInBags = padding(70, "bag"),
    quests = padding(108, "quest"),
  }
  local meta = buildMeta(snap)
  ns.Collect = { Gather = function() return snap, meta, {} end }
  local req = {
    v = 2, id = "17965017468338", question = "I'm talking about the weapon I referenced before.",
    charKey = "Tester-Forever", lang = "en",
    history = {
      { id = "17965016511423", q = "is [Electrocutioner Leg] better than what I have equipped?", a = answer:sub(1, 600) },
      { id = "17965017088688", q = "could I put the electro leg in my off hand?", a = answer:sub(1, 600) },
    },
    seen = { count = 2, last = "17965017088688" },
    chat = { id = "c17965009681043", title = "is [Electrocutioner Leg] better than..." },
  }
  local Core = ns.Core
  local frame = Core:BuildFrame(req, function() end, nil, nil)
  if not frame then
    RESULT = "NOFRAME " .. tostring(Core.lastEncode and Core.lastEncode.failed or "?")
    return
  end
  local W, H, cells = ns.Uplink.BuildGrid(frame, 853)
  RESULT = "OK trim=" .. tostring(Core.lastEncode.level) .. " bytes=" .. tostring(Core.lastEncode.bytes)
    .. "\\0" .. W .. "," .. H .. "," .. table.concat(cells, ",")
`;

test('a full mid-play frame keeps chat history while cutting whole expendable sections', () => {
  const out = runLua(SCRIPT, {}, ADDON_FILES, STUBS);
  const [status, grid] = out.split('\0');
  assert.ok(status.startsWith('OK'), status);
  const [W, H, ...cells] = grid.split(',').map(Number);
  const img = renderGrid(W, H, cells, { pitch: 3 });
  const decoded = decodeGrid(decodeImage(encodePNG(img), 'WoWScrnShot_1.png'));
  assert.ok(decoded, 'grid not detected');
  const req = JSON.parse(decoded.toString('utf8'));
  assert.ok(Array.isArray(req.history) && req.history.length === 2, `history must survive trimming (${status})`);
  assert.equal(req.history[0].id, '17965016511423');
  assert.equal(req.seen.last, '17965017088688');
  assert.equal(req.seen.count, 2);
  assert.ok(req.context.gearInBags);
});

const LIFECYCLE = `${PADDING_HELPER}
  local snap = {
    character = { name = "Tester", class = "Rogue", level = 35, money = "55g 47s 36c" },
    position = { zone = "Thousand Needles", x = 67.1, y = 82.4 },
    stats = { agility = 104, stamina = 97, attackPower = 369 },
    bags = { freeSlots = 29, totalSlots = 68 },
    gearInBags = padding(70, "bag"),
    quests = padding(108, "quest"),
    gear = padding(19, "gear"),
    bank = padding(40, "bank"),
    localTime = "2026-12-23 20:00",
  }
  local meta = buildMeta(snap)
  ns.Collect = { Gather = function() return snap, meta, {} end }
  local mk = function(n) return {
    v = 2, id = "q" .. n, question = "what should I do now?",
    charKey = "Tester-Forever", lang = "en",
    history = { { id = "t1", q = "earlier question", a = "earlier answer" } },
    seen = { count = 1, last = "t1" },
  } end
  local function count(t) local n = 0 for _ in pairs(t) do n = n + 1 end return n end

  local q1 = mk(1)
  assert(ns.Core:BuildFrame(q1, function() end, 6000, nil))
  local level1, sent1 = ns.Core.lastEncode.level, count(q1.hashes)

  local acked = {}
  for k, h in pairs(q1.hashes) do acked[k] = h end
  ns.Core:CharData().acked = acked

  local q2 = mk(2)
  assert(ns.Core:BuildFrame(q2, function() end, 6000, nil))
  local overlap = 0
  local q1Hash = {}
  for k in pairs(q1.hashes) do q1Hash[k] = true end
  for _, k in ipairs(q2.stale) do if q1Hash[k] then overlap = overlap + 1 end end
  local same1 = {}
  for k in pairs(q1.same) do same1[k] = true end

  RESULT = table.concat({
    level1, sent1, count(q1.same), #q1.stale,
    ns.Core.lastEncode.level, count(q2.hashes), count(q2.same), #q2.stale,
    overlap,
    same1.gearInBags and 1 or 0,
  }, "|")
`;

test('the drop ladder converges: cut sections are retried, sent ones never paid twice', () => {
  const [level1, sent1, same1, stale1, level2, sent2, same2, stale2, overlap, q1SameWear] =
    runLua(LIFECYCLE, {}, ADDON_FILES, STUBS).split('|').map(Number);
  assert.ok(level1 > 0 && stale1 > 0, `first question must drop something: level=${level1}`);
  assert.equal(same1, 0, 'nothing confirmed yet');
  assert.equal(q1SameWear, 0);
  assert.ok(level2 < level1, `second question fits earlier: ${level2} < ${level1}`);
  assert.ok(same2 > 0, 'acknowledged sections ride for free');
  assert.ok(sent2 < sent1 + stale1, 'far less re-sent once confirmed');
  assert.equal(overlap, 0, 'acknowledged section is never stale in the next question');
});

const KEYWORDS = `${PADDING_HELPER}
  local macroBodies = {}
  for i = 1, 20 do
    macroBodies[i] = { name = "WWCP Macro " .. i, icon = "INV_Misc_QuestionMark",
      body = "#showtooltip\\n/cast Swing Strike\\n" .. string.rep("x", 150), scope = "account" }
  end
  local snap = {
    character = { name = "Tester", class = "Rogue", level = 35 },
    position = { zone = "Thousand Needles", x = 67.1, y = 82.4 },
    bank = padding(60, "bank"),
    stacks = padding(80, "stack"),
    gearInBags = padding(30, "wear"),
    quests = padding(60, "quest"),
    questRewards = padding(60, "reward"),
    knownRecipes = padding(30, "recipe"),
    knownFlightPaths = padding(25, "flight"),
    macros = macroBodies,
    gear = padding(19, "gear"),
    localTime = "2026-12-23 20:00",
  }
  local meta = buildMeta(snap)
  ns.Collect = { Gather = function() return snap, meta, {} end }
  local function staleOf(n, question, linked)
    ns.Core:CharData().acked = nil
    local req = {
      v = 2, id = "k" .. n, question = question,
      charKey = "Tester-Forever", lang = "en",
      history = { { id = "t1", q = "earlier question", a = "earlier answer" } },
      seen = { count = 1, last = "t1" },
    }
    assert(ns.Core:BuildFrame(req, function() end, 7000, linked and { linkedItems = linked } or nil))
    local s = "|"
    for _, k in ipairs(req.stale) do s = s .. k .. "|" end
    return s
  end
  RESULT = table.concat({
    staleOf(1, "what should I do now?"),
    staleOf(2, "can you fix my WWCP Burst macro?"),
    staleOf(3, "what do you think of this one?",
      { { itemId = 2001, name = "Mystery Blade", slots = { "mainHand" } } }),
    staleOf(4, "¿cuál recompensa de la misión elijo?"),
    staleOf(5, "wo fliege ich als nächstes hin?"),
  }, "#")
`;

test('questions protect what they name: keywords in en/es/de and shift-clicked links', () => {
  const [plain, macro, linked, es, de] = runLua(KEYWORDS, {}, ADDON_FILES, STUBS).split('#');
  assert.ok(plain.includes('|macros|') && plain.includes('|bank|') && plain.includes('|knownFlightPaths|'),
    `general question cuts expendable lists: ${plain}`);
  assert.ok(!macro.includes('|macros|'), `macro question protects macros: ${macro}`);
  assert.ok(macro.includes('|bank|'));
  const linkedWear = linked.includes('|gearInBags|') || linked.includes('|gear|') || linked.includes('|stacks|');
  assert.ok(!linkedWear, `shift-clicked item protects gear data: ${linked}`);
  assert.ok(linked.includes('|bank|'));
  assert.ok(!es.includes('|questRewards|') && !es.includes('|quests|'), `Spanish question protects quests: ${es}`);
  assert.ok(es.includes('|bank|'));
  assert.ok(!de.includes('|knownFlightPaths|'), `German flight question protects flight paths: ${de}`);
  assert.ok(de.includes('|bank|'));
});

const FROZEN_TIME_STUBS = `${STUBS}
  function time() return 1796501746 end
`;

const MINT = (calls, expr) => `
  ns.db = { chats = {}, chars = {}, prices = {} }
  local seen, dupes = {}, 0
  for i = 1, ${calls} do
    local id = ${expr}
    if seen[id] then dupes = dupes + 1 else seen[id] = true end
  end
  local n = 0
  for _ in pairs(seen) do n = n + 1 end
  RESULT = n .. "," .. dupes
`;

test('request and chat ids minted within the same second never collide', () => {
  const CALLS = 500;
  assert.equal(runLua(MINT(CALLS, 'ns.Core:NextId()'), {}, ADDON_FILES, FROZEN_TIME_STUBS), `${CALLS},0`);
  assert.equal(runLua(MINT(CALLS, 'ns.Chats:NewProactive("question " .. i).id'), {}, ['Locale.lua', 'Chats.lua'], FROZEN_TIME_STUBS), `${CALLS},0`);
});
