// CASC DB2 + Hotfix ingestion layer for `game-data.sqlite`.
//
// Reads all active DB2 tables from the player's local CASC archives and merges
// DBCache.bin hotfix rows. Hardened against partial reads and schema drift:
//   - If ItemSparse fails or falls below the sanity floor, existing data is kept.
//   - If a secondary table fails (e.g., layoutHash changed in a patch), its prior
//     rows are preserved rather than wiped, and every problem is logged loudly.
import fs from 'node:fs';

import { cacheStamp, gameDataDir, openInstall } from './casc.js';
import { cacheFile, candidateKeys, merge, readHotfixCache } from './hotfix.js';
import { decodeInlineRow, decodeRow, readTable } from './wdc5.js';
import { DB2_TABLES, SPELL_EFFECT_CREATE_ITEM } from './db2-schemas.js';
import { cleanName } from './item-names.js';

export const GAME_DB_VERSION = 2;
const MIN_ITEM_ROWS = 5_000;

function loadDb2Table(install, hotEntries, name, def) {
  const discovered = [];
  for (const p of def.names || []) {
    for (const id of install.discover(p)) if (!discovered.includes(id)) discovered.push(id);
  }
  const candidates = [...new Set([...discovered, def.fileDataId])];
  let table = null;
  const errors = [];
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
  if (!table) return { ok: false, rows: new Map(), lockedIds: [], error: errors.join('; ') };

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
    ok: true,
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

export function ingestCascIntoDb(db, { wowDir, locale = null, log = () => {}, minItems = MIN_ITEM_ROWS } = {}) {
  const report = { ok: false, complete: false, build: 0, locale: locale || 'enUS', tables: {}, problems: [] };
  const dataDir = gameDataDir(wowDir);
  if (!dataDir) {
    report.problems.push('no game data folder found');
    log(`game-db: skipped CASC index (${report.problems[0]})`);
    return report;
  }

  const hot = cacheFile(wowDir, locale || 'enUS');
  const effectiveLocale = locale || hot?.locale || 'enUS';
  report.locale = effectiveLocale;
  const hotRead = hot ? readHotfixCache(hot.file) : { entries: [], build: 0, error: null };
  if (hotRead.error) report.problems.push(`hotfix cache: ${hotRead.error}`);
  const keys = candidateKeys(hotRead.entries);

  const install = openInstall(dataDir, { keys, locale: effectiveLocale, wowDir, preferredBuild: hotRead.build });
  if (install.error) {
    report.problems.push(install.error);
    log(`game-db: CASC open failed (${install.error})`);
    return report;
  }
  report.build = install.build;

  const loaded = {};
  for (const [name, def] of Object.entries(DB2_TABLES)) {
    const res = loadDb2Table(install, hotRead.entries, name, def);
    loaded[name] = res;
    if (!res.ok) {
      report.problems.push(`${name}: ${res.error}`);
    } else {
      report.tables[name] = res.stats;
      if (res.stats.decodeErrors > 0) report.problems.push(`${name}: ${res.stats.decodeErrors} row decode error(s)`);
      if (res.stats.hotErrors > 0) report.problems.push(`${name}: ${res.stats.hotErrors} hotfix decode error(s)`);
    }
  }

  const itemSparse = loaded.ItemSparse?.rows;
  if (!loaded.ItemSparse?.ok || !itemSparse || itemSparse.size < minItems) {
    report.problems.push(`ItemSparse incomplete (${itemSparse?.size ?? 0} rows, need >= ${minItems})`);
    log(`game-db: keeping existing index (${report.problems.join('; ')})`);
    return report;
  }

  // Required core tables: if any of these failed, do not advertise `build` as ready.
  const coreOk = loaded.ItemSparse.ok && loaded.Item?.ok && loaded.SpellName?.ok && loaded.SpellItemEnchantment?.ok;
  const recipesOk = loaded.SkillLine?.ok && loaded.SkillLineAbility?.ok && loaded.SpellReagents?.ok && loaded.SpellEffect?.ok;

  const itemMeta = loaded.Item?.rows || new Map();
  const itemEffects = loaded.ItemEffect?.rows || new Map();
  const itemXEffects = loaded.ItemXItemEffect?.rows || new Map();
  const itemClasses = loaded.ItemClass?.rows || new Map();
  const itemSubClasses = loaded.ItemSubClass?.rows || new Map();
  const spellNames = loaded.SpellName?.rows || new Map();
  const spellsSparse = loaded.Spell?.rows || new Map();
  const spellReagents = loaded.SpellReagents?.rows || new Map();
  const spellEffects = loaded.SpellEffect?.rows || new Map();
  const enchants = loaded.SpellItemEnchantment?.rows || new Map();
  const skillLines = loaded.SkillLine?.rows || new Map();
  const skillLineAbilities = loaded.SkillLineAbility?.rows || new Map();
  const factions = loaded.Faction?.rows || new Map();
  const areas = loaded.AreaTable?.rows || new Map();

  // Map spellId -> { itemId, count } for CREATE_ITEM effects.
  // In WoW Classic/Forever SpellEffect, BasePoints is N-1 (plus DieSides=1),
  // so 0 means 1 crafted item.
  const createdBySpell = new Map();
  for (const eff of spellEffects.values()) {
    if (eff.effect === SPELL_EFFECT_CREATE_ITEM && eff.itemType > 0 && eff.spellId > 0) {
      if (!createdBySpell.has(eff.spellId)) {
        const count = Math.max(1, Math.round((eff.basePoints || 0) + 1));
        createdBySpell.set(eff.spellId, { itemId: eff.itemType, count });
      }
    }
  }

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

  const classNames = new Map();
  for (const c of itemClasses.values()) classNames.set(c.classId, c.name);

  db.exec('BEGIN IMMEDIATE');
  try {
    // Only clear and rewrite each table whose source DB2(s) loaded cleanly,
    // so a layoutHash break on one secondary table never wipes prior good rows.
    db.exec('DELETE FROM items');
    const insItem = db.prepare(`INSERT OR REPLACE INTO items (
      id, name, description, quality, item_level, req_level, sell_price, buy_price,
      stackable, max_count, bonding, inventory_type, class_id, subclass_id, item_set,
      delay_ms, start_quest_id, bag_family, container_slots, req_skill, req_skill_rank,
      min_faction_id, min_reputation, allowable_class, stats
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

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
        r.allowableClass ?? -1, stats.length ? JSON.stringify(stats) : null,
      );
      itemCount++;
    }

    if (loaded.ItemEffect?.ok && loaded.ItemXItemEffect?.ok) {
      db.exec('DELETE FROM item_effects');
      const insEff = db.prepare('INSERT OR REPLACE INTO item_effects (item_id, effect_id, trigger_type, spell_id, cooldown_ms) VALUES (?, ?, ?, ?, ?)');
      for (const x of itemXEffects.values()) {
        const eff = itemEffects.get(x.itemEffectId);
        if (x.itemId > 0 && eff && eff.spellId > 0) {
          insEff.run(x.itemId, eff.id, eff.triggerType ?? 0, eff.spellId, eff.cooldownMs ?? 0);
        }
      }
    }

    if (loaded.ItemClass?.ok && loaded.ItemSubClass?.ok) {
      db.exec('DELETE FROM item_classes');
      const insClass = db.prepare('INSERT OR REPLACE INTO item_classes (class_id, subclass_id, class_name, subclass_name) VALUES (?, ?, ?, ?)');
      for (const sc of itemSubClasses.values()) {
        insClass.run(sc.classId, sc.subclassId, classNames.get(sc.classId) || '', sc.name || sc.verboseName || '');
      }
    }

    if (loaded.SpellName?.ok) {
      db.exec('DELETE FROM spells');
      const insSpell = db.prepare('INSERT OR REPLACE INTO spells (id, name, subtext, description) VALUES (?, ?, ?, ?)');
      for (const [id, sn] of spellNames) {
        if (!sn.name) continue;
        const sp = spellsSparse.get(id);
        insSpell.run(id, sn.name, sp?.subtext || null, sp?.description || null);
      }
    }

    if (loaded.SpellItemEnchantment?.ok) {
      db.exec('DELETE FROM enchants');
      const insEnch = db.prepare('INSERT OR REPLACE INTO enchants (id, name, horde_name, effects) VALUES (?, ?, ?, ?)');
      for (const e of enchants.values()) {
        if (!e.name && !e.hordeName) continue;
        const effs = [];
        for (let i = 0; i < 3; i++) {
          if (e.effects?.[i]) effs.push({ type: e.effects[i], points: e.pointsMin?.[i] || 0, arg: e.args?.[i] || 0 });
        }
        insEnch.run(e.id, e.name || '', e.hordeName || null, effs.length ? JSON.stringify(effs) : null);
      }
    }

    if (loaded.SkillLine?.ok) {
      db.exec('DELETE FROM skill_lines');
      const insSkill = db.prepare('INSERT OR REPLACE INTO skill_lines (id, name, category_id) VALUES (?, ?, ?)');
      for (const sl of skillLines.values()) {
        if (sl.name) insSkill.run(sl.id, sl.name, sl.categoryId ?? 0);
      }
    }

    let recipeCount = 0;
    if (recipesOk) {
      db.exec('DELETE FROM recipes');
      db.exec('DELETE FROM recipe_reagents');
      const insRecipe = db.prepare(`INSERT OR REPLACE INTO recipes (
        spell_id, skill_line_id, min_skill, yellow_skill, grey_skill, created_item_id, created_count, reagents
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      const insReagent = db.prepare('INSERT OR REPLACE INTO recipe_reagents (item_id, spell_id, count) VALUES (?, ?, ?)');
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
    }

    if (loaded.Faction?.ok) {
      db.exec('DELETE FROM factions');
      const insFaction = db.prepare('INSERT OR REPLACE INTO factions (id, name, parent_id) VALUES (?, ?, ?)');
      for (const f of factions.values()) {
        if (f.name) insFaction.run(f.id, f.name, f.parentFactionId ?? 0);
      }
    }

    if (loaded.AreaTable?.ok) {
      db.exec('DELETE FROM areas');
      const insArea = db.prepare('INSERT OR REPLACE INTO areas (id, name, parent_id, continent_id, exploration_level) VALUES (?, ?, ?, ?, ?)');
      for (const a of areas.values()) {
        if (a.name) insArea.run(a.id, a.name, a.parentAreaId ?? 0, a.continentId ?? 0, a.explorationLevel ?? 0);
      }
    }

    db.exec('DELETE FROM locked_ids');
    const insLocked = db.prepare('INSERT OR IGNORE INTO locked_ids (table_name, id) VALUES (?, ?)');
    for (const [name, res] of Object.entries(loaded)) {
      for (const id of res.lockedIds || []) insLocked.run(name, id);
    }

    const complete = coreOk && recipesOk && report.problems.length === 0;
    const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
    setMeta.run('version', String(GAME_DB_VERSION));
    setMeta.run('casc_stamp', cascStamp(wowDir, effectiveLocale));
    setMeta.run('casc_complete', complete ? '1' : '0');
    // Only advertise `build` (which enables Wire v3 & `sig/db-ready.wav`) when core tables loaded cleanly.
    if (coreOk) setMeta.run('build', String(install.build));
    else db.prepare('DELETE FROM meta WHERE key = ?').run('build');
    setMeta.run('locale', effectiveLocale);
    setMeta.run('casc_updated_at', String(Date.now()));
    setMeta.run('casc_counts', JSON.stringify({
      items: itemCount, spells: spellNames.size, recipes: recipeCount,
      enchants: enchants.size, factions: factions.size, areas: areas.size,
    }));

    db.exec('COMMIT');
    report.ok = coreOk;
    report.complete = complete;
    report.counts = { items: itemCount, spells: spellNames.size, recipes: recipeCount, enchants: enchants.size, factions: factions.size, areas: areas.size };
    const warn = report.problems.length ? ` (warnings: ${report.problems.join('; ')})` : '';
    log(`game-db: indexed CASC build ${install.build} (${effectiveLocale}) — ${itemCount} items, ${recipeCount} recipes, ${spellNames.size} spells${warn}`);
  } catch (e) {
    db.exec('ROLLBACK');
    report.problems.push(e.message);
    log(`game-db: CASC write failed (${e.message})`);
  }
  return report;
}
