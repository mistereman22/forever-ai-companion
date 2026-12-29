// Addon UI integration: multi-chat isolation, floating button, notifications, combat warning
// & Midnight secret-value safety, hyperlinks, item/waypoint rendering, and macro-card wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runLua } from './helpers.js';
import { ALL_ADDON_FILES, FAKE_UI, PRELUDE_DRIVE, decodeDump, inLocale } from './addon-harness.js';

const IN_COMBAT = `${FAKE_UI}${PRELUDE_DRIVE}
  INCOMBAT = false
  UnitAffectingCombat = function() return INCOMBAT end
  InCombatLockdown = function() return INCOMBAT end
  HEALTH, MAXH = 800, 1000
  UnitHealth = function() return HEALTH end
  UnitHealthMax = function() return MAXH end
`;

test('chats keep isolated histories, route answers to the right chat, and mark background answers unread', () => {
  const out = runLua(`
    WoWCopilot_DB = {}
    START()
    local a = ns.Chats:New()
    local dumpA1 = ASK("¿Qué mazmorra hago?")
    RUN_FRAMES(40)
    ns.Core:ApplyInbox({ answers = { { id = a.messages[1].id, ok = true, answer = "Gnomeregan" } } })

    local b = ns.Chats:New()
    local dumpB1 = ASK("¿Cómo va mi equipo?")
    RUN_FRAMES(40)
    ns.Chats:Select(a.id)
    ns.Core:ApplyInbox({ answers = { { id = b.messages[1].id, ok = true, answer = "Cambia las botas" } } })
    local bUnread = tostring(b.unread)

    local dumpA2 = ASK("¿Y después de Gnomeregan?")
    RUN_FRAMES(40)
    ns.Chats:Rename(b.id, "Mi equipo")
    local titles = {}
    for _, c in ipairs(ns.Chats:All()) do titles[#titles + 1] = c.title end

    RESULT = table.concat({ dumpA1, dumpB1, dumpA2,
      table.concat({ a.title, tostring(a.messages[1].answer), tostring(b.messages[1].answer), bUnread }, "|"),
      table.concat(titles, ",") }, "#")
  `, {}, ALL_ADDON_FILES, FAKE_UI + PRELUDE_DRIVE);
  const [dA1, dB1, dA2, summary, titles] = out.split('#');
  const a1 = decodeDump(dA1).req;
  const b1 = decodeDump(dB1).req;
  const a2 = decodeDump(dA2).req;
  assert.deepEqual(a1.history, []);
  assert.deepEqual(b1.history, []);
  assert.deepEqual(a2.history, [{ id: a1.id, q: '¿Qué mazmorra hago?', a: 'Gnomeregan' }]);
  assert.equal(a2.seen.count, 1);
  assert.equal(a2.seen.last, a1.id);
  assert.equal(summary, '¿Qué mazmorra hago?|Gnomeregan|Cambia las botas|true');
  assert.deepEqual(titles.split(',').sort(), ['Mi equipo', '¿Qué mazmorra hago?'].sort());
});

test('every UI texture is anchored (no silent invisible textures)', () => {
  const out = runLua(`
    START()
    ns.UI:Show()
    ns.UI:Refresh()
    ns.Core:Ask("hola")
    RUN_FRAMES(200)
    ns.UI:Refresh()
    ns.UI:ShowCopy("texto")
    ns.Button:Update()
    local missing = 0
    for _, t in ipairs(TEXTURES) do
      if t.parent ~= ns.Uplink.grid and not rawget(t, "anchored") then missing = missing + 1 end
    end
    RESULT = missing .. "/" .. #TEXTURES
  `, {}, ALL_ADDON_FILES, FAKE_UI + PRELUDE_DRIVE);
  const [missing, total] = out.split('/').map(Number);
  assert.ok(total > 20);
  assert.equal(missing, 0, `${missing} unanchored textures`);
});

test('window interactions: suggestions, copy, retry, font cap, sidebar, and open-window context chips', () => {
  const out = runLua(`
    START()
    ns.UI:Show()
    local ui = ns.UI
    ui:Refresh()
    local welcomeBefore = ui.welcome.chips[1].label.textValue
    ns.Collect.open.merchant = true
    ns.UI:OnGameWindow()
    local vendorChip = ui.welcome.chips[1].label.textValue
    ui.welcome.chips[1].scripts.OnClick(ui.welcome.chips[1])
    RUN_FRAMES(200)
    local current = ns.Chats:Current()
    local asked = current.messages[1].question
    ns.Core:ApplyInbox({ answers = { { id = current.messages[1].id, ok = true, answer = "Ve a Gnomeregan" } } })
    ui:Refresh()
    ui.bubbles[2].action.scripts.OnClick(ui.bubbles[2].action)
    local copyOpen = tostring(ui.copyFrame and ui.copyFrame.shown)

    current.messages[1].status = "error"
    current.messages[1].answer = "Error"
    ui:Refresh()
    ui.bubbles[2].action.scripts.OnClick(ui.bubbles[2].action)
    local retried = #current.messages .. "," .. current.messages[1].status

    ui:SetFontSize(40)
    local capped = tostring(ns.db.ui.fontSize < 40)
    ui:SetSidebar(false)
    local sidebar = tostring(ui.side.shown) .. "," .. tostring(ns.db.ui.sidebar)
    RESULT = table.concat({ tostring(welcomeBefore ~= vendorChip), tostring(asked == vendorChip), copyOpen, retried, capped, sidebar }, "#")
  `, {}, ALL_ADDON_FILES, inLocale('esMX'));
  assert.equal(out, 'true#true#true#1,pending#true#false,false');
});

test('floating button toggles window, creates new chats, drags around minimap, and shift-right-click hides', () => {
  const out = runLua(`
    IsShiftKeyDown = function() return SHIFT end
    Minimap = CreateFrame("Frame"); Minimap.w, Minimap.h = 140, 140
    Minimap.GetCenter = function() return 1000, 700 end
    Minimap.GetEffectiveScale = function() return 1 end
    Minimap.GetFrameLevel = function() return 2 end
    GetCursorPosition = function() return 1000, 900 end
    START()
    local b = WoWCopilotFloatingButton
    b.dragging = false
    b.scripts.OnClick(b, "LeftButton"); local opened = tostring(ns.UI.frame.shown)
    b.scripts.OnClick(b, "LeftButton"); local closed = tostring(ns.UI.frame.shown)

    ns.Core:Ask("primera")
    local before = #ns.db.chats
    b.scripts.OnClick(b, "RightButton")
    local newChat = tostring(#ns.db.chats == before + 1) .. "," .. tostring(ns.UI.frame.shown)

    b.scripts.OnDragStart(b); b.scripts.OnUpdate(b, 0.016); b.scripts.OnDragStop(b)
    local angle = math.floor((ns.db.button.angle or 0) + 0.5)
    b.dragging = false
    SHIFT = true
    b.scripts.OnClick(b, "RightButton")
    local hidden = tostring(b.shown) .. "," .. tostring(ns.db.button.shown)
    RESULT = table.concat({ opened, closed, newChat, angle, hidden }, "#")
  `, {}, ALL_ADDON_FILES, FAKE_UI + PRELUDE_DRIVE);
  assert.equal(out, 'true#false#true,true#90#false,false');
});

test('notification card opens background chat on click and fades out automatically', () => {
  const out = runLua(`
    START()
    local chatA = ns.Chats:Current()
    ns.Core:Ask("¿Qué mazmorra hago?")
    RUN_FRAMES(200)
    ns.UI.frame.shown = false
    ns.Chats:New()
    ns.Core:ApplyInbox({ answers = { { id = chatA.messages[1].id, ok = true, answer = "Ve a Gnomeregan." } } })
    local card = ns.Notify.cards[1]
    local shown = tostring(card.shown)
    card.scripts.OnClick(card, "LeftButton")
    local opened = tostring(ns.UI.frame.shown) .. "," .. tostring(ns.db.currentChat == chatA.id) .. "," .. tostring(card.shown)

    ns.Core:Ask("otra")
    RUN_FRAMES(200)
    local chatB = ns.Chats:Current()
    ns.Chats:New()
    ns.Core:ApplyInbox({ answers = { { id = chatB.messages[#chatB.messages].id, ok = false, answer = "Error" } } })
    local card2 = ns.Notify.cards[1].shown and ns.Notify.cards[1] or ns.Notify.cards[2]
    local beforeFade = tostring(card2.shown)
    NOW = NOW + 11
    RUN_FRAMES(2)
    RESULT = table.concat({ shown, opened, beforeFade, tostring(card2.shown) }, "#")
  `, {}, ALL_ADDON_FILES, FAKE_UI + PRELUDE_DRIVE);
  assert.equal(out, 'true#true,true,false#true#false');
});

test('combat warning allows asking, handles Midnight secret health values, and ignores hits while hidden', () => {
  // 1. Combat bar, player-only wound flash, and cleanup on leaving combat.
  const normal = runLua(`
    START()
    ns.UI:Show()
    INCOMBAT = true
    FIRE("PLAYER_REGEN_DISABLED")
    local id = ns.Core:Ask("¿Qué hago?")
    local C = ns.Combat
    FIRE("UNIT_COMBAT", "target", "WOUND", "", 50)
    local targetIgnored = tostring(C.hitAt == nil)
    FIRE("UNIT_COMBAT", "player", "WOUND", "", 200)
    C:Fade(0.1)
    local glowing = tostring(C.glow.alpha > 0) .. ":" .. tostring(C.hpText.textValue)
    NOW = NOW + 5; C:Fade(0.1)
    INCOMBAT = false
    FIRE("PLAYER_REGEN_ENABLED")
    RESULT = table.concat({ tostring(id ~= nil), tostring(C.bar.shown == false), targetIgnored, glowing }, "#")
  `, {}, ALL_ADDON_FILES, IN_COMBAT);
  assert.equal(normal, 'true#true#true#true:80%');

  // 2. Midnight secret numeric health/damage values do not crash combat warnings.
  const secret = runLua(`
    issecretvalue = function(v) return type(v) == "number" end
    START()
    ns.UI:Show()
    INCOMBAT = true
    FIRE("PLAYER_REGEN_DISABLED")
    FIRE("UNIT_HEALTH", "player")
    FIRE("UNIT_COMBAT", "player", "WOUND", "", 120)
    ns.Combat:Fade(0.1)
    RESULT = tostring(ns.Combat.bar.shown) .. "#" .. tostring(ns.Combat.glow.alpha > 0)
  `, {}, ALL_ADDON_FILES, `LOCALE = "esES"\n${IN_COMBAT}`);
  assert.equal(secret, 'true#true');

  // 3. Hits taken while window is hidden (or before closing) never replay red glow on reopen.
  const hidden = runLua(`
    START()
    ns.UI:Show()
    ns.UI.frame:Hide()
    if ns.UI.frame.scripts.OnHide then ns.UI.frame.scripts.OnHide(ns.UI.frame) end
    INCOMBAT = true
    FIRE("UNIT_COMBAT", "player", "WOUND", "", 200)
    INCOMBAT = false
    ns.UI:Show()
    if ns.UI.frame.scripts.OnShow then ns.UI.frame.scripts.OnShow(ns.UI.frame) end
    ns.Combat:Fade(0.05)
    local afterHidden = ns.Combat.glow.alpha

    NOW = NOW + 1
    FIRE("UNIT_COMBAT", "player", "WOUND", "", 200)
    ns.Combat:Fade(0.05)
    local duringOpen = ns.Combat.glow.alpha
    ns.UI.frame:Hide()
    if ns.UI.frame.scripts.OnHide then ns.UI.frame.scripts.OnHide(ns.UI.frame) end
    ns.UI:Show()
    if ns.UI.frame.scripts.OnShow then ns.UI.frame.scripts.OnShow(ns.UI.frame) end
    ns.Combat:Fade(0.05)
    RESULT = table.concat({ tostring(afterHidden == 0), tostring(duringOpen > 0), tostring(ns.Combat.glow.alpha == 0) }, "#")
  `, {}, ALL_ADDON_FILES, IN_COMBAT);
  assert.equal(hidden, 'true#true#true');
});

test('question hyperlinks stay clickable while literal pipes escape, and token counts aggregate per chat', () => {
  const tip = `
    TIP = {}
    GameTooltip = { SetOwner = function() TIP = {} end, AddLine = function(_, s) TIP[#TIP + 1] = s end, Show = function() end, Hide = function() end }
  `;
  const out = runLua(`
    START()
    ns.UI:Show()
    local REFS = {}
    SetItemRef = function(link, text, button) REFS[#REFS + 1] = link .. "/" .. button end
    ASK("Is |cnIQ3:|Hitem:9999::::|h[Anillo del alba]|h|r better? 50|50")
    local chat = ns.Chats:Current()
    ns.Core:ApplyInbox({ answers = { { id = chat.messages[1].id, ok = true, answer = "Yes", tokens = { i = 18000, c = 12000, o = 234 } } } })
    ns.UI:Refresh()
    local qBubble = ns.UI.bubbles[1]
    qBubble.box.scripts.OnHyperlinkClick(qBubble.box, "item:9999::::", "[Anillo del alba]", "LeftButton")
    local aBubble = ns.UI.bubbles[2]
    aBubble.metaHover.scripts.OnEnter(aBubble.metaHover)
    RESULT = table.concat({
      qBubble.text.textValue,
      chat.messages[1].question,
      REFS[1] or "",
      tostring(aBubble.meta.textValue:find("18.2k", 1, true) ~= nil),
      tostring(ns.UI.usage.textValue:find("18.2k", 1, true) ~= nil),
      tostring(#TIP > 0),
    }, "#")
  `, {}, ALL_ADDON_FILES, `${tip}${FAKE_UI}${PRELUDE_DRIVE}`);
  const [bubble, question, ref, hasMeta, hasTotal, hasTip] = out.split('#');
  assert.equal(bubble, 'Is |cnIQ3:|Hitem:9999::::|h[Anillo del alba]|h|r better? 50||50');
  assert.equal(question, 'Is [Anillo del alba] better? 50|50');
  assert.equal(ref, 'item:9999::::/LeftButton');
  assert.deepEqual([hasMeta, hasTotal, hasTip], ['true', 'true', 'true']);
});

test('answer item marks link only when client item id matches name; uncached items trigger RequestLoadItemDataByID', () => {
  const items = `
    C_Item = {
      GetItemInfo = function(id)
        if id == 9999 then return "Anillo del alba", "|cff0070dd|Hitem:9999::::|h[Anillo del alba]|h|r" end
        if id == 1234 then return "Espada de bronce", "|cffffffff|Hitem:1234::::|h[Espada de bronce]|h|r" end
        return nil
      end,
      RequestLoadItemDataByID = function(id) REQUESTED = id end,
    }
  `;
  const out = runLua(`
    local answer = "Usa {{item:9999|anillo del alba}}, no {{item:1234|Hacha}}, y {{item:5555|Capa}}. 5|5"
    RESULT = ns.UI.RenderAnswer(answer) .. "#" .. tostring(ns.UI.waitingItems) .. "#" .. tostring(REQUESTED)
      .. "#" .. ns.UI.PlainAnswer(answer)
  `, {}, ALL_ADDON_FILES, items + FAKE_UI + PRELUDE_DRIVE);
  const [shown, waiting, requested, plain] = out.split('#');
  assert.equal(shown, 'Usa |cff0070dd|Hitem:9999::::|h[Anillo del alba]|h|r, no Hacha, y Capa. 5||5');
  assert.equal(waiting, 'true');
  assert.equal(requested, '5555');
  assert.equal(plain, 'Usa [anillo del alba], no [Hacha], y [Capa]. 5|5');
});

test('answer waypoint marks resolve exact, prefix, and compound zone names and dispatch TomTom waypoints', () => {
  const maps = `
    MAPS = {
      [69] = { name = "Feralas", mapType = 3 },
      [1411] = { name = "Durotar", mapType = 3 },
      [1417] = { name = "Arathihochland", mapType = 3 },
      [1461] = { name = "Arathibecken", mapType = 3 },
      [1420] = { name = "Tirisfal", mapType = 3 },
    }
    NO_WAYPOINT = { [1461] = true }
    C_Map = {
      GetMapInfo = function(id) return MAPS[id] end,
      CanSetUserWaypointOnMap = function(id) return not NO_WAYPOINT[id] end,
      GetBestMapForUnit = function() return 1411 end,
    }
    GetRealZoneText = function() return "Durotar" end
    WAYPOINTS = {}
    TomTom = {
      AddWaypoint = function(self, m, x, y, opts)
        WAYPOINTS[#WAYPOINTS + 1] = m .. "@" .. x .. "," .. y .. "@" .. tostring(opts.title) .. "@" .. tostring(opts.crazy)
        return { m, x, y }
      end,
      SetCrazyArrow = function(self, uid) ARROW = uid[1] end,
    }
  `;
  const out = runLua(`
    local a1 = ns.UI.RenderAnswer("{{way:feralas|73.6|45.0|Rok Orhan}} {{way:Durotar|52|43|}} {{way:Atlantis|10|10|Nope}} {{way:Feralas|0|200|Bad}}")
    local link = a1:match("|H(faiway:[^|]+)|h")
    local set = ns.UI.SetWaypointFromLink(link)
    local a2 = ns.UI.RenderAnswer("{{way:Arathi|73.4|36.9|Doc}} {{way:Dur|1|1|Short}} {{way:Tirisfallichtungen|83.2|69.6|Werg}}")
    RESULT = table.concat({ a1, tostring(set), WAYPOINTS[1] or "", tostring(ARROW), a2 }, "#")
  `, {}, ALL_ADDON_FILES, maps + FAKE_UI + PRELUDE_DRIVE);
  const [a1, set, wp, arrow, a2] = out.split('#');
  assert.equal(a1,
    '|cff4fc3f7|Hfaiway:69:73.6:45.0:Rok Orhan|h[Rok Orhan (73.6, 45.0)]|h|r '
    + '|cff4fc3f7|Hfaiway:1411:52.0:43.0:Durotar|h[Durotar (52.0, 43.0)]|h|r '
    + 'Nope (10.0, 10.0) Bad (0.0, 200.0)');
  assert.equal(set, 'true');
  assert.equal(wp, '69@0.736,0.45@Rok Orhan@true');
  assert.equal(arrow, '69');
  assert.equal(a2,
    '|cff4fc3f7|Hfaiway:1417:73.4:36.9:Doc|h[Doc (73.4, 36.9)]|h|r '
    + 'Short (1.0, 1.0) '
    + '|cff4fc3f7|Hfaiway:1420:83.2:69.6:Werg|h[Werg (83.2, 69.6)]|h|r');
});

test('macro block in ApplyInbox renders a clickable UI card that creates and picks up the macro', () => {
  const answer = 'Use this:\n\n```macro name="WWCP Burst" icon=Spell_Holy_HolySmite\n#showtooltip\n/cast Trueshot Aura\n```';
  const book = `
    BOOK, PICKED = {}, {}
    GetMacroIndexByName = function(n) return BOOK[n] and 1 or 0 end
    GetMacroInfo = function(i) return i == 1 and BOOK["WWCP Burst"] and "WWCP Burst", BOOK["WWCP Burst"].icon, BOOK["WWCP Burst"].body or nil end
    CreateMacro = function(n, icon, body) BOOK[n] = { icon = icon, body = body }; return 1 end
    PickupMacro = function(v) PICKED[#PICKED + 1] = tostring(v); return 1 end
    UnitFactionGroup = function() return "Alliance" end
  `;
  const out = runLua(`
    START()
    ns.UI:Show()
    local chat = ns.Chats:Current()
    ns.Core:Ask("macro?")
    RUN_FRAMES(200)
    ns.Core:ApplyInbox({ answers = { { id = chat.messages[1].id, ok = true, answer = ANSWER } } })
    ns.UI:Refresh()
    local card
    for _, b in ipairs(ns.UI.bubbles) do local p = rawget(b, "cards"); if p and p[1] then card = p[1] end end
    card.scripts.OnClick(card)
    RESULT = table.concat({ tostring(card.shown), card.name.textValue, tostring(BOOK["WWCP Burst"] ~= nil), PICKED[1] or "" }, "#")
  `, { ANSWER: answer }, ALL_ADDON_FILES, FAKE_UI + PRELUDE_DRIVE + book);
  assert.equal(out, 'true#WWCP Burst#true#WWCP Burst');
});
