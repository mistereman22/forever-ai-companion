// The strip holds a limited frame: as it fills up, Core:BuildFrame trims the
// request step by step. The chat history must be one of the last things to go:
// inventory and quests are fresh (and huge) in almost every question, so with
// history trimmed early the follow-ups ("the weapon I mentioned before")
// reached the AI with no conversation at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeImage } from '../src/image.js';
import { decodeGrid } from '../src/grid.js';
import { encodePNG, renderGrid, runLua } from './helpers.js';

const ADDON_FILES = ['Json.lua', 'Uplink.lua', 'Core.lua'];

// Stub of the handful of game APIs Core.lua touches at load time and inside
// BuildFrame: a frame object that swallows event registration, a big screen
// (so only Uplink.MAX_FRAME_BYTES binds the frame) and an empty data DB.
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

// A context shaped like the one from the reported bug: inventory and quests
// fresh (they change with every kill), and two earlier turns of the chat with
// 600-byte answers, exactly as the addon sends them.
const SCRIPT = `
  ns.L = setmetatable({}, { __index = function(_, k) return k end })
  ns.db = { chars = {}, prices = {} }
  local padding = function(n, tag)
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
  -- Varied prose, so the compression cannot shrink the history away.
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
    -- As big as the real ones the app cached for this character:
    inventory = padding(70, "bag"),
    quests = padding(108, "quest"),
  }
  local meta = {}
  for k, v in pairs(snap) do
    local json = ns.Json.Encode(v)
    meta[k] = { json = json, hash = ns.Json.Hash(json) }
  end
  ns.Collect = { Gather = function() return snap, meta, {} end }
  local req = {
    v = 2, id = "17965017468338", question = "I'm talking about the weapon I referenced before.",
    charKey = "Tester-Forever", assistant = "rizzik", lang = "en",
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

function buildFrame() {
  const out = runLua(SCRIPT, {}, ADDON_FILES, STUBS);
  const [status, grid] = out.split('\0');
  const [W, H, ...cells] = grid.split(',').map(Number);
  return { status, W, H, cells };
}

test('a full mid-play frame keeps the chat history (it may slim data instead)', () => {
  const { status, W, H, cells } = buildFrame();
  assert.ok(status.startsWith('OK'), status);
  const img = renderGrid(W, H, cells, { pitch: 3 });
  const decoded = decodeGrid(decodeImage(encodePNG(img), 'WoWScrnShot_1.png'));
  assert.ok(decoded, 'grid not detected');
  const req = JSON.parse(decoded.toString('utf8'));
  assert.ok(Array.isArray(req.history) && req.history.length === 2,
    'the two earlier turns must ride along; frame said: ' + status);
  assert.equal(req.history[0].q, 'is [Electrocutioner Leg] better than what I have equipped?');
  assert.equal(req.history[0].id, '17965016511423', 'inline turns carry their entry id');
  assert.equal(req.seen.last, '17965017088688', 'the signifier survives every trim');
  assert.equal(req.seen.count, 2);
  assert.ok(req.context.inventory, 'inventory still rides along');
});