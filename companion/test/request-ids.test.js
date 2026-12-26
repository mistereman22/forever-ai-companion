// An answer is matched to its question by the request id alone, and several
// questions can be pending at once (the busy guard only serializes sending).
// With time() + a 4-digit random, two ids minted in the same second collided
// 1 in 10^4 and the answer landed on the wrong entry (issue #30). The minting
// now carries a sequence counter, so ids made back to back never repeat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runLua } from './helpers.js';

// time() is frozen: every id below is minted within the same second.
const GAME = `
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

test('request ids minted in the same second never repeat', () => {
  const CALLS = 500;
  assert.equal(runLua(MINT(CALLS, 'ns.Core:NextId()'), {}, ['Json.lua', 'Uplink.lua', 'Core.lua'], GAME), `${CALLS},0`);
});

test('chat ids minted in the same second never repeat', () => {
  const CALLS = 500;
  const out = runLua(MINT(CALLS, 'ns.Chats:NewProactive("question " .. i).id'), {}, ['Locale.lua', 'Chats.lua'], GAME);
  assert.equal(out, `${CALLS},0`);
});
