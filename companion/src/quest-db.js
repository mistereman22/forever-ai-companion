// Relational quest/NPC/item-source importer for `game-data.sqlite`.
//
// Reads baked QuestieDB addons (`Interface\AddOns\QuestieDB\QuestieDB_Forever.toc`
// or `QuestieDB.toc`) directly via base64 + CBOR (`cbor.js`) with zero Lua
// runtime needed, plus QuestieDB's QuestXP tables and curated `quest-notes.json`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { decodeCbor } from './cbor.js';

export const QUEST_NOTES_FILE = 'quest-notes.json';

const toStr = (v) => {
  if (typeof v === 'string') return v;
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  return '';
};

const toStrArray = (v) => (Array.isArray(v) ? v.map(toStr).filter(Boolean) : []);

const toIntArray = (v) => (Array.isArray(v)
  ? v.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n !== 0)
  : []);

// Reads a 1-based Lua table slot from a CBOR-decoded value whether it was
// encoded as a 0-indexed CBOR array or a 1-based CBOR map (sparse Lua table).
export function luaField(container, oneBasedIndex) {
  if (!container || typeof container !== 'object') return undefined;
  if (Array.isArray(container)) return container[oneBasedIndex - 1];
  return container[oneBasedIndex];
}

function getDbMeta(db, key) {
  try {
    return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
  } catch {
    return null;
  }
}

// Locate baked QuestieDB TOC inside the WoW install's AddOns folder.
export function findQuestieDbToc(wowDir) {
  if (!wowDir) return null;
  const dir = path.join(wowDir, 'Interface', 'AddOns', 'QuestieDB');
  for (const name of ['QuestieDB_Forever.toc', 'QuestieDB_Classic.toc', 'QuestieDB.toc']) {
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch { /* next */ }
  }
  return null;
}

function questXpFiles(tocPath) {
  const dir = path.dirname(tocPath);
  const supportRoot = path.join(dir, 'support');
  const candidates = [];
  for (const flavor of ['Forever', 'Classic', 'Era']) {
    const base = path.join(supportRoot, flavor, 'QuestXP');
    for (const file of ['xpDB-classic.lua', 'xpDB-traces.lua']) {
      const full = path.join(base, file);
      try {
        if (fs.statSync(full).isFile()) candidates.push(full);
      } catch { /* next */ }
    }
    if (candidates.length) break;
  }
  return candidates;
}

export function questieStamp(wowDir) {
  const toc = findQuestieDbToc(wowDir);
  if (!toc) return null;
  try {
    const s = fs.statSync(toc);
    const parts = [`${toc}|${Math.round(s.mtimeMs)}-${s.size}`];
    for (const xpFile of questXpFiles(toc)) {
      try {
        const xs = fs.statSync(xpFile);
        parts.push(`${path.basename(xpFile)}:${Math.round(xs.mtimeMs)}-${xs.size}`);
      } catch { /* ignore */ }
    }
    return parts.join('|');
  } catch {
    return null;
  }
}

// Reads QuestieDB's Lua QuestXP files (`[questId] = {level, xp}`), ignoring Lua comments.
function loadQuestXp(tocPath) {
  const xp = new Map();
  for (const full of questXpFiles(tocPath)) {
    let text;
    try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/--.*$/, '');
      for (const m of line.matchAll(/\[(\d+)\]\s*=\s*\{\s*-?\d+\s*,\s*(\d+)\s*\}/g)) {
        xp.set(Number(m[1]), Number(m[2]));
      }
    }
  }
  return xp;
}

// Parses a baked QuestieDB TOC file into structured quest, item, and npc maps.
export function parseQuestieBakedToc(tocPath) {
  const text = fs.readFileSync(tocPath, 'utf8');
  const raw = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('## X-')) continue;
    const colon = line.indexOf(': ');
    if (colon < 0) continue;
    raw.set(line.slice(3, colon), line.slice(colon + 2));
  }

  const getStored = (key) => {
    const v = raw.get(key);
    if (v === undefined) return null;
    if (v.charCodeAt(0) !== 126) return v; // '~'
    const m = /^~(\d+)~$/.exec(v);
    if (!m) return v;
    const parts = [];
    const n = Number(m[1]);
    for (let i = 1; i <= n; i++) parts.push(raw.get(`${key}-${i}`) || '');
    return parts.join('');
  };

  let decodeFailures = 0;
  const decodeField = (key) => {
    const b64 = getStored(key);
    if (!b64) return null;
    try {
      return decodeCbor(Buffer.from(b64, 'base64')).value;
    } catch {
      decodeFailures++;
      return null;
    }
  };

  const decodeIds = (kind) => {
    const b64 = getStored(`X-${kind}-IDS`);
    if (!b64) return [];
    const buf = Buffer.from(b64, 'base64');
    let inflated;
    try { inflated = zlib.inflateSync(buf); } catch { inflated = zlib.inflateRawSync(buf); }
    return decodeCbor(inflated).value || [];
  };

  const hasField = (p, fieldIndex) => {
    if (!p) return false;
    return Math.floor(p / (2 ** (fieldIndex - 1))) % 2 === 1;
  };

  const readEntityTable = (prefix, id, p, fieldIndex) => (
    hasField(p, fieldIndex) ? decodeField(`${prefix}${id}-${fieldIndex}`) : null
  );

  // Quests
  const questIds = decodeIds('Quest');
  const quests = new Map();
  for (const id of questIds) {
    const s = decodeField(`X-Quest-${id}-S`);
    if (!s || typeof s !== 'object') continue;
    const p = Number(s.p) || 0;
    const startedRaw = readEntityTable('X-Quest-', id, p, 2);
    const finishedRaw = readEntityTable('X-Quest-', id, p, 3);
    const startedBy = startedRaw && typeof startedRaw === 'object' ? {
      npcs: toIntArray(luaField(startedRaw, 1)),
      objects: toIntArray(luaField(startedRaw, 2)),
      items: toIntArray(luaField(startedRaw, 3)),
    } : null;
    const finishedBy = finishedRaw && typeof finishedRaw === 'object' ? {
      npcs: toIntArray(luaField(finishedRaw, 1)),
      objects: toIntArray(luaField(finishedRaw, 2)),
    } : null;
    quests.set(id, {
      id,
      name: toStr(s[1]),
      startedBy,
      finishedBy,
      reqLevel: Number(s[4]) || 0,
      questLevel: Number(s[5]) || 0,
      reqRaces: Number(s[6]) || 0,
      reqClasses: Number(s[7]) || 0,
      objectivesText: toStrArray(readEntityTable('X-Quest-', id, p, 8)),
      objectives: readEntityTable('X-Quest-', id, p, 10),
      sourceItemId: Number(s[11]) || 0,
      preQuestGroup: toIntArray(readEntityTable('X-Quest-', id, p, 12)),
      preQuestSingle: toIntArray(readEntityTable('X-Quest-', id, p, 13)),
      childQuests: toIntArray(readEntityTable('X-Quest-', id, p, 14)),
      inGroupWith: toIntArray(readEntityTable('X-Quest-', id, p, 15)),
      exclusiveTo: toIntArray(readEntityTable('X-Quest-', id, p, 16)),
      zoneOrSort: Number(s[17]) || 0,
      reqSkill: readEntityTable('X-Quest-', id, p, 18),
      reqMinRep: readEntityTable('X-Quest-', id, p, 19),
      reqMaxRep: readEntityTable('X-Quest-', id, p, 20),
      reqSourceItems: toIntArray(readEntityTable('X-Quest-', id, p, 21)),
      nextQuestInChain: Number(s[22]) || 0,
      questFlags: Number(s[23]) || 0,
      specialFlags: Number(s[24]) || 0,
      parentQuest: Number(s[25]) || 0,
      repReward: readEntityTable('X-Quest-', id, p, 26),
      breadcrumbFor: Number(s[27]) || 0,
      breadcrumbs: toIntArray(readEntityTable('X-Quest-', id, p, 28)),
      reqSpell: Number(s[30]) || 0,
      reqMaxLevel: Number(s[32]) || 0,
      availUntilCompleted: Number(s[33]) || 0,
      availStartingWith: Number(s[34]) || 0,
      disabledByQuest: Number(s[36]) || 0,
    });
  }

  // Items
  const itemIds = decodeIds('Item');
  const items = new Map();
  for (const id of itemIds) {
    const s = decodeField(`X-Item-${id}-S`);
    if (!s || typeof s !== 'object') continue;
    const p = Number(s.p) || 0;
    items.set(id, {
      id,
      name: toStr(s[1]),
      npcDrops: toIntArray(readEntityTable('X-Item-', id, p, 2)),
      objectDrops: toIntArray(readEntityTable('X-Item-', id, p, 3)),
      itemDrops: toIntArray(readEntityTable('X-Item-', id, p, 4)),
      startQuest: Number(s[5]) || 0,
      questRewards: toIntArray(readEntityTable('X-Item-', id, p, 6)),
      vendors: toIntArray(readEntityTable('X-Item-', id, p, 14)),
      relatedQuests: toIntArray(readEntityTable('X-Item-', id, p, 15)),
      teachesSpell: Number(s[16]) || 0,
    });
  }

  // NPCs
  const npcIds = decodeIds('Npc');
  const npcs = new Map();
  for (const id of npcIds) {
    const s = decodeField(`X-Npc-${id}-S`);
    if (!s || typeof s !== 'object') continue;
    const p = Number(s.p) || 0;
    npcs.set(id, {
      id,
      name: toStr(s[1]),
      minLevel: Number(s[4]) || 0,
      maxLevel: Number(s[5]) || 0,
      rank: Number(s[6]) || 0,
      spawns: readEntityTable('X-Npc-', id, p, 7),
      zoneId: Number(s[9]) || 0,
      questStarts: toIntArray(readEntityTable('X-Npc-', id, p, 10)),
      questEnds: toIntArray(readEntityTable('X-Npc-', id, p, 11)),
      friendly: toStr(s[13]) || null,
      subName: toStr(s[14]) || null,
      npcFlags: Number(s[15]) || 0,
    });
  }

  return {
    flavor: raw.get('X-Flavor') || 'unknown',
    version: raw.get('X-BUILD-COMMIT') || '',
    quests,
    items,
    npcs,
    xp: loadQuestXp(tocPath),
    decodeFailures,
  };
}

// Writes parsed QuestieDB data into `game-data.sqlite` in one atomic transaction.
export function ingestQuestieIntoDb(db, { wowDir, force = false, log = () => {} } = {}) {
  const toc = findQuestieDbToc(wowDir);
  if (!toc) {
    // If QuestieDB was previously indexed and later uninstalled, clear stale tables.
    if (getDbMeta(db, 'questie_stamp')) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const tbl of ['quests', 'quest_edges', 'item_quests', 'item_sources', 'npcs']) db.exec(`DELETE FROM ${tbl}`);
        db.prepare("DELETE FROM meta WHERE key IN ('questie_stamp', 'questie_flavor', 'questie_counts')").run();
        db.exec('COMMIT');
        log('game-db: QuestieDB removed; cleared cached quest tables');
      } catch {
        db.exec('ROLLBACK');
      }
    }
    return { ok: false, reason: 'QuestieDB not installed' };
  }
  const stamp = questieStamp(wowDir);
  if (!force && getDbMeta(db, 'questie_stamp') === stamp) {
    return { ok: true, skipped: true };
  }

  const parsed = parseQuestieBakedToc(toc);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const tbl of ['quests', 'quest_edges', 'item_quests', 'item_sources', 'npcs']) {
      db.exec(`DELETE FROM ${tbl}`);
    }

    const insQuest = db.prepare(`INSERT OR REPLACE INTO quests (
      id, name, req_level, quest_level, req_races, req_classes, zone_or_sort,
      objectives_text, started_by, finished_by, objectives, source_item_id,
      req_source_items, pre_quest_group, pre_quest_single, child_quests,
      in_group_with, exclusive_to, next_quest_in_chain, parent_quest,
      req_skill, req_min_rep, req_max_rep, quest_flags, special_flags,
      rep_reward, breadcrumb_for, breadcrumbs, req_spell, req_max_level,
      avail_until_completed, avail_starting_with, disabled_by_quest, xp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

    const insEdge = db.prepare('INSERT OR IGNORE INTO quest_edges (from_quest_id, to_quest_id, kind) VALUES (?, ?, ?)');
    const insItemQuest = db.prepare('INSERT OR IGNORE INTO item_quests (item_id, quest_id, relation) VALUES (?, ?, ?)');

    const jsonOrNull = (v) => (v && (!Array.isArray(v) || v.length) ? JSON.stringify(v) : null);

    for (const q of parsed.quests.values()) {
      insQuest.run(
        q.id, q.name || `Quest #${q.id}`, q.reqLevel, q.questLevel, q.reqRaces, q.reqClasses,
        q.zoneOrSort, jsonOrNull(q.objectivesText), jsonOrNull(q.startedBy),
        jsonOrNull(q.finishedBy), jsonOrNull(q.objectives), q.sourceItemId,
        jsonOrNull(q.reqSourceItems), jsonOrNull(q.preQuestGroup), jsonOrNull(q.preQuestSingle),
        jsonOrNull(q.childQuests), jsonOrNull(q.inGroupWith), jsonOrNull(q.exclusiveTo),
        q.nextQuestInChain, q.parentQuest, jsonOrNull(q.reqSkill), jsonOrNull(q.reqMinRep),
        jsonOrNull(q.reqMaxRep), q.questFlags, q.specialFlags, jsonOrNull(q.repReward),
        q.breadcrumbFor, jsonOrNull(q.breadcrumbs), q.reqSpell, q.reqMaxLevel,
        q.availUntilCompleted, q.availStartingWith, q.disabledByQuest,
        parsed.xp.get(q.id) || 0,
      );

      for (const pre of q.preQuestSingle) insEdge.run(pre, q.id, 'pre_single');
      for (const pre of q.preQuestGroup) insEdge.run(pre, q.id, 'pre_group');
      if (q.nextQuestInChain > 0) insEdge.run(q.id, q.nextQuestInChain, 'next');
      for (const child of q.childQuests) insEdge.run(q.id, child, 'child');
      for (const ex of q.exclusiveTo) insEdge.run(q.id, ex, 'exclusive');
      if (q.breadcrumbFor > 0) insEdge.run(q.id, q.breadcrumbFor, 'breadcrumb');

      for (const itemId of q.startedBy?.items || []) insItemQuest.run(itemId, q.id, 'starts');
      if (q.sourceItemId > 0) insItemQuest.run(q.sourceItemId, q.id, 'source');
      for (const itemId of q.reqSourceItems) insItemQuest.run(itemId, q.id, 'source');
      // Questie objectives slot 3 is item objectives: [[itemId, ...], ...]
      const itemObjs = luaField(q.objectives, 3);
      if (Array.isArray(itemObjs)) {
        for (const entry of itemObjs) {
          const itemId = Array.isArray(entry) ? Number(entry[0]) : Number(entry);
          if (itemId > 0) insItemQuest.run(itemId, q.id, 'objective');
        }
      }
    }

    const insSource = db.prepare(`INSERT OR REPLACE INTO item_sources (
      item_id, npc_drops, object_drops, item_drops, vendors, teaches_spell
    ) VALUES (?, ?, ?, ?, ?, ?)`);

    for (const it of parsed.items.values()) {
      if (it.startQuest > 0) insItemQuest.run(it.id, it.startQuest, 'starts');
      for (const qid of it.relatedQuests) insItemQuest.run(it.id, qid, 'related');
      for (const qid of it.questRewards) insItemQuest.run(it.id, qid, 'reward');
      if (it.npcDrops.length || it.objectDrops.length || it.itemDrops.length || it.vendors.length || it.teachesSpell) {
        insSource.run(
          it.id, jsonOrNull(it.npcDrops), jsonOrNull(it.objectDrops),
          jsonOrNull(it.itemDrops), jsonOrNull(it.vendors), it.teachesSpell,
        );
      }
    }

    const insNpc = db.prepare(`INSERT OR REPLACE INTO npcs (
      id, name, sub_name, min_level, max_level, rank, zone_id,
      friendly, npc_flags, spawns, quest_starts, quest_ends
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

    for (const npc of parsed.npcs.values()) {
      insNpc.run(
        npc.id, npc.name || `NPC #${npc.id}`, npc.subName, npc.minLevel, npc.maxLevel,
        npc.rank, npc.zoneId, npc.friendly, npc.npcFlags,
        jsonOrNull(npc.spawns), jsonOrNull(npc.questStarts), jsonOrNull(npc.questEnds),
      );
    }

    const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
    setMeta.run('questie_stamp', stamp);
    setMeta.run('questie_flavor', parsed.flavor);
    setMeta.run('questie_counts', JSON.stringify({
      quests: parsed.quests.size, items: parsed.items.size, npcs: parsed.npcs.size,
    }));

    db.exec('COMMIT');
    const warn = parsed.decodeFailures ? ` (${parsed.decodeFailures} CBOR field decode failure(s))` : '';
    log(`game-db: indexed QuestieDB (${parsed.flavor}) — ${parsed.quests.size} quests, ${parsed.npcs.size} NPCs, ${parsed.items.size} items${warn}`);
    return { ok: true, counts: { quests: parsed.quests.size, npcs: parsed.npcs.size, items: parsed.items.size } };
  } catch (e) {
    db.exec('ROLLBACK');
    return { ok: false, error: e.message };
  }
}

// --- Curated quest notes (escorts, boss-order, missables) -------------------------------------

export function parseQuestNotes(text) {
  let doc;
  try { doc = JSON.parse(String(text || '')); } catch { return null; }
  if (!doc || typeof doc !== 'object' || !doc.notes || typeof doc.notes !== 'object') return null;
  const entries = [];
  for (const [k, v] of Object.entries(doc.notes)) {
    const id = Number(k);
    if (!Number.isSafeInteger(id) || id <= 0 || !v || typeof v.note !== 'string' || !v.note.trim()) continue;
    entries.push({
      questId: id,
      escort: typeof v.escort === 'string' ? v.escort : null,
      bossOrder: typeof v.bossOrder === 'string' ? v.bossOrder : null,
      note: v.note.trim(),
    });
  }
  return { date: typeof doc.date === 'string' ? doc.date : '', entries };
}

export function ingestQuestNotesIntoDb(db, { sources = [], force = false, log = () => {} } = {}) {
  const merged = new Map();
  for (const src of sources) {
    if (!src) continue;
    const text = typeof src === 'string' ? src : (src.file && fs.existsSync(src.file) ? fs.readFileSync(src.file, 'utf8') : null);
    if (!text) continue;
    const parsed = parseQuestNotes(text);
    if (!parsed) continue;
    for (const e of parsed.entries) merged.set(e.questId, e);
  }
  if (!merged.size) return { ok: true, skipped: true, count: 0 };
  const ordered = [...merged.values()].sort((a, b) => a.questId - b.questId);
  const stamp = crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex').slice(0, 16);
  if (!force && getDbMeta(db, 'quest_notes_stamp') === stamp) {
    return { ok: true, skipped: true, count: merged.size };
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM quest_notes');
    const ins = db.prepare('INSERT OR REPLACE INTO quest_notes (quest_id, escort, boss_order, note) VALUES (?, ?, ?, ?)');
    for (const e of ordered) ins.run(e.questId, e.escort, e.bossOrder, e.note);
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('quest_notes_stamp', stamp);
    db.exec('COMMIT');
    log(`game-db: loaded ${merged.size} curated quest notes`);
    return { ok: true, count: merged.size };
  } catch (e) {
    db.exec('ROLLBACK');
    return { ok: false, error: e.message };
  }
}
