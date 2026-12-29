// Shared fake WoW UI harness and strip decoder for addon Lua E2E tests.
import assert from 'node:assert/strict';
import { decodeGrid } from '../src/grid.js';

export const ALL_ADDON_FILES = [
  'Locale.lua', 'Json.lua', 'Collect.lua', 'Uplink.lua', 'Voice.lua',
  'Live.lua', 'Chats.lua', 'Macros.lua', 'UI.lua', 'Button.lua',
  'Notify.lua', 'Probe.lua', 'Core.lua',
];

export const FAKE_UI = `
  local function noop() end
  local function newRegion(kind, parent)
    local r = { kind = kind, parent = parent, shown = true, points = {}, w = 0, h = 0, alpha = 1, scripts = {} }
    local mt = { __index = function(t, k)
      if k == "SetPoint" then return function(self, p, rel, rp, x, y) self.x, self.y = x or 0, y or 0; self.anchored = true end end
      if k == "SetAllPoints" then return function(self) self.anchored = true end end
      if k == "SetSize" then return function(self, w, h) self.w, self.h = w, h end end
      if k == "Show" then return function(self) self.shown = true end end
      if k == "Hide" then return function(self) self.shown = false end end
      if k == "IsShown" then return function(self) return self.shown end end
      if k == "SetShown" then return function(self, v) self.shown = v end end
      if k == "SetColorTexture" then return function(self, r, g, b) self.color = { r, g, b } end end
      if k == "CreateTexture" then return function(self, _, layer, _, sub)
        if sub and (sub < -8 or sub > 7) then error("Sublevel must be between -8 and 7") end
        local t = newRegion("Texture", self); TEXTURES[#TEXTURES + 1] = t; return t
      end end
      if k == "CreateFontString" then return function(self) return newRegion("FontString", self) end end
      if k == "SetScript" then return function(self, name, fn) self.scripts[name] = fn end end
      if k == "GetScript" then return function(self, name) return self.scripts[name] end end
      if k == "GetHeight" then return function(self) return self.h end end
      if k == "GetWidth" then return function(self) return self.w end end
      if k == "SetWidth" then return function(self, v) self.w = v end end
      if k == "SetHeight" then return function(self, v) self.h = v end end
      if k == "GetStringWidth" or k == "GetUnboundedStringWidth" then return function() return 100 end end
      if k == "IsMouseOver" then return function() return false end end
      if k == "IsEnabled" then return function() return true end end
      if k == "HookScript" then return function(self, name, fn)
        local prev = self.scripts[name]
        self.scripts[name] = function(...) if prev then prev(...) end fn(...) end
      end end
      if k == "GetAlpha" then return function(self) return self.alpha end end
      if k == "SetAlpha" then return function(self, a) self.alpha = a end end
      if k == "GetText" then return function() return "" end end
      if k == "SetText" then return function(self, v) self.textValue = v end end
      if k == "SetTexture" then return function(self, v) self.textureValue = v end end
      if k == "GetStringHeight" then return function() return 10 end end
      if k == "GetVerticalScrollRange" then return function() return 0 end end
      return noop
    end }
    return setmetatable(r, mt)
  end
  TEXTURES = {}
  FRAMES = {}
  CreateFrame = function(kind, name, parent)
    local f = newRegion(kind, parent)
    FRAMES[#FRAMES + 1] = f
    if name then _G[name] = f end
    return f
  end
  CreateFont = function() return newRegion("Font") end
  WorldFrame = newRegion("Frame"); WorldFrame.h = 768
  UIParent = newRegion("Frame"); UIParent.h = 768
  GetPhysicalScreenSize = function() return 2560, 1440 end
  local cvars = { screenshotFormat = "jpeg", screenshotQuality = "3" }
  GetCVar = function(k) return cvars[k] end
  SetCVar = function(k, v) cvars[k] = v end
  NOW = 100
  GetTime = function() return NOW end
  time = os.time
  SHOTS = 0
  Screenshot = function() SHOTS = SHOTS + 1 end
  GetLocale = function() return LOCALE or "enUS" end
  InCombatLockdown = function() return false end
  UnitAffectingCombat = function() return false end
  strtrim = function(s) return (s:gsub("^%s+", ""):gsub("%s+$", "")) end
  print = function() end
  C_Timer = { After = function(_, fn) end, NewTicker = function() end }
  PlaySoundFile = function() return false end
  UISpecialFrames = {}
  tinsert = table.insert
  SlashCmdList = {}
  date = os.date
  UnitName = function() return "Sharp" end
  UnitLevel = function() return 33 end
  UnitClass = function() return "Cazadora", "HUNTER" end
  UnitRace = function() return "Enana" end
  UnitExists = function(u) return u == "player" end
  GetRealmName = function() return "Forever" end
  GetInventoryItemLink = function() return nil end
  C_QuestLog = {
    GetNumQuestLogEntries = function() return 30 end,
    GetInfo = function(i) return { title = "Misión " .. i .. " con un nombre bastante largo", level = 30, questID = 1000 + i } end,
    GetQuestObjectives = function() return { { text = "Algo: 3/10", finished = false } } end,
  }
  GetQuestLogQuestText = function() return "d", "Mata 10 cosas y vuelve con el explorador en el campamento." end
`;

export const PRELUDE_DRIVE = `
  function START()
    for _, f in ipairs(FRAMES) do
      if f.scripts.OnEvent then
        f.scripts.OnEvent(f, "ADDON_LOADED", "WoWCopilot")
        f.scripts.OnEvent(f, "PLAYER_LOGIN")
      end
    end
  end
  function RUN_FRAMES(n)
    for i = 1, n do
      for _, f in ipairs(FRAMES) do
        if f.scripts.OnUpdate then f.scripts.OnUpdate(f, 0.016) end
      end
      NOW = NOW + 0.016
    end
  end
  local fakeMs = 0
  debugprofilestop = function() fakeMs = fakeMs + 0.5; return fakeMs end
  function FIRE(event, ...)
    for _, f in ipairs(FRAMES) do
      if f.scripts.OnEvent then pcall(f.scripts.OnEvent, f, event, ...) end
    end
  end
  function ASK(q)
    ns.Core:Ask(q)
    for i = 1, 2000 do
      if ns.Uplink.grid and ns.Uplink.grid.shown then return DUMP(), i - 1 end
      RUN_FRAMES(1)
    end
    return DUMP(), -1
  end
  function DUMP()
    local grid = ns.Uplink.grid
    local out = {}
    for _, t in ipairs(TEXTURES) do
      if t.parent == grid and t.shown and rawget(t, "color") and rawget(t, "x") then
        out[#out + 1] = string.format("%.4f,%.4f,%.4f,%d,%d,%d", t.x, -t.y, t.w,
          math.floor(t.color[1] * 255 + 0.5), math.floor(t.color[2] * 255 + 0.5), math.floor(t.color[3] * 255 + 0.5))
      end
    end
    return tostring(grid.shown) .. ";" .. grid.w .. "," .. grid.h .. ";" .. table.concat(out, "|")
  end
`;

export const inLocale = (locale) => `LOCALE = ${JSON.stringify(locale)}\n${FAKE_UI}${PRELUDE_DRIVE}`;

export function decodeDump(dump) {
  const [shown, size, texList] = dump.split(';');
  assert.equal(shown, 'true', 'strip should be visible right after asking');
  const scale = 1440 / 768;
  const [, gh] = size.split(',').map(Number);
  const width = 2560;
  const height = 160;
  assert.ok(gh * scale <= height, `strip too tall: ${gh * scale}px`);
  const data = Buffer.alloc(width * height * 3, 200);
  for (const t of texList.split('|')) {
    const [x, y, w, r, g, b] = t.split(',').map(Number);
    const x0 = Math.round(x * scale);
    const y0 = Math.round(y * scale);
    const x1 = Math.round((x + w) * scale);
    const y1 = Math.round((y + w) * scale);
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        const i = (yy * width + xx) * 3;
        data[i] = r; data[i + 1] = g; data[i + 2] = b;
      }
    }
  }
  const payload = decodeGrid({ width, height, channels: 3, data });
  assert.ok(payload, 'strip not found');
  return { req: JSON.parse(payload.toString('utf8')), stripPx: Math.round(gh * scale) };
}
