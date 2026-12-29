// Addon Lua localization (Locale.lua): cross-language key & format-specifier parity,
// English fallback for missing keys, and bilingual (/ai, /ia) slash command routing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runLua } from './helpers.js';
import { ALL_ADDON_FILES, inLocale } from './addon-harness.js';

test('all addon locales match English keys and printf format specifiers, with safe English fallback', () => {
  const out = runLua(`
    local en = ns.Locales.en
    local function specs(v)
      local s = {}
      for f in tostring(v):gmatch("%%[%d%.]*[sdf]") do s[#s + 1] = f end
      return table.concat(s)
    end
    local problems = {}
    for lang, tbl in pairs(ns.Locales) do
      if lang ~= "en" then
        for k, v in pairs(en) do
          local d = rawget(tbl, k)
          if d == nil then problems[#problems + 1] = lang .. ":missing:" .. k
          elseif type(v) == "string" and specs(v) ~= specs(d) then problems[#problems + 1] = lang .. ":format:" .. k end
        end
        for k in pairs(tbl) do
          if rawget(en, k) == nil then problems[#problems + 1] = lang .. ":extra:" .. k end
        end
      end
    end
    table.sort(problems)
    local before = ns.L.SEND
    ns.L.SEND = nil
    RESULT = table.concat({ table.concat(problems, ","), ns.L.code, tostring(before ~= ns.L.SEND), ns.L.SEND, ns.L.NO_SUCH_KEY }, "#")
  `, {}, ['Locale.lua'], 'GetLocale = function() return "esES" end');
  const [problems, code, differed, fallback, unknown] = out.split('#');
  assert.equal(problems, '', `locale mismatches: ${problems}`);
  assert.equal(code, 'es');
  assert.equal(differed, 'true');
  assert.equal(fallback, 'Send', 'missing key falls back to English');
  assert.equal(unknown, 'NO_SUCH_KEY', 'unknown key returns key name instead of nil');
});

test('slash commands accept /ai and /ia plus English and Spanish subcommands in any client language', () => {
  for (const locale of ['enUS', 'esES', 'deDE']) {
    const out = runLua(`
      START()
      PRINTED = {}
      print = function(...) PRINTED[#PRINTED + 1] = table.concat({ ... }, " ") end
      local slash = SlashCmdList.WOWCOPILOT
      slash("help"); local help = PRINTED[#PRINTED]
      slash("ayuda"); local ayuda = PRINTED[#PRINTED]
      local function talk() ns.Chats:AddMessage(ns.Chats:Current(), { id = tostring(math.random()), question = "q", status = "done" }) end
      talk()
      local before = #ns.db.chats
      slash("new"); local afterNew = #ns.db.chats - before
      talk()
      slash("nuevo"); local afterNuevo = #ns.db.chats - before
      slash("data about my quests")
      local asked = ns.Chats:Current().messages[1].question
      RESULT = table.concat({ tostring(help == ayuda and #help > 0), afterNew, afterNuevo, asked, SLASH_WOWCOPILOT1, SLASH_WOWCOPILOT2 }, "#")
    `, {}, ALL_ADDON_FILES, inLocale(locale));
    assert.equal(out, 'true#1#2#data about my quests#/ia#/ai', locale);
  }
});
