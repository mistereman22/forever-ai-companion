// Unified local game database (`game-data.sqlite`) powered by Node's built-in
// `node:sqlite`. Combines three cleanly separated layers:
//
//   1. CASC DB2 + Hotfix layer — read once from the player's own game install
//      (items, stats, vendor prices, StartQuestID, item effects, sets, spells,
//      enchants, skill lines, crafting recipes & reagents, factions, areas,
//      taxi nodes, currencies, and locked-section IDs).
//   2. Relational Quest/NPC/Drop layer — populated by quest-db.js from
//      QuestieDB (Forever) and/or an auto-updated quest pack.
//   3. Curated Quest Notes layer — escort triggers and boss-order warnings.
//
// Readers (including the per-question MCP child in mcp.js) open the SQLite
// file read-only in <2 ms without copying megabytes of JSON.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { buildConfigs, cacheStamp, gameDataDir, openInstall } from './casc.js';
import { cacheFile, candidateKeys, merge, readCache } from './hotfix.js';
import { decodeInlineRow, decodeRow, readTable } from './wdc5.js';
import {
  BONDING_NAMES, DB2_TABLES, INVENTORY_TYPE_SLOTS, QUALITY_NAMES,
  SPELL_EFFECT_CREATE_ITEM, STAT_NAMES, TRIGGER_NAMES,
} from './db2-schemas.js';
import { cleanName } from './item-names.js';

export const GAME_DB_VERSION = 1;
export const gameDbFile = (dataDir) => path.join(dataDir, 'game-data.sqlite');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  quality INTEGER,
  item_level INTEGER,
  req_level INTEGER,
  sell_price INTEGER,
  buy_price INTEGER,
  stackable INTEGER,
  max_count INTEGER,
  bonding INTEGER,
  inventory_type INTEGER,
  class_id INTEGER,
  subclass_id INTEGER,
  item_set INTEGER,
  delay_ms INTEGER,
  start_quest_id INTEGER,
  bag_family INTEGER,
  container_slots INTEGER,
  req_skill INTEGER,
  req_skill_rank INTEGER,
  min_faction_id INTEGER,
  min_reputation INTEGER,
  allowable_class INTEGER,
  flags TEXT,
  stats TEXT
);
CREATE INDEX IF NOT EXISTS idx_items_name ON items(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_items_start_quest ON items(start_quest_id) WHERE start_quest_id > 0;

CREATE TABLE IF NOT EXISTS item_effects (
  item_id INTEGER NOT NULL,
  effect_id INTEGER NOT NULL,
  trigger_type INTEGER,
  spell_id INTEGER NOT NULL,
  cooldown_ms INTEGER,
  PRIMARY KEY (item_id, effect_id)
);
CREATE INDEX IF NOT EXISTS idx_item_effects_item ON item_effects(item_id);

CREATE TABLE IF NOT EXISTS item_sets (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  items TEXT,
  bonuses TEXT
);

CREATE TABLE IF NOT EXISTS item_classes (
  class_id INTEGER NOT NULL,
  subclass_id INTEGER NOT NULL,
  class_name TEXT,
  subclass_name TEXT,
  PRIMARY KEY (class_id, subclass_id)
);

CREATE TABLE IF NOT EXISTS spells (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  subtext TEXT,
  description TEXT
);
CREATE INDEX IF NOT EXISTS idx_spells_name ON spells(name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS enchants (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  horde_name TEXT,
  effects TEXT
);

CREATE TABLE IF NOT EXISTS skill_lines (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  category_id INTEGER
);

CREATE TABLE IF NOT EXISTS recipes (
  spell_id INTEGER PRIMARY KEY,
  skill_line_id INTEGER NOT NULL,
  min_skill INTEGER,
  yellow_skill INTEGER,
  grey_skill INTEGER,
  created_item_id INTEGER,
  created_count INTEGER,
  reagents TEXT
);
CREATE INDEX IF NOT EXISTS idx_recipes_skill ON recipes(skill_line_id);
CREATE INDEX IF NOT EXISTS idx_recipes_created ON recipes(created_item_id) WHERE created_item_id > 0;

CREATE TABLE IF NOT EXISTS recipe_reagents (
  item_id INTEGER NOT NULL,
  spell_id INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (item_id, spell_id)
);
CREATE INDEX IF NOT EXISTS idx_recipe_reagents_item ON recipe_reagents(item_id);

CREATE TABLE IF NOT EXISTS factions (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id INTEGER
);

CREATE TABLE IF NOT EXISTS areas (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id INTEGER,
  continent_id INTEGER,
  exploration_level INTEGER
);

CREATE TABLE IF NOT EXISTS taxi_nodes (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  continent_id INTEGER
);

CREATE TABLE IF NOT EXISTS currencies (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  max_qty INTEGER
);

CREATE TABLE IF NOT EXISTS locked_ids (
  table_name TEXT NOT NULL,
  id INTEGER NOT NULL,
  PRIMARY KEY (table_name, id)
);

CREATE TABLE IF NOT EXISTS quests (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  req_level INTEGER,
  quest_level INTEGER,
  req_races INTEGER,
  req_classes INTEGER,
  zone_or_sort INTEGER,
  objectives_text TEXT,
  started_by TEXT,
  finished_by TEXT,
  objectives TEXT,
  source_item_id INTEGER,
  req_source_items TEXT,
  pre_quest_group TEXT,
  pre_quest_single TEXT,
  child_quests TEXT,
  in_group_with TEXT,
  exclusive_to TEXT,
  next_quest_in_chain INTEGER,
  parent_quest INTEGER,
  req_skill TEXT,
  req_min_rep TEXT,
  req_max_rep TEXT,
  quest_flags INTEGER,
  special_flags INTEGER,
  rep_reward TEXT,
  breadcrumb_for INTEGER,
  breadcrumbs TEXT,
  req_spell INTEGER,
  req_max_level INTEGER,
  avail_until_completed INTEGER,
  avail_starting_with INTEGER,
  disabled_by_quest INTEGER,
  xp INTEGER
);
CREATE INDEX IF NOT EXISTS idx_quests_name ON quests(name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS quest_edges (
  from_quest_id INTEGER NOT NULL,
  to_quest_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  PRIMARY KEY (from_quest_id, to_quest_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_quest_edges_from ON quest_edges(from_quest_id);
CREATE INDEX IF NOT EXISTS idx_quest_edges_to ON quest_edges(to_quest_id);

CREATE TABLE IF NOT EXISTS item_quests (
  item_id INTEGER NOT NULL,
  quest_id INTEGER NOT NULL,
  relation TEXT NOT NULL,
  PRIMARY KEY (item_id, quest_id, relation)
);
CREATE INDEX IF NOT EXISTS idx_item_quests_item ON item_quests(item_id);
CREATE INDEX IF NOT EXISTS idx_item_quests_quest ON item_quests(quest_id);

CREATE TABLE IF NOT EXISTS item_sources (
  item_id INTEGER PRIMARY KEY,
  npc_drops TEXT,
  object_drops TEXT,
  item_drops TEXT,
  vendors TEXT,
  teaches_spell INTEGER
);

CREATE TABLE IF NOT EXISTS npcs (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  sub_name TEXT,
  min_level INTEGER,
  max_level INTEGER,
  rank INTEGER,
  zone_id INTEGER,
  friendly TEXT,
  npc_flags INTEGER,
  spawns TEXT,
  quest_starts TEXT,
  quest_ends TEXT
);
CREATE INDEX IF NOT EXISTS idx_npcs_name ON npcs(name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS quest_notes (
  quest_id INTEGER PRIMARY KEY,
  escort TEXT,
  boss_order TEXT,
  note TEXT NOT NULL
);
`;

export function initSchema(db) {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA_SQL);
}

// --- CASC + Hotfix reader ----------------------------------------------------------------------

function readHotfixSafe(file) {
  let first;
  try { first = readCache(file); } catch (e) { return { entries: [], error: e.message }; }
  let best = first;
  if (first.end !== 'complete') {
    try {
      const again = readCache(file);
      if (again.out.length > first.out.length) best = again;
    } catch { /* keep first */ }
  }
  return { entries: best.out, build: best.build, end: best.end };
}

function loadDb2Table(install, hotEntries, name, def) {
  const discovered = [];
  for (const p of def.names || []) {
    for (const id of install.discover(p)) if (!discovered.includes(id)) discovered.push(id);
  }
  const candidates = [...new Set([...discovered, def.fileDataId])];
  let table = null;
  let errors = [];
  for (const id of candidates) {
    const f = install.file(id, { label: `${name}.db2` });
    if (!f.buffer) { errors.push(`fdid ${id}: ${f.error}`); continue; }
    try {
      const t = readTable(f.buffer, { label: `${name}.db2` });
      if (t.tableHash !== def.tableHash) {
        errors.push(`fdid ${id}: tableHash 0x${t.tableHash.toString(16)} != 0x${def.tableHash.toString(16)}`);
        continue;
      }
      if (def.layoutHash && t.layoutHash !== def.layoutHash) {
        errors.push(`fdid ${id}: layoutHash 0x${t.layoutHash.toString(16)} != 0x${def.layoutHash.toString(16)} (schema changed)`);
        continue;
      }
      table = t;
      break;
    } catch (e) {
      errors.push(`fdid ${id}: ${e.message}`);
    }
  }
  if (!table) return { rows: new Map(), lockedIds: [], error: errors.join('; ') };

  const rows = new Map();
  let decodeErrors = 0;
  for (const r of table.rows) {
    try {
      const decoded = decodeRow(table, r, def.schema);
      if (decoded && Number.isSafeInteger(decoded.id) && decoded.id >= 0) {
        rows.set(decoded.id, decoded);
      }
    } catch { decodeErrors++; }
  }

  const lockedIds = [];
  for (const list of table.lockedIds || []) {
    for (const id of list) lockedIds.push(id);
  }

  // Merge hotfix overlay rows (whole-row replacement + tombstones).
  const merged = merge(hotEntries, def.tableHash);
  let hotApplied = 0;
  let hotErrors = 0;
  for (const [id, entry] of merged.live) {
    try {
      const decoded = decodeInlineRow(entry.payload, id, def.schema, { isHotfix: true });
      if (decoded) {
        rows.set(id, decoded);
        hotApplied++;
      }
    } catch { hotErrors++; }
  }
  for (const id of merged.removed) {
    if (!merged.live.has(id)) rows.delete(id);
  }

  return {
    rows,
    lockedIds,
    stats: { base: table.rows.length, hotApplied, total: rows.size, locked: lockedIds.length, decodeErrors, hotErrors },
  };
}

export function cascStamp(wowDir, locale = null) {
  const dataDir = gameDataDir(wowDir);
  const hot = cacheFile(wowDir, locale || 'enUS');
  let hotStamp = 'absent';
  if (hot) {
    try {
      const s = fs.statSync(hot.file);
      hotStamp = `${hot.locale}:${Math.round(s.mtimeMs)}-${s.size}`;
    } catch { /* absent */ }
  }
  return `${GAME_DB_VERSION}|${dataDir ?? 'none'}|${locale || hot?.locale || 'enUS'}|${cacheStamp(dataDir)}|${hotStamp}`;
}

// Extracts all supported CASC DB2 tables in one pass and writes them into `db`.
export function ingestCascIntoDb(db, { wowDir, locale = null, log = () => {} } = {}) {
  const report = { ok: false, build: 0, locale: locale || 'enUS', tables: {}, problems: [] };
  const dataDir = gameDataDir(wowDir);
  if (!dataDir) {
    report.problems.push('no game data folder found');
    return report;
  }

  const hot = cacheFile(wowDir, locale || 'enUS');
  const effectiveLocale = locale || hot?.locale || 'enUS';
  report.locale = effectiveLocale;
  const hotRead = hot ? readHotfixSafe(hot.file) : { entries: [] };
  const keys = candidateKeys(hotRead.entries);

  const install = openInstall(dataDir, { keys, locale: effectiveLocale });
  if (install.error) {
    report.problems.push(install.error);
    return report;
  }
  report.build = install.build;

  const loaded = {};
  for (const [name, def] of Object.entries(DB2_TABLES)) {
    const res = loadDb2Table(install, hotRead.entries, name, def);
    loaded[name] = res;
    if (res.error) {
      report.problems.push(`${name}: ${res.error}`);
    } else {
      report.tables[name] = res.stats;
    }
  }

  const itemSparse = loaded.ItemSparse?.rows;
  if (!itemSparse || itemSparse.size < 1000) {
    report.problems.push(`ItemSparse incomplete (${itemSparse?.size ?? 0} rows)`);
    return report;
  }

  const itemMeta = loaded.Item?.rows || new Map();
  const itemEffects = loaded.ItemEffect?.rows || new Map();
  const itemXEffects = loaded.ItemXItemEffect?.rows || new Map();
  const itemClasses = loaded.ItemClass?.rows || new Map();
  const itemSubClasses = loaded.ItemSubClass?.rows || new Map();
  const itemSets = loaded.ItemSet?.rows || new Map();
  const itemSetSpells = loaded.ItemSetSpell?.rows || new Map();
  const spellNames = loaded.SpellName?.rows || new Map();
  const spellsSparse = loaded.Spell?.rows || new Map();
  const spellReagents = loaded.SpellReagents?.rows || new Map();
  const spellEffects = loaded.SpellEffect?.rows || new Map();
  const enchants = loaded.SpellItemEnchantment?.rows || new Map();
  const skillLines = loaded.SkillLine?.rows || new Map();
  const skillLineAbilities = loaded.SkillLineAbility?.rows || new Map();
  const factions = loaded.Faction?.rows || new Map();
  const areas = loaded.AreaTable?.rows || new Map();
  const taxiNodes = loaded.TaxiNodes?.rows || new Map();
  const currencies = loaded.CurrencyTypes?.rows || new Map();

  // Map spellId -> { itemId, count } for CREATE_ITEM effects.
  const createdBySpell = new Map();
  for (const eff of spellEffects.values()) {
    if (eff.effect === SPELL_EFFECT_CREATE_ITEM && eff.itemType > 0 && eff.spellId > 0) {
      if (!createdBySpell.has(eff.spellId)) {
        const count = Math.max(1, Math.round((eff.basePoints || 0) + 1));
        createdBySpell.set(eff.spellId, { itemId: eff.itemType, count });
      }
    }
  }

  // Map spellId -> [[reagentItemId, count], ...]
  const reagentsBySpell = new Map();
  for (const sr of spellReagents.values()) {
    if (!sr.spellId) continue;
    const list = [];
    for (let i = 0; i < 8; i++) {
      const rid = sr.reagents?.[i] || 0;
      const cnt = sr.counts?.[i] || 0;
      if (rid > 0 && cnt > 0) list.push([rid, cnt]);
    }
    if (list.length) reagentsBySpell.set(sr.spellId, list);
  }

  // Map itemSetId -> [{ threshold, spellId }]
  const bonusesBySet = new Map();
  for (const ss of itemSetSpells.values()) {
    if (!ss.itemSetId || !ss.spellId) continue;
    const arr = bonusesBySet.get(ss.itemSetId) || [];
    arr.push({ threshold: ss.threshold, spellId: ss.spellId });
    bonusesBySet.set(ss.itemSetId, arr);
  }

  // Map classId -> className
  const classNames = new Map();
  for (const c of itemClasses.values()) classNames.set(c.classId, c.name);

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const tbl of ['items', 'item_effects', 'item_sets', 'item_classes', 'spells', 'enchants',
      'skill_lines', 'recipes', 'recipe_reagents', 'factions', 'areas', 'taxi_nodes', 'currencies', 'locked_ids']) {
      db.exec(`DELETE FROM ${tbl}`);
    }

    const insItem = db.prepare(`INSERT OR REPLACE INTO items (
      id, name, description, quality, item_level, req_level, sell_price, buy_price,
      stackable, max_count, bonding, inventory_type, class_id, subclass_id, item_set,
      delay_ms, start_quest_id, bag_family, container_slots, req_skill, req_skill_rank,
      min_faction_id, min_reputation, allowable_class, flags, stats
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

    let itemCount = 0;
    for (const r of itemSparse.values()) {
      const name = cleanName(r.name);
      if (!name) continue;
      const meta = itemMeta.get(r.id);
      const stats = [];
      for (let i = 0; i < 10; i++) {
        const st = r.statTypes?.[i];
        const sv = r.statValues?.[i];
        if (st !== undefined && st >= 0 && sv) stats.push([st, sv]);
      }
      insItem.run(
        r.id, name, r.description || null, r.quality ?? null, r.itemLevel ?? 0,
        r.reqLevel ?? 0, r.sellPrice ?? 0, r.buyPrice ?? 0, r.stackable ?? 1,
        r.maxCount ?? 0, r.bonding ?? 0, r.inventoryType ?? meta?.inventoryType ?? 0,
        meta?.classId ?? null, meta?.subclassId ?? null, r.itemSet ?? 0,
        r.delayMs ?? 0, r.startQuestId ?? 0, r.bagFamily ?? 0, r.containerSlots ?? 0,
        r.reqSkill ?? 0, r.reqSkillRank ?? 0, r.minFactionId ?? 0, r.minReputation ?? 0,
        r.allowableClass ?? -1, r.flags ? JSON.stringify(r.flags) : null,
        stats.length ? JSON.stringify(stats) : null,
      );
      itemCount++;
    }

    const insEff = db.prepare('INSERT OR REPLACE INTO item_effects (item_id, effect_id, trigger_type, spell_id, cooldown_ms) VALUES (?, ?, ?, ?, ?)');
    for (const x of itemXEffects.values()) {
      const eff = itemEffects.get(x.itemEffectId);
      if (x.itemId > 0 && eff && eff.spellId > 0) {
        insEff.run(x.itemId, eff.id, eff.triggerType ?? 0, eff.spellId, eff.cooldownMs ?? 0);
      }
    }

    const insClass = db.prepare('INSERT OR REPLACE INTO item_classes (class_id, subclass_id, class_name, subclass_name) VALUES (?, ?, ?, ?)');
    for (const sc of itemSubClasses.values()) {
      insClass.run(sc.classId, sc.subclassId, classNames.get(sc.classId) || '', sc.name || sc.verboseName || '');
    }

    const insSet = db.prepare('INSERT OR REPLACE INTO item_sets (id, name, items, bonuses) VALUES (?, ?, ?, ?)');
    for (const s of itemSets.values()) {
      if (!s.name) continue;
      const items = (s.itemIds || []).filter((id) => id > 0);
      const bonuses = (bonusesBySet.get(s.id) || []).sort((a, b) => a.threshold - b.threshold);
      insSet.run(s.id, s.name, JSON.stringify(items), JSON.stringify(bonuses));
    }

    const insSpell = db.prepare('INSERT OR REPLACE INTO spells (id, name, subtext, description) VALUES (?, ?, ?, ?)');
    for (const [id, sn] of spellNames) {
      if (!sn.name) continue;
      const sp = spellsSparse.get(id);
      insSpell.run(id, sn.name, sp?.subtext || null, sp?.description || null);
    }

    const insEnch = db.prepare('INSERT OR REPLACE INTO enchants (id, name, horde_name, effects) VALUES (?, ?, ?, ?)');
    for (const e of enchants.values()) {
      if (!e.name && !e.hordeName) continue;
      const effs = [];
      for (let i = 0; i < 3; i++) {
        if (e.effects?.[i]) effs.push({ type: e.effects[i], points: e.pointsMin?.[i] || 0, arg: e.args?.[i] || 0 });
      }
      insEnch.run(e.id, e.name || '', e.hordeName || null, effs.length ? JSON.stringify(effs) : null);
    }

    const insSkill = db.prepare('INSERT OR REPLACE INTO skill_lines (id, name, category_id) VALUES (?, ?, ?)');
    for (const sl of skillLines.values()) {
      if (sl.name) insSkill.run(sl.id, sl.name, sl.categoryId ?? 0);
    }

    // Crafting recipes: SkillLineAbility rows that either have reagents OR create an item.
    const insRecipe = db.prepare(`INSERT OR REPLACE INTO recipes (
      spell_id, skill_line_id, min_skill, yellow_skill, grey_skill, created_item_id, created_count, reagents
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const insReagent = db.prepare('INSERT OR REPLACE INTO recipe_reagents (item_id, spell_id, count) VALUES (?, ?, ?)');
    let recipeCount = 0;
    const seenRecipeSpells = new Set();
    for (const sla of skillLineAbilities.values()) {
      if (!sla.spellId || !sla.skillLineId || seenRecipeSpells.has(sla.spellId)) continue;
      const slName = skillLines.get(sla.skillLineId)?.name || '';
      if (/\[DNT\]/i.test(slName)) continue;
      const reagents = reagentsBySpell.get(sla.spellId);
      const created = createdBySpell.get(sla.spellId);
      if (!reagents && !created) continue;
      seenRecipeSpells.add(sla.spellId);
      insRecipe.run(
        sla.spellId, sla.skillLineId, sla.minSkill ?? 0, sla.yellowSkill ?? 0, sla.greySkill ?? 0,
        created?.itemId ?? 0, created?.count ?? 0, reagents ? JSON.stringify(reagents) : null,
      );
      if (reagents) {
        for (const [rid, cnt] of reagents) insReagent.run(rid, sla.spellId, cnt);
      }
      recipeCount++;
    }

    const insFaction = db.prepare('INSERT OR REPLACE INTO factions (id, name, parent_id) VALUES (?, ?, ?)');
    for (const f of factions.values()) {
      if (f.name) insFaction.run(f.id, f.name, f.parentFactionId ?? 0);
    }

    const insArea = db.prepare('INSERT OR REPLACE INTO areas (id, name, parent_id, continent_id, exploration_level) VALUES (?, ?, ?, ?, ?)');
    for (const a of areas.values()) {
      if (a.name) insArea.run(a.id, a.name, a.parentAreaId ?? 0, a.continentId ?? 0, a.explorationLevel ?? 0);
    }

    const insTaxi = db.prepare('INSERT OR REPLACE INTO taxi_nodes (id, name, continent_id) VALUES (?, ?, ?)');
    for (const tn of taxiNodes.values()) {
      if (tn.name) insTaxi.run(tn.id, tn.name, tn.continentId ?? 0);
    }

    const insCurr = db.prepare('INSERT OR REPLACE INTO currencies (id, name, description, max_qty) VALUES (?, ?, ?, ?)');
    for (const cur of currencies.values()) {
      if (cur.name) insCurr.run(cur.id, cur.name, cur.description || null, cur.maxQty ?? 0);
    }

    const insLocked = db.prepare('INSERT OR IGNORE INTO locked_ids (table_name, id) VALUES (?, ?)');
    for (const [name, res] of Object.entries(loaded)) {
      for (const id of res.lockedIds || []) insLocked.run(name, id);
    }

    const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
    setMeta.run('version', String(GAME_DB_VERSION));
    setMeta.run('casc_stamp', cascStamp(wowDir, effectiveLocale));
    setMeta.run('build', String(install.build));
    setMeta.run('locale', effectiveLocale);
    setMeta.run('casc_updated_at', String(Date.now()));
    setMeta.run('casc_counts', JSON.stringify({
      items: itemCount, spells: spellNames.size, recipes: recipeCount,
      enchants: enchants.size, factions: factions.size, areas: areas.size,
    }));

    db.exec('COMMIT');
    report.ok = true;
    report.counts = { items: itemCount, spells: spellNames.size, recipes: recipeCount, enchants: enchants.size, factions: factions.size, areas: areas.size };
    log(`game-db: indexed CASC build ${install.build} (${effectiveLocale}) — ${itemCount} items, ${recipeCount} recipes, ${spellNames.size} spells`);
  } catch (e) {
    db.exec('ROLLBACK');
    report.problems.push(e.message);
  }
  return report;
}

// --- Read-only query handle --------------------------------------------------------------------

const parseJson = (s, fallback = null) => {
  if (!s) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
};

function formatItemRow(r, classLookup) {
  if (!r) return null;
  const inv = INVENTORY_TYPE_SLOTS[r.inventory_type];
  const rawStats = parseJson(r.stats, []);
  const stats = {};
  for (const [st, sv] of rawStats) {
    const k = STAT_NAMES[st] || `STAT_${st}`;
    stats[k] = sv;
  }
  const typeInfo = r.class_id != null ? classLookup?.(r.class_id, r.subclass_id ?? 0) : null;
  return {
    itemId: r.id,
    name: r.name,
    description: r.description || undefined,
    quality: QUALITY_NAMES[r.quality] ?? r.quality,
    itemLevel: r.item_level || undefined,
    reqLevel: r.req_level > 1 ? r.req_level : undefined,
    sellPrice: r.sell_price || 0,
    buyPrice: r.buy_price || 0,
    stackable: r.stackable || 1,
    maxCount: r.max_count || 0,
    bonding: BONDING_NAMES[r.bonding] || 'none',
    equipSlot: inv?.equipSlot || undefined,
    slots: inv?.slots?.length ? inv.slots : undefined,
    classId: r.class_id,
    subclassId: r.subclass_id,
    type: typeInfo?.subclass_name || typeInfo?.class_name || undefined,
    itemSet: r.item_set || undefined,
    weaponSpeed: r.delay_ms > 0 ? Math.round(r.delay_ms / 100) / 10 : undefined,
    startQuestId: r.start_quest_id || undefined,
    containerSlots: r.container_slots || undefined,
    reqSkill: r.req_skill || undefined,
    reqSkillRank: r.req_skill_rank || undefined,
    minFactionId: r.min_faction_id || undefined,
    minReputation: r.min_reputation || undefined,
    allowableClass: r.allowable_class,
    stats: Object.keys(stats).length ? stats : undefined,
  };
}

function formatQuestRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    reqLevel: r.req_level || 0,
    questLevel: r.quest_level || 0,
    reqRaces: r.req_races || 0,
    reqClasses: r.req_classes || 0,
    zoneOrSort: r.zone_or_sort || 0,
    objectivesText: parseJson(r.objectives_text, []),
    startedBy: parseJson(r.started_by, null),
    finishedBy: parseJson(r.finished_by, null),
    objectives: parseJson(r.objectives, null),
    sourceItemId: r.source_item_id || 0,
    reqSourceItems: parseJson(r.req_source_items, []),
    preQuestGroup: parseJson(r.pre_quest_group, []),
    preQuestSingle: parseJson(r.pre_quest_single, []),
    childQuests: parseJson(r.child_quests, []),
    inGroupWith: parseJson(r.in_group_with, []),
    exclusiveTo: parseJson(r.exclusive_to, []),
    nextQuestInChain: r.next_quest_in_chain || 0,
    parentQuest: r.parent_quest || 0,
    reqSkill: parseJson(r.req_skill, null),
    reqMinRep: parseJson(r.req_min_rep, null),
    reqMaxRep: parseJson(r.req_max_rep, null),
    questFlags: r.quest_flags || 0,
    specialFlags: r.special_flags || 0,
    repReward: parseJson(r.rep_reward, []),
    breadcrumbFor: r.breadcrumb_for || 0,
    breadcrumbs: parseJson(r.breadcrumbs, []),
    reqSpell: r.req_spell || 0,
    reqMaxLevel: r.req_max_level || 0,
    availUntilCompleted: r.avail_until_completed || 0,
    availStartingWith: r.avail_starting_with || 0,
    disabledByQuest: r.disabled_by_quest || 0,
    xp: r.xp || 0,
  };
}

function formatNpcRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    subName: r.sub_name || undefined,
    minLevel: r.min_level || 0,
    maxLevel: r.max_level || 0,
    rank: r.rank || 0,
    zoneId: r.zone_id || 0,
    friendly: r.friendly || null,
    npcFlags: r.npc_flags || 0,
    spawns: parseJson(r.spawns, null),
    questStarts: parseJson(r.quest_starts, []),
    questEnds: parseJson(r.quest_ends, []),
  };
}

export function openGameDb(fileOrDataDir) {
  const file = fileOrDataDir?.endsWith('.sqlite') ? fileOrDataDir : gameDbFile(fileOrDataDir);
  if (!file || !fs.existsSync(file)) return null;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    return null;
  }

  const metaStmt = db.prepare('SELECT key, value FROM meta');
  const itemById = db.prepare('SELECT * FROM items WHERE id = ?');
  const itemsByName = db.prepare('SELECT * FROM items WHERE name LIKE ? COLLATE NOCASE ORDER BY length(name), id LIMIT ?');
  const itemClassStmt = db.prepare('SELECT class_name, subclass_name FROM item_classes WHERE class_id = ? AND subclass_id = ?');
  const itemEffectsStmt = db.prepare(`
    SELECT e.effect_id, e.trigger_type, e.spell_id, e.cooldown_ms, s.name AS spell_name, s.description AS spell_desc
    FROM item_effects e LEFT JOIN spells s ON s.id = e.spell_id
    WHERE e.item_id = ?
  `);
  const itemSetStmt = db.prepare('SELECT * FROM item_sets WHERE id = ?');
  const spellById = db.prepare('SELECT * FROM spells WHERE id = ?');
  const enchantById = db.prepare('SELECT * FROM enchants WHERE id = ?');
  const skillLineById = db.prepare('SELECT * FROM skill_lines WHERE id = ?');
  const skillLinesAll = db.prepare('SELECT * FROM skill_lines');
  const recipeBySpell = db.prepare(`
    SELECT r.*, s.name AS spell_name, sl.name AS skill_name, ci.name AS created_item_name
    FROM recipes r
    LEFT JOIN spells s ON s.id = r.spell_id
    LEFT JOIN skill_lines sl ON sl.id = r.skill_line_id
    LEFT JOIN items ci ON ci.id = r.created_item_id
    WHERE r.spell_id = ?
  `);
  const recipesForReagent = db.prepare(`
    SELECT rr.count AS reagent_count, r.*, s.name AS spell_name, sl.name AS skill_name, ci.name AS created_item_name
    FROM recipe_reagents rr
    JOIN recipes r ON r.spell_id = rr.spell_id
    LEFT JOIN spells s ON s.id = r.spell_id
    LEFT JOIN skill_lines sl ON sl.id = r.skill_line_id
    LEFT JOIN items ci ON ci.id = r.created_item_id
    WHERE rr.item_id = ?
  `);
  const recipesBySkill = db.prepare(`
    SELECT r.*, s.name AS spell_name, sl.name AS skill_name, ci.name AS created_item_name
    FROM recipes r
    LEFT JOIN spells s ON s.id = r.spell_id
    LEFT JOIN skill_lines sl ON sl.id = r.skill_line_id
    LEFT JOIN items ci ON ci.id = r.created_item_id
    WHERE r.skill_line_id = ?
    ORDER BY r.min_skill, r.spell_id
  `);
  const factionById = db.prepare('SELECT * FROM factions WHERE id = ?');
  const areaById = db.prepare('SELECT * FROM areas WHERE id = ?');
  const taxiById = db.prepare('SELECT * FROM taxi_nodes WHERE id = ?');
  const currencyById = db.prepare('SELECT * FROM currencies WHERE id = ?');
  const lockedStmt = db.prepare('SELECT 1 FROM locked_ids WHERE table_name = ? AND id = ?');
  const allItemNamesStmt = db.prepare('SELECT id, name FROM items');

  // Quest / NPC / source / notes statements
  const questById = db.prepare('SELECT * FROM quests WHERE id = ?');
  const questsByName = db.prepare('SELECT * FROM quests WHERE name LIKE ? COLLATE NOCASE ORDER BY length(name), id LIMIT ?');
  const questEdgesFrom = db.prepare('SELECT to_quest_id, kind FROM quest_edges WHERE from_quest_id = ?');
  const questEdgesTo = db.prepare('SELECT from_quest_id, kind FROM quest_edges WHERE to_quest_id = ?');
  const questsForItem = db.prepare(`
    SELECT iq.quest_id, iq.relation, q.name AS quest_name, q.quest_level, q.req_races, q.req_classes
    FROM item_quests iq LEFT JOIN quests q ON q.id = iq.quest_id
    WHERE iq.item_id = ?
  `);
  const itemsForQuest = db.prepare(`
    SELECT iq.item_id, iq.relation, i.name AS item_name, i.quality
    FROM item_quests iq LEFT JOIN items i ON i.id = iq.item_id
    WHERE iq.quest_id = ?
  `);
  const itemSourcesById = db.prepare('SELECT * FROM item_sources WHERE item_id = ?');
  const npcById = db.prepare('SELECT * FROM npcs WHERE id = ?');
  const npcsByName = db.prepare('SELECT * FROM npcs WHERE name LIKE ? COLLATE NOCASE ORDER BY length(name), id LIMIT ?');
  const questNoteById = db.prepare('SELECT * FROM quest_notes WHERE quest_id = ?');

  const classCache = new Map();
  const classLookup = (cid, scid) => {
    const k = `${cid}:${scid}`;
    if (!classCache.has(k)) classCache.set(k, itemClassStmt.get(cid, scid) || null);
    return classCache.get(k);
  };

  return {
    file,
    meta() {
      const out = {};
      for (const r of metaStmt.all()) out[r.key] = r.value;
      return out;
    },
    getItem(id) {
      return formatItemRow(itemById.get(Number(id)), classLookup);
    },
    findItems(query, limit = 15) {
      const q = String(query || '').trim();
      if (!q) return [];
      return itemsByName.all(`%${q}%`, limit).map((r) => formatItemRow(r, classLookup));
    },
    getItemEffects(itemId) {
      return itemEffectsStmt.all(Number(itemId)).map((r) => ({
        effectId: r.effect_id,
        trigger: TRIGGER_NAMES[r.trigger_type] || `trigger_${r.trigger_type}`,
        spellId: r.spell_id,
        spellName: r.spell_name || undefined,
        description: r.spell_desc || undefined,
        cooldownSec: r.cooldown_ms > 0 ? Math.round(r.cooldown_ms / 1000) : undefined,
      }));
    },
    getItemSet(setId) {
      const r = itemSetStmt.get(Number(setId));
      if (!r) return null;
      return { id: r.id, name: r.name, items: parseJson(r.items, []), bonuses: parseJson(r.bonuses, []) };
    },
    getSpell(id) {
      const r = spellById.get(Number(id));
      return r ? { id: r.id, name: r.name, subtext: r.subtext || undefined, description: r.description || undefined } : null;
    },
    getEnchant(id) {
      const r = enchantById.get(Number(id));
      if (!r) return null;
      const effects = parseJson(r.effects, []);
      const formatLabel = (s) => (s ? s.replace(/\$k([1-3])/g, (_, idx) => String(effects[Number(idx) - 1]?.points ?? '')) : '');
      return {
        id: r.id,
        name: formatLabel(r.name),
        hordeName: r.horde_name ? formatLabel(r.horde_name) : undefined,
        effects,
      };
    },
    getSkillLine(id) {
      return skillLineById.get(Number(id)) || null;
    },
    getSkillLines() {
      return skillLinesAll.all();
    },
    getRecipe(spellId) {
      const r = recipeBySpell.get(Number(spellId));
      if (!r) return null;
      return {
        spellId: r.spell_id, name: r.spell_name || undefined, skillLineId: r.skill_line_id,
        skillName: r.skill_name || undefined, minSkill: r.min_skill, yellowSkill: r.yellow_skill,
        greySkill: r.grey_skill, createdItemId: r.created_item_id || undefined,
        createdItemName: r.created_item_name || undefined, createdCount: r.created_count || 1,
        reagents: parseJson(r.reagents, []),
      };
    },
    getRecipesForReagent(itemId) {
      return recipesForReagent.all(Number(itemId)).map((r) => ({
        spellId: r.spell_id, name: r.spell_name || undefined, skillLineId: r.skill_line_id,
        skillName: r.skill_name || undefined, minSkill: r.min_skill, yellowSkill: r.yellow_skill,
        greySkill: r.grey_skill, reagentCount: r.reagent_count,
        createdItemId: r.created_item_id || undefined, createdItemName: r.created_item_name || undefined,
        reagents: parseJson(r.reagents, []),
      }));
    },
    getRecipesBySkill(skillLineId) {
      return recipesBySkill.all(Number(skillLineId)).map((r) => ({
        spellId: r.spell_id, name: r.spell_name || undefined, skillLineId: r.skill_line_id,
        skillName: r.skill_name || undefined, minSkill: r.min_skill, yellowSkill: r.yellow_skill,
        greySkill: r.grey_skill, createdItemId: r.created_item_id || undefined,
        createdItemName: r.created_item_name || undefined, createdCount: r.created_count || 1,
        reagents: parseJson(r.reagents, []),
      }));
    },
    getFaction(id) { return factionById.get(Number(id)) || null; },
    getArea(id) { return areaById.get(Number(id)) || null; },
    getTaxiNode(id) { return taxiById.get(Number(id)) || null; },
    getCurrency(id) { return currencyById.get(Number(id)) || null; },
    isLocked(tableName, id) { return Boolean(lockedStmt.get(tableName, Number(id))); },
    getAllItemNames() {
      const out = {};
      for (const r of allItemNamesStmt.all()) out[r.id] = r.name;
      return out;
    },
    getQuest(id) { return formatQuestRow(questById.get(Number(id))); },
    findQuests(query, limit = 15) {
      const q = String(query || '').trim();
      if (!q) return [];
      return questsByName.all(`%${q}%`, limit).map(formatQuestRow);
    },
    getQuestEdgesFrom(questId) { return questEdgesFrom.all(Number(questId)); },
    getQuestEdgesTo(questId) { return questEdgesTo.all(Number(questId)); },
    getQuestsForItem(itemId) { return questsForItem.all(Number(itemId)); },
    getItemsForQuest(questId) { return itemsForQuest.all(Number(questId)); },
    getItemSources(itemId) {
      const r = itemSourcesById.get(Number(itemId));
      if (!r) return null;
      return {
        itemId: r.item_id,
        npcDrops: parseJson(r.npc_drops, []),
        objectDrops: parseJson(r.object_drops, []),
        itemDrops: parseJson(r.item_drops, []),
        vendors: parseJson(r.vendors, []),
        teachesSpell: r.teaches_spell || undefined,
      };
    },
    getNpc(id) { return formatNpcRow(npcById.get(Number(id))); },
    findNpcs(query, limit = 15) {
      const q = String(query || '').trim();
      if (!q) return [];
      return npcsByName.all(`%${q}%`, limit).map(formatNpcRow);
    },
    getQuestNote(questId) {
      const r = questNoteById.get(Number(questId));
      return r ? { questId: r.quest_id, escort: r.escort || undefined, bossOrder: r.boss_order || undefined, note: r.note } : null;
    },
    close() { try { db.close(); } catch { /* already closed */ } },
  };
}

// Cached id -> name map from game-data.sqlite for ah-store.js, invalidated only
// when the sqlite file's mtime/size changes.
let namesCache = { file: '', stamp: '', names: null };
export function readGameDbItemNames(dataDir) {
  if (!dataDir) return null;
  const file = gameDbFile(dataDir);
  let stamp = '';
  try {
    const s = fs.statSync(file);
    stamp = `${Math.round(s.mtimeMs)}-${s.size}`;
  } catch {
    return null;
  }
  if (namesCache.file === file && namesCache.stamp === stamp) return namesCache.names;
  const db = openGameDb(file);
  if (!db) return null;
  try {
    const names = db.getAllItemNames();
    const out = Object.keys(names).length ? names : null;
    namesCache = { file, stamp, names: out };
    return out;
  } finally {
    db.close();
  }
}

// Cheap, cached check used by beacon.js (every 3 s) to drive `sig/db-ready.wav`:
// true iff `game-data.sqlite` exists and its indexed build matches the newest
// CASC build configuration on disk (so a WoW patch flips it false immediately
// until re-indexing completes).
let readyCache = { key: '', ready: false };
export function isGameDbReadyForInstall(wowDir, dataDir) {
  if (!wowDir || !dataDir) return false;
  const file = gameDbFile(dataDir);
  let dbStamp;
  try {
    const s = fs.statSync(file);
    dbStamp = `${Math.round(s.mtimeMs)}-${s.size}`;
  } catch {
    return false;
  }
  const gDir = gameDataDir(wowDir);
  if (!gDir) return false;
  const cfgStamp = cacheStamp(gDir);
  const key = `${file}|${dbStamp}|${gDir}|${cfgStamp}`;
  if (readyCache.key === key) return readyCache.ready;

  let ready = false;
  const db = openGameDb(file);
  if (db) {
    try {
      const dbBuild = Number(db.meta().build) || 0;
      const newestBuild = buildConfigs(gDir)[0]?.build || 0;
      ready = dbBuild > 0 && newestBuild > 0 && dbBuild === newestBuild;
    } finally {
      db.close();
    }
  }
  readyCache = { key, ready };
  return ready;
}

// Opens (creating if needed) a writable SQLite handle for background indexing.
export function openWritableGameDb(dataDir) {
  const file = gameDbFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  initSchema(db);
  return db;
}

export function getMeta(db, key) {
  try {
    return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
  } catch {
    return null;
  }
}

// Rebuilds whichever layers (CASC DB2, QuestieDB, curated quest notes) are stale.
export function refreshGameDb({
  wowDir, dataDir, locale = null, force = false, log = () => {},
  ingestQuests = null, ingestNotes = null,
} = {}) {
  const db = openWritableGameDb(dataDir);
  const results = { casc: null, quests: null, notes: null };
  try {
    if (wowDir) {
      const wantCasc = cascStamp(wowDir, locale);
      if (force || getMeta(db, 'casc_stamp') !== wantCasc) {
        results.casc = ingestCascIntoDb(db, { wowDir, locale, log });
      }
    }
    if (typeof ingestQuests === 'function') {
      results.quests = ingestQuests(db, { wowDir, force, log });
    }
    if (typeof ingestNotes === 'function') {
      results.notes = ingestNotes(db, { force, log });
    }
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
  return results;
}

export function startGameDbRefresh({
  wowDir, dataDir, locale = null, log = () => {}, isBusy = () => false,
  ingestQuests = null, ingestNotes = null,
  firstMs = 4_000, everyMs = 10 * 60 * 1000,
} = {}) {
  let said = '';
  const say = (m) => { if (m !== said) { said = m; log(m); } };
  const refresh = () => {
    if (isBusy()) return null;
    try {
      return refreshGameDb({ wowDir, dataDir, locale, log: say, ingestQuests, ingestNotes });
    } catch (e) {
      say(`game-db: ${e.message}`);
      return null;
    }
  };
  const first = setTimeout(refresh, firstMs);
  const timer = setInterval(refresh, everyMs);
  first.unref?.();
  timer.unref?.();
  return { refresh, stop: () => { clearTimeout(first); clearInterval(timer); } };
}
