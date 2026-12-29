// Unified SQLite game database, QuestieDB ingestion, Wire v3 Lua compaction & hydration,
// and joined deterministic tools (inspect_items, inspect_quest, check_quest_eligibility, find_recipes, MCP).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  gameDbStatus, isGameDbReadyForInstall, openGameDb, openWritableGameDb, readGameDbItemNames,
} from '../src/game-db.js';
import { ingestQuestieIntoDb, luaField } from '../src/quest-db.js';
import { decodeCompletedQuests, hydrateContext } from '../src/hydrate.js';
import { contextServer } from '../src/context-tools.js';
import { buildMessages } from '../src/prompt.js';
import { contextMcpPayload } from '../src/mcp.js';
import { encodeCbor as baseCbor, runLua, spawnMcpClient } from './helpers.js';

// QuestieDB baked TOC uses integer map keys where keys are numeric strings.
function cborQuestie(val) {
  if (val && typeof val === 'object' && !Array.isArray(val) && !Buffer.isBuffer(val)) {
    const entries = Object.entries(val);
    const head = entries.length < 24 ? Buffer.from([0xa0 | entries.length])
      : Buffer.from([0xb8, entries.length]);
    return Buffer.concat([head, ...entries.flatMap(([k, v]) => [
      /^\d+$/.test(k) ? baseCbor(Number(k)) : baseCbor(k),
      cborQuestie(v),
    ])]);
  }
  if (Array.isArray(val)) {
    const head = val.length < 24 ? Buffer.from([0x80 | val.length]) : Buffer.from([0x98, val.length]);
    return Buffer.concat([head, ...val.map(cborQuestie)]);
  }
  return baseCbor(val);
}

function createSeededFixtureDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-gamedb-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wowDir = path.join(dir, 'wow');
  const qdir = path.join(wowDir, 'Interface', 'AddOns', 'QuestieDB');
  fs.mkdirSync(path.join(qdir, 'support', 'Forever', 'QuestXP'), { recursive: true });

  const b64 = (v) => cborQuestie(v).toString('base64');
  const idHeader = (ids) => zlib.deflateSync(cborQuestie(ids)).toString('base64');
  const pMask = (...fields) => fields.reduce((m, f) => m + 2 ** (f - 1), 0);

  const ALLIANCE_MASK = 1 + 4 + 8 + 64 + 4294967296;
  const tocLines = [
    '## Interface: 16001',
    '## X-Flavor: Forever',
    '## X-Mode: baked',
    `## X-Quest-IDS: ${idHeader([6, 18, 155, 178, 200, 300, 400])}`,
    `## X-Item-IDS: ${idHeader([182, 1962, 2770, 5000])}`,
    `## X-Npc-IDS: ${idHeader([823, 900])}`,

    `## X-Quest-18-S: ${b64({ 1: 'Brotherhood of Thieves', 4: 2, 5: 4, 6: ALLIANCE_MASK, 17: 12, p: pMask(2, 3, 8) })}`,
    `## X-Quest-18-2: ${b64([[823]])}`,
    `## X-Quest-18-3: ${b64([[823]])}`,
    `## X-Quest-18-8: ${b64(['Bring 12 Red Burlap Bandanas to Deputy Willem.'])}`,

    `## X-Quest-6-S: ${b64({ 1: 'Bounty on Garrick Padfoot', 4: 2, 5: 5, 6: ALLIANCE_MASK, 17: 12, 22: 200, p: pMask(2, 3, 8, 10, 13) })}`,
    `## X-Quest-6-2: ${b64([[823]])}`,
    `## X-Quest-6-3: ${b64([[823]])}`,
    `## X-Quest-6-8: ${b64(['Kill Garrick Padfoot and bring his head to Deputy Willem.'])}`,
    `## X-Quest-6-10: ${b64({ 3: [[182, null, 0]] })}`,
    `## X-Quest-6-13: ${b64([18])}`,

    `## X-Quest-200-S: ${b64({ 1: 'Champion of Northshire', 4: 5, 5: 8, 6: ALLIANCE_MASK, 17: 12, p: pMask(2, 3, 13) })}`,
    `## X-Quest-200-2: ${b64([[823]])}`,
    `## X-Quest-200-3: ${b64([[823]])}`,
    `## X-Quest-200-13: ${b64([6])}`,

    `## X-Quest-300-S: ${b64({ 1: 'Alternative Path', 4: 2, 5: 5, 6: ALLIANCE_MASK, 17: 12, p: pMask(2, 16) })}`,
    `## X-Quest-300-2: ${b64([[823]])}`,
    `## X-Quest-300-16: ${b64([18])}`,

    `## X-Quest-400-S: ${b64({ 1: 'Skyborne Oath', 4: 10, 5: 12, 6: 4294967296, 17: 12, p: pMask(2, 19) })}`,
    `## X-Quest-400-2: ${b64([[823]])}`,
    `## X-Quest-400-19: ${b64([72, 9000])}`,

    `## X-Quest-155-S: ${b64({ 1: 'The Defias Brotherhood', 4: 14, 5: 18, 6: ALLIANCE_MASK, 17: 40, 24: 2, p: pMask(2, 8) })}`,
    `## X-Quest-155-2: ${b64([[823]])}`,
    `## X-Quest-155-8: ${b64(['Escort the Defias Traitor to their hideout.'])}`,

    `## X-Quest-178-S: ${b64({ 1: "Theocritus' Retrieval", 4: 15, 5: 23, 6: ALLIANCE_MASK, 17: 12, p: pMask(2) })}`,
    `## X-Quest-178-2: ${b64([null, null, [1962]])}`,

    `## X-Item-182-S: ${b64({ 1: "Garrick's Head", p: pMask(2, 15) })}`,
    `## X-Item-182-2: ${b64([900])}`,
    `## X-Item-182-15: ${b64([6])}`,

    `## X-Item-1962-S: ${b64({ 1: 'Glowing Shadowhide Pendant', 5: 178, p: pMask(2) })}`,
    `## X-Item-1962-2: ${b64([900])}`,

    `## X-Item-2770-S: ${b64({ 1: 'Copper Ore', p: 0 })}`,

    `## X-Item-5000-S: ${b64({ 1: 'Northshire Signet', p: pMask(6) })}`,
    `## X-Item-5000-6: ${b64([200])}`,

    `## X-Npc-823-S: ${b64({ 1: 'Deputy Willem', 4: 1, 5: 18, 9: 12, 13: 'A', 15: 2, p: pMask(7, 10, 11) })}`,
    `## X-Npc-823-7: ${b64({ 12: [[48.2, 42.9]] })}`,
    `## X-Npc-823-10: ${b64([6, 18, 200, 300, 400])}`,
    `## X-Npc-823-11: ${b64([6, 18, 200])}`,

    `## X-Npc-900-S: ${b64({ 1: 'Garrick Padfoot', 4: 5, 5: 5, 9: 12, p: pMask(7) })}`,
    `## X-Npc-900-7: ${b64({ 12: [[57.5, 48.2]] })}`,
  ];
  fs.writeFileSync(path.join(qdir, 'QuestieDB_Forever.toc'), tocLines.join('\n'));
  fs.writeFileSync(path.join(qdir, 'support', 'Forever', 'QuestXP', 'xpDB-classic.lua'),
    'QuestXP.db = {\n  [6] = {5, 335},\n  [18] = {4, 355},\n  [200] = {8, 850},\n}\n');

  const dataDir = path.join(dir, 'data');
  const wdb = openWritableGameDb(dataDir);
  wdb.prepare(`INSERT INTO items (id, name, quality, item_level, req_level, sell_price, bonding, class_id, subclass_id, start_quest_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(182, "Garrick's Head", 1, 1, 0, 0, 4, 12, 0, 0);
  wdb.prepare(`INSERT INTO items (id, name, quality, item_level, req_level, sell_price, bonding, class_id, subclass_id, start_quest_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(1962, 'Glowing Shadowhide Pendant', 1, 15, 15, 0, 1, 12, 0, 178);
  wdb.prepare(`INSERT INTO items (id, name, quality, item_level, req_level, sell_price, bonding, class_id, subclass_id, start_quest_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(2770, 'Copper Ore', 1, 10, 0, 5, 0, 7, 7, 0);
  wdb.prepare(`INSERT INTO items (id, name, quality, item_level, req_level, sell_price, bonding, class_id, subclass_id, start_quest_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(2840, 'Copper Bar', 1, 10, 0, 10, 0, 7, 7, 0);
  wdb.prepare(`INSERT INTO items (id, name, quality, item_level, req_level, sell_price, bonding, inventory_type, class_id, subclass_id, start_quest_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(5000, 'Northshire Signet', 2, 12, 8, 250, 1, 11, 4, 0, 0);
  wdb.prepare('INSERT INTO item_classes VALUES (12, 0, ?, ?)').run('Quest', 'Quest');
  wdb.prepare('INSERT INTO item_classes VALUES (7, 7, ?, ?)').run('Trade Goods', 'Metal & Stone');
  wdb.prepare('INSERT INTO spells VALUES (2657, ?, NULL, NULL)').run('Smelt Copper');
  wdb.prepare('INSERT INTO skill_lines VALUES (186, ?, 11)').run('Mining');
  wdb.prepare('INSERT INTO recipes VALUES (2657, 186, 1, 25, 70, 2840, 1, ?)').run(JSON.stringify([[2770, 1]]));
  wdb.prepare('INSERT INTO recipe_reagents VALUES (2770, 2657, 1)').run();
  wdb.prepare('INSERT INTO factions VALUES (72, ?, 469)').run('Stormwind');
  wdb.prepare('INSERT INTO areas VALUES (12, ?, 0, 0, 1)').run('Elwynn Forest');
  wdb.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run('build', '71619');
  wdb.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run('casc_counts', JSON.stringify({ items: 5, recipes: 1, spells: 1 }));

  const qRes = ingestQuestieIntoDb(wdb, { wowDir, force: true });
  assert.equal(qRes.ok, true);
  assert.equal(qRes.counts.quests, 7);
  wdb.close();

  return { dir, wowDir, dataDir };
}

test('Lua collects completedQuests deltas, bag quest info, suffix non-merging, and Wire v3 compaction', () => {
  const env = `
    UnitName = function(u) return u == "npc" and "Deputy Willem" or "Sharp" end
    UnitGUID = function(u) return u == "npc" and "Creature-0-1-0-0-823-00001" or nil end
    UnitLevel = function() return 10 end
    UnitRace = function() return "Skyborne", "Skyborne", 95 end
    UnitClass = function() return "Hunter", "HUNTER" end
    UnitFactionGroup = function() return "Alliance" end
    GetRealmName = function() return "Forever" end
    GetBuildInfo = function() return "1.60.1", "71619", "Dec 2026", 16001 end
    GetLocale = function() return "enUS" end
    GetTime = function() return 1000 end
    date = os.date
    SlashCmdList = {}
    CreateFrame = function() return { RegisterEvent = function() end, SetScript = function() end } end
    NUM_TOTAL_EQUIPPED_BAG_SLOTS = 1
    local items = {
      [1962] = { "Glowing Shadowhide Pendant", 1, 15, 15, "Quest", "Quest", 1, "" },
      [2770] = { "Copper Ore", 1, 10, 0, "Trade Goods", "Metal & Stone", 20, "" },
      [200]  = { "Bracers", 2, 20, 15, "Armor", "Leather", 1, "INVTYPE_WRIST" },
    }
    local function mkLink(id, suffix)
      local n = suffix and (items[id][1] .. " " .. suffix) or items[id][1]
      return "|cffffffff|Hitem:" .. id .. "::::::" .. (suffix and (suffix == "of the Tiger" and "100" or "200") or "") .. ":10:::::|h[" .. n .. "]|h|r"
    end
    C_Item = { GetItemInfo = function(l)
      local id = tonumber(l:match("item:(%d+)"))
      local it = items[id]
      if not it then return nil end
      return l:match("%[(.-)%]"), l, it[2], it[3], it[4], it[5], it[6], it[7], it[8]
    end }
    C_Container = {
      GetContainerNumSlots = function(b) return b == 0 and 4 or 0 end,
      GetContainerNumFreeSlots = function() return 0 end,
      GetContainerItemInfo = function(b, s)
        if b == 0 and s == 1 then return { hyperlink = mkLink(1962), stackCount = 1 } end
        if b == 0 and s == 2 then return { hyperlink = mkLink(2770), stackCount = 12 } end
        if b == 0 and s == 3 then return { hyperlink = mkLink(200, "of the Tiger"), stackCount = 1 } end
        if b == 0 and s == 4 then return { hyperlink = mkLink(200, "of the Owl"), stackCount = 1 } end
      end,
      GetContainerItemQuestInfo = function(b, s)
        if b == 0 and s == 1 then return { isQuestItem = true, questID = 178, isActive = false } end
      end,
    }
    C_QuestLog = {
      GetNumQuestLogEntries = function() return 0 end,
      GetAllCompletedQuestIDs = function() return { 18, 7, 15, 7 } end,
    }
    C_Reputation = {
      GetNumFactions = function() return 1 end,
      GetFactionDataByIndex = function() return { factionID = 72, name = "Stormwind", reaction = 5, currentStanding = 4500, currentReactionThreshold = 3000, nextReactionThreshold = 9000 } end,
    }
    C_GossipInfo = {
      GetText = function() return "Hello adventurer." end,
      GetOptions = function() return {} end,
      GetAvailableQuests = function() return { { questID = 6, title = "Bounty on Garrick Padfoot", questLevel = 5 } } end,
      GetActiveQuests = function() return {} end,
    }
    GossipFrame = { IsShown = function() return true end }
    ns = ns or {}
    ns.UI = { Refresh = function() end, SetStatus = function() end, IsShown = function() return false end }
    ns.Chats = { RemoveEntry = function() end, EachEntry = function() end }
    ns.Live = { OnAnswer = function() end }
  `;

  const res = JSON.parse(runLua(`
    ns.Collect.open.gossip = true
    local snap = ns.Collect:Snapshot()
    local compactStacks = ns.Collect.CompactSection("stacks", snap.stacks)
    local keptGear = ns.Collect.CompactSection("gearInBags", {
      { itemId = 100, name = "Sword", count = 1, weaponDamage = "10 - 20", stats = { AGILITY = 5 } },
      { itemId = 101, name = "Plain Ring", count = 1 },
    })
    ns.db = { dbBuild = "71619", chars = {} }
    local data = ns.Core:CharData()
    data.acked = { spells = 12345 }
    ns.Core:ApplyInbox({ answers = {}, dbBuild = 0 })
    RESULT = ns.Json.Encode({
      snap = snap,
      compactStacks = compactStacks,
      keptGear = keptGear,
      dbBuildAfterZero = ns.db.dbBuild,
      ackedKept = data.acked and data.acked.spells or nil,
    })
  `, {}, ['Json.lua', 'Collect.lua', 'Core.lua'], env));

  assert.equal(res.snap.character.raceId, 95);
  assert.deepEqual(res.snap.completedQuests, [7, 8, 3]);
  assert.deepEqual(decodeCompletedQuests(res.snap.completedQuests), [7, 15, 18]);
  assert.equal(res.snap.reputations[0].factionId, 72);
  assert.equal(res.snap.screen.gossip.npcId, 823);
  assert.equal(res.snap.screen.gossip.availableQuests[0].questId, 6);
  assert.equal(res.snap.gearInBags.length, 2, 'distinct random suffixes on same itemId are not merged');
  assert.deepEqual(res.compactStacks, [[1962, 1, 178, 2], [2770, 12]]);
  assert.equal(Array.isArray(res.keptGear[0]), false, 'weapon with damage/stats stays full');
  assert.deepEqual(res.keptGear[1], [101, 1]);
  assert.equal(res.dbBuildAfterZero, undefined, 'dbBuild=0 clears saved dbBuild');
  assert.equal(res.ackedKept, 12345, 'dbBuild reset preserves acked hashes');
});

test('hydrateContext expands Wire v3 tuples idempotently, computes live canMake, and strips completedQuests from inline prompts', (t) => {
  const { dataDir } = createSeededFixtureDir(t);
  const db = openGameDb(dataDir);
  try {
    const raw = {
      completedQuests: [6, 12],
      stacks: [[2770, 5], [182, 1, 6, 2]],
      knownRecipes: [{ profession: 'Mining', rank: 10, max: 75, compactRecipes: [[2657, 0]] }],
    };
    const once = hydrateContext(raw, db);
    const twice = hydrateContext(once, db);
    assert.deepEqual(once.completedQuests, [6, 18]);
    assert.deepEqual(twice.completedQuests, [6, 18], 'idempotent on already-hydrated context');
    assert.equal(once.stacks[0].name, 'Copper Ore');
    assert.equal(once.stacks[1].questId, 6);
    assert.equal(once.knownRecipes[0].recipes[0].name, 'Smelt Copper');
    assert.equal(once.knownRecipes[0].recipes[0].canMake, 5);
    assert.equal(once.knownRecipes[0].recipes[0].reagents, '1x Copper Ore');

    assert.equal(readGameDbItemNames(dataDir)[2770], 'Copper Ore');
    const inlineMsg = buildMessages({ question: 'Hi', context: once }, { contextTools: false }).at(-1).content;
    assert.equal(inlineMsg.includes('completedQuests'), false);
  } finally {
    db.close();
  }
});

test('isGameDbReadyForInstall and gameDbStatus track CASC build readiness accurately', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-dbready-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wowRoot = path.join(dir, 'wow');
  const flavour = path.join(wowRoot, '_forever_');
  const cfgDir = path.join(wowRoot, 'Data', 'config', 'aa', 'bb');
  fs.mkdirSync(flavour, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'aabb01'), [
    '# Build Configuration',
    'build-name = WOW-71619patch1.60.1_Classic',
    `root = ${'11'.repeat(16)}`,
    `encoding = ${'22'.repeat(16)} ${'33'.repeat(16)}`,
  ].join('\n'));
  const dataDir = path.join(dir, 'appdata');
  assert.equal(isGameDbReadyForInstall(flavour, dataDir), false, 'no sqlite yet');

  const db1 = openWritableGameDb(dataDir);
  db1.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run('build', '71000');
  db1.close();
  assert.equal(isGameDbReadyForInstall(flavour, dataDir), false, 'stale build');

  const db2 = openWritableGameDb(dataDir);
  db2.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run('build', '71619');
  db2.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run('casc_counts', JSON.stringify({ items: 5, recipes: 1, spells: 1 }));
  db2.close();
  assert.equal(isGameDbReadyForInstall(flavour, dataDir), true, 'exact build match');

  const st = gameDbStatus(flavour, dataDir);
  assert.equal(st.indexed, true);
  assert.equal(st.ready, true);
  assert.equal(st.build, 71619);
});

test('joined tools: inspect_items, inspect_quest, check_quest_eligibility, and find_recipes', async (t) => {
  const { dataDir } = createSeededFixtureDir(t);
  const wdb = openWritableGameDb(dataDir);
  wdb.prepare(`INSERT INTO items (id, name, quality, item_level, req_level, sell_price, bonding, class_id, subclass_id, start_quest_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(5001, 'Quest Reward Relic', 2, 10, 0, 0, 4, 12, 0, 0);
  wdb.prepare('INSERT INTO item_quests VALUES (5001, 200, ?)').run('reward');
  wdb.prepare(`INSERT INTO items (id, name, quality, item_level, req_level, sell_price, bonding, class_id, subclass_id, start_quest_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(90001, 'Forever Relic Fragment', 1, 1, 0, 0, 4, 12, 0, 0);
  wdb.prepare(`INSERT INTO items (id, name, quality, item_level, req_level, sell_price, bonding, inventory_type, class_id, subclass_id, start_quest_id, stats)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(5002, 'Gryphon Mail Pauldrons', 2, 24, 19, 300, 2, 3, 4, 3, 0, JSON.stringify([[3, 5], [7, 4]]));
  wdb.prepare('INSERT INTO item_classes VALUES (4, 3, ?, ?)').run('Armor', 'Mail');
  wdb.prepare('INSERT INTO spells VALUES (2658, ?, NULL, NULL)').run('Smelt Rare Alloy');
  wdb.prepare('INSERT INTO recipes VALUES (2658, 186, 1, 0, 0, 2840, 1, ?)').run(JSON.stringify([[2770, 1]]));
  wdb.prepare('INSERT INTO recipe_reagents VALUES (2770, 2658, 1)').run();
  wdb.close();

  const db = openGameDb(dataDir);
  try {
    assert.deepEqual(luaField({ 3: [1962] }, 3), [1962]);
  assert.deepEqual(luaField([null, null, [1962]], 3), [1962]);

  const prices = {
    v: 2,
    scannedAt: '2026-12-25',
    suffixes: ['of the Tiger'],
    vendors: {},
    names: { 2770: 'Copper Ore', 2840: 'Copper Bar', 5002: 'Gryphon Mail Pauldrons' },
    catalog: {},
    realms: {
      'PvP Horde': {
        count: 3,
        items: {
          2770: { entries: [{ suffix: null, price: 250, available: 40, ageDays: 0 }] },
          2840: { entries: [{ suffix: null, price: 500, available: 15, ageDays: 1 }] },
          5002: { entries: [{ suffix: null, price: 15000, available: 3, ageDays: 1 }] },
        },
      },
    },
  };

  const req = {
    id: 'q1',
    charKey: 'Sky-Forever',
    context: hydrateContext({
      character: { name: 'Sky', level: 12, race: 'Skyborne', raceId: 95, class: 'Hunter', classToken: 'HUNTER', faction: 'Alliance' },
      completedQuests: [6, 12], // 6 and 18
      quests: [{ id: 6, title: 'Recompensa por Garrick Padfoot' }],
      gear: [
        { slot: 'finger1', name: 'Old Ring', itemLevel: 8 },
        { slot: 'finger2', name: 'Better Ring', itemLevel: 15 },
        { slot: 'shoulder', name: 'Old Shoulder', itemLevel: 18 },
      ],
      gearInBags: [[5000, 1], { itemId: 5002, name: 'Gryphon Mail Pauldrons', count: 1 }],
      stacks: [
        [182, 1, 6, 2],
        [1962, 1, 178, 2],
        [2770, 5],
        { itemId: 5001, name: 'Quest Reward Relic', count: 1 },
        { itemId: 90001, name: 'Forever Relic Fragment', count: 1, isQuestItem: true, questActive: true, questId: 99999 },
      ],
      professions: [{ name: 'Mining', rank: 10, max: 75 }],
      knownRecipes: [{ profession: 'Mining', recipes: [{ spellId: 2657, name: 'Smelt Copper', difficulty: 'orange' }] }],
      reputations: [{ factionId: 72, name: 'Stormwind', standing: 'Friendly', value: 4500 }],
      target: { npcId: 823, name: 'Alguacil Willem' },
    }, db),
  };
  const dp = contextServer(req, { gameDb: db, gameDbPath: db.file, prices });

  // Bag triage: quest discard, reward-only non-vacuous truth, active quest keep, AH prices & gear stats.
  const triage = JSON.parse((await dp.call('inspect_items', { bagGroup: 'all' })).split('\n')[1]);
  assert.equal(triage.mode, 'triage');
  assert.deepEqual(triage.safeToDiscard.map((x) => x.itemId), [182], 'completed quest item safe to discard; reward-only 5001 is NOT');
  assert.deepEqual(triage.keepQuest.map((x) => x.itemId).sort((a, b) => a - b), [1962, 5001, 90001]);
  assert.equal(triage.keepQuest.find((x) => x.itemId === 90001).verdict, 'keep_active_quest');
  assert.equal(triage.keepProfession[0].ahPrice, '0g 2s 50c');
  const ringInBag = triage.gearInBags.find((x) => x.itemId === 5000);
  assert.match(ringInBag.vsEquipped, /finger1: ilvl 12 vs 8 \(\+4/);
  const pauldrons = triage.gearInBags.find((x) => x.itemId === 5002);
  assert.equal(pauldrons.ahPrice, '1g 50s 0c');
  assert.equal(pauldrons.type, 'Mail');
  assert.deepEqual(pauldrons.stats, { AGILITY: 5, STAMINA: 4 });

  // Non-profession tradeable item gets sell_on_ah verdict.
  const sellDp = contextServer({
    id: 'sell',
    context: { character: req.context.character, completedQuests: [], stacks: [{ itemId: 2770, name: 'Copper Ore', count: 5 }], professions: [] },
  }, { gameDb: db, gameDbPath: db.file, prices });
  const sellTriage = JSON.parse((await sellDp.call('inspect_items', { bagGroup: 'all' })).split('\n')[1]);
  assert.equal(sellTriage.sellOnAh[0].verdict, 'sell_on_ah');

  // Single-item normalized lookups (apostrophe drop, suffix strip).
  assert.equal(JSON.parse((await dp.call('inspect_items', { query: 'Garricks Head' })).split('\n')[1]).items[0].itemId, 182);
  assert.equal(JSON.parse((await dp.call('inspect_items', { query: 'Gryphon Mail Pauldrons of the Tiger' })).split('\n')[1]).items[0].itemId, 5002);

  // Quest chains, escort & boss-order mechanics, and localized title lookup.
  const dpMissed = contextServer({ ...req, context: { ...req.context, completedQuests: [] } }, { gameDb: db, gameDbPath: db.file });
  const q18 = JSON.parse((await dpMissed.call('inspect_quest', { questId: 18 })).split('\n')[1]);
  assert.deepEqual(q18.chain.downstream.map((d) => d.questId), [6, 200]);
  assert.equal(q18.chain.downstreamSummary.totalRemainingXp, 335 + 850);
  assert.equal(q18.chain.downstreamSummary.notableRewards[0].name, 'Northshire Signet');
  assert.equal(JSON.parse((await dp.call('inspect_quest', { questId: 155 })).split('\n')[1]).mechanics.escort, 'possible_inferred');
  assert.equal(JSON.parse((await dpMissed.call('inspect_quest', { questId: 6 })).split('\n')[1]).mechanics.bossOrder, 'before_kill_inferred');
  assert.equal(JSON.parse((await dpMissed.call('inspect_quest', { questId: 178 })).split('\n')[1]).mechanics.bossOrder, 'after_kill_inferred');
  assert.equal(JSON.parse((await dp.call('inspect_quest', { query: 'Recompensa por Garrick Padfoot' })).split('\n')[1]).questId, 6);

  // NPC eligibility audit: exclusiveTo, reputation, 64-bit Skyborne race mask, and localized NPC name.
  const npcAudit = JSON.parse((await dp.call('check_quest_eligibility', { npcName: 'Alguacil Willem' })).split('\n')[1]);
  assert.equal(npcAudit.npc.npcId, 823);
  assert.deepEqual(npcAudit.shouldOfferNow.map((q) => q.questId), [200]);
  const blocked = Object.fromEntries(npcAudit.blocked.map((q) => [q.questId, q]));
  assert.match(blocked[300].reasons[0], /mutually exclusive/);
  assert.match(blocked[400].reasons[0], /Honored \(9000\)/);
  const humanDp = contextServer({ ...req, context: { ...req.context, character: { ...req.context.character, race: 'Human', raceId: 1 } } }, { gameDb: db, gameDbPath: db.file });
  const human400 = JSON.parse((await humanDp.call('check_quest_eligibility', { questId: 400 })).split('\n')[1]);
  assert.ok(human400.reasons.some((r) => /race\/faction/.test(r)));

  // find_recipes: known filter, unlearned zero-skillup grey, localized profession name, created-item AH price.
  const craftKnown = JSON.parse((await dp.call('find_recipes', { craftableNow: true })).split('\n')[1]);
  assert.deepEqual(craftKnown.recipes.map((r) => r.spellId), [2657]);
  assert.equal(craftKnown.recipes[0].canMake, 5);
  assert.equal(craftKnown.recipes[0].creates.ahPrice, '0g 5s 0c');
  const craftAll = JSON.parse((await dp.call('find_recipes', { profession: 'Minería', craftableNow: true, includeUnlearned: true })).split('\n')[1]);
  const unlearned = craftAll.recipes.find((r) => r.spellId === 2658);
  assert.equal(unlearned.known, false);
  assert.equal(unlearned.difficulty, 'grey');
  } finally {
    db.close();
  }
});

test('MCP child opens game-data.sqlite read-only via gameDbPath and serves inspect_quest', async (t) => {
  const { dir, dataDir } = createSeededFixtureDir(t);
  const db = openGameDb(dataDir);
  const snapshotFile = path.join(dir, 'mcp-snap.json');
  const dp = contextServer(
    { id: 'm1', context: { character: { name: 'Sky', level: 12, raceId: 95, faction: 'Alliance' }, completedQuests: [18] } },
    { gameDb: db, gameDbPath: db.file },
  );
  const payload = contextMcpPayload(dp);
  assert.equal(payload.gameDbPath, db.file);
  db.close();
  fs.writeFileSync(snapshotFile, JSON.stringify(payload));

  const mcp = spawnMcpClient(snapshotFile);
  await mcp.rpc('initialize', { protocolVersion: '2025-06-18' });
  const res = await mcp.rpc('tools/call', { name: 'inspect_quest', arguments: { questId: 6 } });
  assert.equal(await mcp.close(), 0);
  assert.deepEqual(mcp.nonJson, []);
  const body = JSON.parse(res.result.content[0].text.split('\n')[1]);
  assert.equal(body.name, 'Bounty on Garrick Padfoot');
  assert.equal(body.eligibility.eligible, true);
});
