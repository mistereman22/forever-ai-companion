// Deterministic quest eligibility, chain traversal, and escort/boss-order
// mechanics analysis backed by `game-data.sqlite` + the live player snapshot.
import { inventoryCounts } from './hydrate.js';
import { normalizeText } from './guide.js';
import { luaField } from './quest-db.js';

// Forever race ID -> bitmask (bits 32/33 are Skyborne Alliance/Horde, so all
// race-mask arithmetic uses BigInt).
const RACE_MASK_BY_ID = {
  1: 1n,          // Human
  2: 2n,          // Orc
  3: 4n,          // Dwarf
  4: 8n,          // Night Elf
  5: 16n,         // Undead
  6: 32n,         // Tauren
  7: 64n,         // Gnome
  8: 128n,        // Troll
  9: 256n,        // Goblin
  10: 512n,       // Blood Elf
  11: 1024n,      // Draenei
  95: 4294967296n, // Skyborne Alliance
  96: 8589934592n, // Skyborne Horde
};

const RACE_MASK_BY_TOKEN = {
  HUMAN: 1n,
  ORC: 2n,
  DWARF: 4n,
  NIGHTELF: 8n,
  SCOURGE: 16n,
  UNDEAD: 16n,
  TAUREN: 32n,
  GNOME: 64n,
  TROLL: 128n,
  GOBLIN: 256n,
  BLOODELF: 512n,
  DRAENEI: 1024n,
  SKYBORNE_ALLIANCE: 4294967296n,
  SKYBORNE_HORDE: 8589934592n,
};

const ALLIANCE_MASK = 1n | 4n | 8n | 64n | 1024n | 4294967296n;
const HORDE_MASK = 2n | 16n | 32n | 128n | 256n | 512n | 8589934592n;

const CLASS_MASK_BY_TOKEN = {
  WARRIOR: 1,
  PALADIN: 2,
  HUNTER: 4,
  ROGUE: 8,
  PRIEST: 16,
  DEATHKNIGHT: 32,
  SHAMAN: 64,
  MAGE: 128,
  WARLOCK: 256,
  MONK: 512,
  DRUID: 1024,
};

const CLASS_NAME_BY_BIT = {
  1: 'Warrior', 2: 'Paladin', 4: 'Hunter', 8: 'Rogue', 16: 'Priest',
  32: 'Death Knight', 64: 'Shaman', 128: 'Mage', 256: 'Warlock', 512: 'Monk', 1024: 'Druid',
};

const REP_STANDING_THRESHOLDS = [
  [-42000, 'Hated'], [-6000, 'Hostile'], [-3000, 'Unfriendly'], [0, 'Neutral'],
  [3000, 'Friendly'], [9000, 'Honored'], [21000, 'Revered'], [42000, 'Exalted'],
];

function repStandingName(val) {
  let label = 'Hated';
  for (const [min, name] of REP_STANDING_THRESHOLDS) {
    if (val >= min) label = name;
  }
  return label;
}

function decodeRaceRequirement(maskNum) {
  if (!Number.isSafeInteger(maskNum) || maskNum <= 0) return null;
  const mask = BigInt(maskNum);
  const hasA = (mask & ALLIANCE_MASK) !== 0n;
  const hasH = (mask & HORDE_MASK) !== 0n;
  if (hasA && !hasH) return 'Alliance';
  if (hasH && !hasA) return 'Horde';
  return 'specific races';
}

function decodeClassRequirement(mask) {
  if (!mask || mask <= 0) return null;
  const names = [];
  for (const [bit, name] of Object.entries(CLASS_NAME_BY_BIT)) {
    if ((mask & Number(bit)) !== 0) names.push(name);
  }
  return names.length ? names.join('/') : null;
}

// Extracts normalized player state used by all deterministic checks.
export function buildPlayerProfile(sections = {}, db = null) {
  const ch = sections.character || {};
  const level = Number(ch.level) || 0;
  const faction = ch.faction || null; // 'Alliance' | 'Horde'
  let raceBit = 0n;
  if (ch.raceId && RACE_MASK_BY_ID[ch.raceId]) {
    raceBit = RACE_MASK_BY_ID[ch.raceId];
  } else if (ch.raceToken) {
    const tok = String(ch.raceToken).toUpperCase().replace(/[^A-Z]/g, '');
    if (tok.includes('SKYBORNE')) {
      raceBit = faction === 'Horde' ? RACE_MASK_BY_TOKEN.SKYBORNE_HORDE : RACE_MASK_BY_TOKEN.SKYBORNE_ALLIANCE;
    } else {
      raceBit = RACE_MASK_BY_TOKEN[tok] || 0n;
    }
  }
  const classToken = String(ch.classToken || ch.class || '').toUpperCase().replace(/[^A-Z]/g, '');
  const classBit = CLASS_MASK_BY_TOKEN[classToken] || 0;

  const completed = new Set();
  if (Array.isArray(sections.completedQuests)) {
    for (const id of sections.completedQuests) {
      const n = Number(id);
      if (n > 0) completed.add(n);
    }
  }
  if (Array.isArray(sections.recentlyCompletedQuests)) {
    for (const entry of sections.recentlyCompletedQuests) {
      const n = typeof entry === 'object' ? Number(entry?.id) : 0;
      if (n > 0) completed.add(n);
    }
  }

  const active = new Set();
  if (Array.isArray(sections.quests)) {
    for (const q of sections.quests) {
      const n = Number(q?.id);
      if (n > 0) active.add(n);
    }
  }

  // Professions/skills by id and normalized name.
  const skillById = new Map();
  const skillByName = new Map();
  const skillLineNameToId = new Map();
  if (db) {
    for (const sl of db.getSkillLines()) {
      if (/\[DNT\]/i.test(sl.name)) continue;
      const norm = normalizeText(sl.name).trim();
      if (norm && !skillLineNameToId.has(norm)) skillLineNameToId.set(norm, sl.id);
    }
  }
  for (const list of [sections.professions, sections.skills]) {
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      if (!p || !p.name) continue;
      const rank = Number(p.rank ?? p.level) || 0;
      const norm = normalizeText(p.name).trim();
      skillByName.set(norm, { name: p.name, rank, max: Number(p.max ?? p.cap) || 0 });
      const id = Number(p.skillLineId) || skillLineNameToId.get(norm);
      if (id) skillById.set(id, { id, name: p.name, rank, max: Number(p.max ?? p.cap) || 0 });
    }
  }

  // Reputations by factionId and normalized name.
  const repById = new Map();
  const repByName = new Map();
  if (Array.isArray(sections.reputations)) {
    for (const r of sections.reputations) {
      if (!r) continue;
      if (r.factionId) repById.set(Number(r.factionId), r);
      if (r.name) repByName.set(normalizeText(r.name).trim(), r);
    }
  }

  // Known spells (normalized base names, stripping "(Rank N)").
  const knownSpells = new Set();
  if (Array.isArray(sections.spells)) {
    for (const tab of sections.spells) {
      for (const s of tab?.spells || []) {
        const text = typeof s === 'string' ? s : s?.name;
        if (text) knownSpells.add(normalizeText(text.replace(/\s*\([^)]*\)\s*$/, '')).trim());
      }
    }
  }

  // Known recipes per profession (from opened profession windows).
  const knownRecipesByProf = new Map(); // normProfName -> { spellIds: Set, names: Set }
  if (Array.isArray(sections.knownRecipes)) {
    for (const p of sections.knownRecipes) {
      if (!p?.profession || !Array.isArray(p.recipes)) continue;
      const spellIds = new Set();
      const names = new Set();
      for (const r of p.recipes) {
        if (r?.spellId) spellIds.add(Number(r.spellId));
        if (r?.name) names.add(normalizeText(r.name).trim());
      }
      knownRecipesByProf.set(normalizeText(p.profession).trim(), { spellIds, names });
    }
  }

  return {
    level,
    faction,
    raceBit,
    classBit,
    hasCompletedList: Array.isArray(sections.completedQuests) && sections.completedQuests.length > 0,
    hasProfessions: Array.isArray(sections.professions) || Array.isArray(sections.skills),
    hasReputations: Array.isArray(sections.reputations),
    hasSpells: Array.isArray(sections.spells),
    completed,
    active,
    skillById,
    skillByName,
    repById,
    repByName,
    knownSpells,
    knownRecipesByProf,
    bagCounts: inventoryCounts(sections, { includeBank: false }),
    totalCounts: inventoryCounts(sections, { includeBank: true }),
  };
}

// Evaluates whether `q` is eligible for `player`, returning structured status + blocking reasons.
export function evaluateQuestEligibility(q, player, db) {
  if (!q) return { eligible: false, status: 'unknown', reasons: ['Quest not found in database'] };
  const reasons = [];
  const warnings = [];
  const qName = (id) => {
    const found = db?.getQuest(id);
    return found ? `${found.name} (#${id})` : `Quest #${id}`;
  };

  if (player.completed.has(q.id)) {
    const repeatable = (q.specialFlags & 1) !== 0;
    if (!repeatable) {
      return { eligible: false, status: 'completed', reasons: ['You have already completed this quest.'] };
    }
  }
  if (player.active.has(q.id)) {
    return { eligible: false, status: 'active', reasons: ['This quest is already in your quest log.'] };
  }

  // Race / faction check (BigInt-safe for Skyborne bits 32/33)
  if (Number.isSafeInteger(q.reqRaces) && q.reqRaces > 0) {
    const mask = BigInt(q.reqRaces);
    if (player.raceBit > 0n) {
      if ((mask & player.raceBit) === 0n) {
        const who = decodeRaceRequirement(q.reqRaces);
        reasons.push(`Not available to your race/faction (requires ${who}).`);
      }
    } else if (player.faction === 'Alliance' && (mask & ALLIANCE_MASK) === 0n) {
      reasons.push('Horde-only quest.');
    } else if (player.faction === 'Horde' && (mask & HORDE_MASK) === 0n) {
      reasons.push('Alliance-only quest.');
    }
  }

  // Class check
  if (q.reqClasses > 0 && player.classBit > 0 && (q.reqClasses & player.classBit) === 0) {
    reasons.push(`Class-restricted quest (requires ${decodeClassRequirement(q.reqClasses)}).`);
  }

  // Level checks
  if (q.reqLevel > 0 && player.level > 0 && player.level < q.reqLevel) {
    reasons.push(`Requires level ${q.reqLevel} (you are level ${player.level}).`);
  }
  if (q.reqMaxLevel > 0 && player.level > 0 && player.level > q.reqMaxLevel) {
    reasons.push(`Only available up to level ${q.reqMaxLevel} (you are level ${player.level}).`);
  }

  // Exclusivity / already past this point in the chain
  for (const exId of q.exclusiveTo || []) {
    if (player.completed.has(exId)) {
      reasons.push(`Locked out: mutually exclusive with ${qName(exId)}, which you already completed.`);
    } else if (player.active.has(exId)) {
      reasons.push(`Locked out: mutually exclusive with ${qName(exId)}, which is currently in your quest log.`);
    }
  }
  if (q.nextQuestInChain > 0) {
    if (player.completed.has(q.nextQuestInChain)) {
      reasons.push(`Already passed in chain: you completed the follow-up ${qName(q.nextQuestInChain)}.`);
    } else if (player.active.has(q.nextQuestInChain)) {
      reasons.push(`Already on the follow-up ${qName(q.nextQuestInChain)}.`);
    }
  }
  if (q.availUntilCompleted > 0 && player.completed.has(q.availUntilCompleted)) {
    reasons.push(`No longer available after completing ${qName(q.availUntilCompleted)}.`);
  }
  if (q.disabledByQuest > 0 && player.active.has(q.disabledByQuest)) {
    reasons.push(`Temporarily disabled while ${qName(q.disabledByQuest)} is active.`);
  }

  // Prerequisites
  if (q.parentQuest > 0 && !player.active.has(q.parentQuest)) {
    reasons.push(`Requires ${qName(q.parentQuest)} to be active in your quest log.`);
  }
  if (q.availStartingWith > 0 && !player.active.has(q.availStartingWith) && !player.completed.has(q.availStartingWith)) {
    if (player.hasCompletedList) {
      reasons.push(`Requires starting or completing ${qName(q.availStartingWith)} first.`);
    } else {
      warnings.push(`Requires starting or completing ${qName(q.availStartingWith)} (completed quest history not received).`);
    }
  }
  if (q.preQuestGroup?.length) {
    const missing = q.preQuestGroup.filter((id) => !player.completed.has(id));
    if (missing.length) {
      if (player.hasCompletedList) {
        reasons.push(`Missing prerequisite quest(s) (all required): ${missing.map(qName).join(', ')}.`);
      } else {
        warnings.push(`Requires completing all of: ${missing.map(qName).join(', ')} (completed quest history not yet received from game).`);
      }
    }
  }
  if (q.preQuestSingle?.length) {
    const satisfied = q.preQuestSingle.some((id) => player.completed.has(id));
    if (!satisfied) {
      if (player.hasCompletedList) {
        reasons.push(`Missing prerequisite quest (complete any one): ${q.preQuestSingle.map(qName).join(' OR ')}.`);
      } else {
        warnings.push(`Requires completing one of: ${q.preQuestSingle.map(qName).join(' OR ')} (completed quest history not yet received from game).`);
      }
    }
  }

  // Profession / skill requirement
  if (Array.isArray(q.reqSkill) && q.reqSkill.length >= 2 && q.reqSkill[0] > 0) {
    const [skillId, needRank] = q.reqSkill;
    const sl = db?.getSkillLine(skillId);
    const have = player.skillById.get(skillId) || (sl ? player.skillByName.get(normalizeText(sl.name).trim()) : null);
    if (!player.hasProfessions) {
      warnings.push(`Requires ${sl?.name || `Skill #${skillId}`} (${needRank}); profession data was not sent in this snapshot.`);
    } else if (!have) {
      reasons.push(`Requires ${sl?.name || `Skill #${skillId}`} (${needRank}).`);
    } else if (have.rank < needRank) {
      reasons.push(`Requires ${have.name} ${needRank} (yours is ${have.rank}).`);
    }
  }

  // Required spell (when present)
  if (q.reqSpell > 0) {
    const sp = db?.getSpell(q.reqSpell);
    const label = sp?.name ? `${sp.name} (#${q.reqSpell})` : `Spell #${q.reqSpell}`;
    if (!player.hasSpells || !sp?.name) {
      warnings.push(`Requires knowing ${label}.`);
    } else if (!player.knownSpells.has(normalizeText(sp.name).trim())) {
      reasons.push(`Requires knowing ${label}.`);
    }
  }

  // Reputation requirements
  const checkRep = (pair, isMin) => {
    if (!Array.isArray(pair) || pair.length < 2 || !pair[0]) return;
    const [factionId, threshold] = pair;
    const fDb = db?.getFaction(factionId);
    const fname = fDb?.name || `Faction #${factionId}`;
    if (!player.hasReputations) {
      warnings.push(`Requires ${isMin ? 'at least' : 'below'} ${repStandingName(threshold)} (${threshold}) with ${fname}; reputation data was not sent in this snapshot.`);
      return;
    }
    const have = player.repById.get(factionId) || (fDb ? player.repByName.get(normalizeText(fDb.name).trim()) : null);
    const resolvedName = have?.name || fname;
    if (!have) {
      if (isMin && threshold > 0) {
        reasons.push(`Requires at least ${repStandingName(threshold)} (${threshold}) with ${resolvedName}.`);
      }
      return;
    }
    if (typeof have.value === 'number') {
      if (isMin && have.value < threshold) {
        reasons.push(`Requires at least ${repStandingName(threshold)} (${threshold}) with ${resolvedName} (you are ${have.standing}, ${have.value}).`);
      } else if (!isMin && have.value >= threshold) {
        reasons.push(`Only available below ${repStandingName(threshold)} (${threshold}) with ${resolvedName} (you are ${have.standing}, ${have.value}).`);
      }
    } else {
      warnings.push(`Reputation check for ${resolvedName}: requires ${isMin ? 'at least' : 'below'} ${repStandingName(threshold)} (${threshold}); your standing is ${have.standing}.`);
    }
  };
  checkRep(q.reqMinRep, true);
  checkRep(q.reqMaxRep, false);

  const eligible = reasons.length === 0;
  const status = eligible
    ? (warnings.length ? 'likely_available' : 'available')
    : (reasons.some((r) => /race|faction|Class-restricted|Locked out|Already passed|No longer available/.test(r)) ? 'inaccessible' : 'locked');
  return {
    eligible,
    status,
    ...(reasons.length ? { reasons } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

// --- Escort & Boss-order analysis --------------------------------------------------------------

const ESCORT_RE = /\b(escort|protect|defend|accompany|lead .+ safely|follow .+ to|rescue .+ from)\b/i;

export function analyzeQuestMechanics(q, db) {
  const note = db.getQuestNote(q.id);
  const out = {};
  if (note) {
    if (note.escort) out.escort = note.escort;
    if (note.bossOrder) out.bossOrder = note.bossOrder;
    out.curatedNote = note.note;
    return out;
  }

  // Structural / heuristic fallback (explicitly tagged as inferred)
  const allText = [q.name, ...(q.objectivesText || [])].join(' ');
  const hasEscortText = ESCORT_RE.test(allText);
  const hasExternalEventFlag = (q.specialFlags & 2) !== 0;
  if (hasEscortText || hasExternalEventFlag) {
    out.escort = 'possible_inferred';
    out.escortHint = hasEscortText
      ? 'Quest text mentions escort/protect/defend; verify before accepting if you are not ready.'
      : 'Quest has scripted external-event flag; may start an event or escort on accept or follow-up dialogue.';
  }

  // Boss-order inference: only trigger `before_kill_inferred` for elite/boss targets
  // or unique boss-drop items, not routine kill/collect quests.
  const starterItems = q.startedBy?.items || [];
  if (starterItems.length) {
    const dropNpcs = [];
    for (const iid of starterItems) {
      const src = db.getItemSources(iid);
      for (const nid of (src?.npcDrops || []).slice(0, 5)) {
        const npc = db.getNpc(nid);
        if (npc) dropNpcs.push(npc.name);
      }
    }
    out.bossOrder = 'after_kill_inferred';
    out.bossOrderHint = `Started by an item${dropNpcs.length ? ` (drops from ${dropNpcs.slice(0, 3).join(', ')})` : ''}; loot the quest-starting item after killing the target.`;
  } else {
    const creatureObjs = luaField(q.objectives, 1);
    const itemObjs = luaField(q.objectives, 3);
    let hasBossOrNamedDrop = false;
    if (Array.isArray(creatureObjs)) {
      for (const c of creatureObjs) {
        const nid = Array.isArray(c) ? Number(c[0]) : Number(c);
        const npc = nid > 0 ? db.getNpc(nid) : null;
        if (npc && npc.rank >= 1) { hasBossOrNamedDrop = true; break; } // elite / rare-elite / boss
      }
    }
    if (!hasBossOrNamedDrop && Array.isArray(itemObjs)) {
      for (const it of itemObjs) {
        const iid = Array.isArray(it) ? Number(it[0]) : Number(it);
        const src = iid > 0 ? db.getItemSources(iid) : null;
        const droppers = src?.npcDrops || [];
        // Single-source or boss/elite dropper implies a named boss drop that only drops while on the quest.
        if (droppers.length === 1) {
          hasBossOrNamedDrop = true;
          break;
        }
        for (const nid of droppers.slice(0, 5)) {
          const npc = db.getNpc(nid);
          if (npc && npc.rank >= 1) { hasBossOrNamedDrop = true; break; }
        }
        if (hasBossOrNamedDrop) break;
      }
    }
    if (hasBossOrNamedDrop) {
      out.bossOrder = 'before_kill_inferred';
      out.bossOrderHint = 'Targets an elite/boss or single-drop named mob; pick up before killing the boss so the kill or quest drop counts.';
    }
  }
  return out;
}

export function formatNpcSummary(npcId, db) {
  const npc = db.getNpc(npcId);
  if (!npc) return { npcId };
  const area = npc.zoneId ? db.getArea(npc.zoneId) : null;
  let coords;
  if (npc.spawns && typeof npc.spawns === 'object') {
    const firstZone = npc.spawns[String(npc.zoneId)] || Object.values(npc.spawns)[0];
    if (Array.isArray(firstZone) && Array.isArray(firstZone[0])) {
      coords = [firstZone[0][0], firstZone[0][1]];
    }
  }
  return {
    npcId: npc.id,
    name: npc.name,
    ...(area ? { zone: area.name } : {}),
    ...(coords ? { x: coords[0], y: coords[1] } : {}),
  };
}

export function walkQuestChain(rootId, db, player, maxNodes = 30) {
  const upstream = [];
  const downstream = [];

  // Walk upstream prerequisites (BFS)
  const upSeen = new Set([rootId]);
  const upQueue = [rootId];
  while (upQueue.length && upstream.length < maxNodes) {
    const curId = upQueue.shift();
    const cur = db.getQuest(curId);
    if (!cur) continue;
    const prereqs = [
      ...(cur.preQuestGroup || []).map((id) => ({ id, kind: 'all_required' })),
      ...(cur.preQuestSingle || []).map((id) => ({ id, kind: 'any_one' })),
      ...(cur.parentQuest ? [{ id: cur.parentQuest, kind: 'parent_active' }] : []),
    ];
    for (const p of prereqs) {
      if (upSeen.has(p.id)) continue;
      upSeen.add(p.id);
      const pq = db.getQuest(p.id);
      const elig = pq ? evaluateQuestEligibility(pq, player, db) : { status: player.completed.has(p.id) ? 'completed' : 'unknown' };
      upstream.push({
        questId: p.id,
        name: pq?.name || `Quest #${p.id}`,
        level: pq?.questLevel || undefined,
        relation: p.kind,
        status: elig.status,
      });
      upQueue.push(p.id);
    }
  }

  // Walk downstream follow-ups (BFS over quest_edges), avoiding XP double-counting across exclusive branches.
  const downSeen = new Set([rootId]);
  const downQueue = [rootId];
  const excludedForXp = new Set();
  let totalRemainingXp = 0;
  let hasExclusiveBranches = false;
  const rewardItems = [];
  while (downQueue.length && downstream.length < maxNodes) {
    const curId = downQueue.shift();
    const edges = db.getQuestEdgesFrom(curId).filter((e) => e.kind !== 'exclusive');
    for (const e of edges) {
      if (downSeen.has(e.to_quest_id)) continue;
      downSeen.add(e.to_quest_id);
      const dq = db.getQuest(e.to_quest_id);
      if (!dq) continue;
      const elig = evaluateQuestEligibility(dq, player, db);
      if (elig.status === 'inaccessible') continue;
      const rewards = db.getItemsForQuest(dq.id)
        .filter((r) => r.relation === 'reward')
        .map((r) => ({ itemId: r.item_id, name: r.item_name || `Item #${r.item_id}` }));
      if (elig.status !== 'completed') {
        if (!excludedForXp.has(dq.id)) {
          totalRemainingXp += dq.xp || 0;
          for (const exId of dq.exclusiveTo || []) {
            excludedForXp.add(exId);
            hasExclusiveBranches = true;
          }
        }
        for (const rw of rewards) rewardItems.push({ ...rw, fromQuestId: dq.id });
      }
      downstream.push({
        questId: dq.id,
        name: dq.name,
        level: dq.questLevel || undefined,
        xp: dq.xp || undefined,
        edge: e.kind,
        status: elig.status,
        ...(rewards.length ? { rewards } : {}),
      });
      downQueue.push(dq.id);
    }
  }

  return {
    upstream: upstream.reverse(),
    downstream,
    downstreamSummary: {
      totalFollowUps: downstream.length,
      uncompletedFollowUps: downstream.filter((d) => d.status !== 'completed').length,
      totalRemainingXp,
      ...(hasExclusiveBranches ? { note: 'XP summary excludes mutually exclusive alternate branches.' } : {}),
      notableRewards: rewardItems.slice(0, 10),
    },
  };
}
