// Deterministic joined query tools backed by `game-data.sqlite` + the player's
// live snapshot (`completedQuests`, `quests`, `bags`, `bank`, `professions`,
// `reputations`, `character`) + Auctionator prices.
//
// Each tool does the multi-table joins and eligibility math in JS so the model
// gets verified facts in 1 tool call instead of guessing across 5 raw dumps.
import { inventoryCounts } from './hydrate.js';
import { lookup as lookupPrices, money } from './ah-store.js';
import { normalizeText } from './guide.js';

// Forever race ID -> bitmask (from QuestieDB expansions.lua; bits 32/33 are
// Skyborne Alliance/Horde, so all mask math uses BigInt).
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

const ALLIANCE_MASK = 1n | 4n | 8n | 64n | 4294967296n;
const HORDE_MASK = 2n | 16n | 32n | 128n | 8589934592n;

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
  if (!maskNum || maskNum <= 0) return null;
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
      skillLineNameToId.set(normalizeText(sl.name).trim(), sl.id);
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

  return {
    level,
    faction,
    raceBit,
    classBit,
    hasCompletedList: Array.isArray(sections.completedQuests) && sections.completedQuests.length > 0,
    completed,
    active,
    skillById,
    skillByName,
    repById,
    repByName,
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
  if (q.reqRaces > 0) {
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
    reasons.push(`Requires starting or completing ${qName(q.availStartingWith)} first.`);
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

  // Profession skill requirement
  if (Array.isArray(q.reqSkill) && q.reqSkill.length >= 2 && q.reqSkill[0] > 0) {
    const [skillId, needRank] = q.reqSkill;
    const sl = db?.getSkillLine(skillId);
    const have = player.skillById.get(skillId) || (sl ? player.skillByName.get(normalizeText(sl.name).trim()) : null);
    if (!have) {
      reasons.push(`Requires ${sl?.name || `Skill #${skillId}`} (${needRank}).`);
    } else if (have.rank < needRank) {
      reasons.push(`Requires ${have.name} ${needRank} (yours is ${have.rank}).`);
    }
  }

  // Reputation requirements
  const checkRep = (pair, isMin) => {
    if (!Array.isArray(pair) || pair.length < 2 || !pair[0]) return;
    const [factionId, threshold] = pair;
    const fDb = db?.getFaction(factionId);
    const have = player.repById.get(factionId) || (fDb ? player.repByName.get(normalizeText(fDb.name).trim()) : null);
    const fname = have?.name || fDb?.name || `Faction #${factionId}`;
    if (!have) {
      if (isMin && threshold > 0) {
        reasons.push(`Requires at least ${repStandingName(threshold)} (${threshold}) with ${fname}.`);
      }
      return;
    }
    if (typeof have.value === 'number') {
      if (isMin && have.value < threshold) {
        reasons.push(`Requires at least ${repStandingName(threshold)} (${threshold}) with ${fname} (you are ${have.standing}, ${have.value}).`);
      } else if (!isMin && have.value >= threshold) {
        reasons.push(`Only available below ${repStandingName(threshold)} (${threshold}) with ${fname} (you are ${have.standing}, ${have.value}).`);
      }
    } else {
      warnings.push(`Reputation check for ${fname}: requires ${isMin ? 'at least' : 'below'} ${repStandingName(threshold)} (${threshold}); your standing is ${have.standing}.`);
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

function analyzeQuestMechanics(q, db) {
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

  // Boss-order inference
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
    out.bossOrderHint = `Started by an item${dropNpcs.length ? ` (drops from ${dropNpcs.slice(0, 3).join(', ')})` : ''}; loot the quest-starting item after killing the mob/boss.`;
  } else {
    const hasCreatureObj = Boolean(q.objectives && (q.objectives[1]?.length || q.objectives['1']?.length));
    const hasItemObj = Boolean(q.objectives && (q.objectives[3]?.length || q.objectives['3']?.length));
    if (hasCreatureObj || hasItemObj) {
      out.bossOrder = 'before_kill_inferred';
      out.bossOrderHint = 'Requires killing target(s) or looting quest drop(s); pick up before killing the boss/mobs.';
    }
  }
  return out;
}

function formatNpcSummary(npcId, db) {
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

// --- Tool 1: inspect_items ---------------------------------------------------------------------

const MAX_BULK_ITEMS = 120;

function equippedBySlot(sections) {
  const map = new Map();
  if (!Array.isArray(sections?.gear)) return map;
  for (const g of sections.gear) {
    if (g && g.slot) map.set(g.slot, g);
  }
  return map;
}

function compareVsEquipped(item, eqMap) {
  if (!item?.slots?.length || !eqMap.size) return undefined;
  const comparisons = [];
  for (const slot of item.slots) {
    const eq = eqMap.get(slot);
    if (!eq) {
      comparisons.push(`${slot}: empty`);
    } else if (eq.itemLevel && item.itemLevel) {
      const diff = item.itemLevel - eq.itemLevel;
      const sign = diff > 0 ? `+${diff}` : String(diff);
      comparisons.push(`${slot}: ilvl ${item.itemLevel} vs ${eq.itemLevel} (${sign}, ${eq.name})`);
    } else {
      comparisons.push(`${slot}: wearing ${eq.name}`);
    }
  }
  return comparisons.length ? comparisons.join('; ') : undefined;
}

export function toolInspectItems(args, { sections, db, prices }) {
  if (!db) return 'game database: not yet indexed from the local game files.';
  const player = buildPlayerProfile(sections, db);
  const hasBagGroup = typeof args?.bagGroup === 'string' && args.bagGroup.trim().length > 0;
  const hasItemIds = Array.isArray(args?.itemIds) && args.itemIds.length > 0;
  const defaultLimit = hasBagGroup ? MAX_BULK_ITEMS : hasItemIds ? Math.min(args.itemIds.length, MAX_BULK_ITEMS) : 12;
  const limit = Math.min(Math.max(Number(args?.limit) || defaultLimit, 1), MAX_BULK_ITEMS);

  const ids = [];
  const seen = new Set();
  const addId = (id) => {
    const n = Number(id);
    if (n > 0 && !seen.has(n) && ids.length < limit) { seen.add(n); ids.push(n); }
  };

  if (hasItemIds) {
    for (const id of args.itemIds) addId(id);
  }

  if (typeof args?.query === 'string' && args.query.trim()) {
    for (const it of db.findItems(args.query.trim(), limit)) addId(it.itemId);
  }

  if (hasBagGroup) {
    const group = args.bagGroup.toLowerCase().trim();
    const bagItems = [
      ...(Array.isArray(sections.stacks) ? sections.stacks : []),
      ...(Array.isArray(sections.gearInBags) ? sections.gearInBags : []),
      ...(Array.isArray(sections.inventory) ? sections.inventory : []),
    ];
    for (const entry of bagItems) {
      const id = Array.isArray(entry) ? Number(entry[0]) : Number(entry?.itemId);
      if (!id || seen.has(id)) continue;
      const info = db.getItem(id);
      const isQuest = Boolean(entry?.isQuestItem || entry?.questId || info?.bonding === 'quest_item' || info?.classId === 12 || info?.startQuestId);
      const isBoe = info?.bonding === 'bind_on_equip';
      const isReagent = info?.classId === 7 || db.getRecipesForReagent(id).length > 0;
      if (group === 'all' || (group === 'quest' && isQuest) || (group === 'boe' && isBoe) || (group === 'reagents' && isReagent)) {
        addId(id);
      }
    }
  }

  if (!ids.length) {
    return 'inspect_items: no matching items found. Pass bagGroup ("all", "quest", "reagents", "boe"), itemIds (array), or query.';
  }

  const eqMap = equippedBySlot(sections);
  const compactTriage = args?.detailed !== true && (hasBagGroup || ids.length > 10);
  const results = [];
  const buckets = {
    safeToDiscard: [],
    vendorJunk: [],
    sellOnAh: [],
    keepQuest: [],
    keepProfession: [],
    gearInBags: [],
    other: [],
  };

  for (const id of ids) {
    const item = db.getItem(id);
    if (!item) {
      const miss = { itemId: id, missing: true, locked: db.isLocked('ItemSparse', id) };
      if (compactTriage) buckets.other.push(miss);
      else results.push(miss);
      continue;
    }

    const effects = compactTriage ? [] : db.getItemEffects(id);
    const questLinks = db.getQuestsForItem(id);
    const startsQuestId = item.startQuestId || questLinks.find((q) => q.relation === 'starts')?.quest_id || 0;

    // Group related quests by questId + evaluate live status for this player
    const byQuest = new Map();
    if (startsQuestId > 0) byQuest.set(startsQuestId, new Set(['starts']));
    for (const ql of questLinks) {
      if (!byQuest.has(ql.quest_id)) byQuest.set(ql.quest_id, new Set());
      byQuest.get(ql.quest_id).add(ql.relation);
    }

    const quests = [];
    for (const [qid, rels] of byQuest) {
      const q = db.getQuest(qid);
      const elig = q ? evaluateQuestEligibility(q, player, db) : { status: player.completed.has(qid) ? 'completed' : player.active.has(qid) ? 'active' : 'unknown' };
      quests.push({
        questId: qid,
        name: q?.name || `Quest #${qid}`,
        level: q?.questLevel || undefined,
        relations: [...rels],
        status: elig.status,
      });
    }

    // Recipes using this item as a reagent
    const recipes = db.getRecipesForReagent(id);
    const yourProfRecipes = [];
    let otherProfCount = 0;
    for (const r of recipes) {
      const known = player.skillById.has(r.skillLineId) || (r.skillName && player.skillByName.has(normalizeText(r.skillName).trim()));
      if (known) {
        yourProfRecipes.push({
          spellId: r.spellId, name: r.name, profession: r.skillName,
          minSkill: r.minSkill, reagentCount: r.reagentCount,
          ...(r.createdItemId ? { creates: { itemId: r.createdItemId, name: r.createdItemName } } : {}),
        });
      } else {
        otherProfCount++;
      }
    }

    // Auctionator price summary if available
    let ahPrice = null;
    if (prices) {
      const p = lookupPrices(prices, { itemIds: [id], limit: 1 });
      const rec = p?.items?.[0];
      if (rec?.entries?.length) {
        ahPrice = { realm: p.realm, cheapest: rec.entries[0].price, quantity: rec.entries[0].quantity, ageDays: rec.entries[0].ageDays };
      }
    }

    // Deterministic discard verdict
    const activeQuests = quests.filter((q) => q.status === 'active' && !q.relations.every((r) => r === 'reward'));
    const uncompletedStarter = quests.find((q) => q.relations.includes('starts') && q.status !== 'completed' && q.status !== 'inaccessible');
    const futureNeeded = quests.filter((q) => !q.relations.every((r) => r === 'reward') && (q.status === 'available' || q.status === 'likely_available' || q.status === 'locked'));
    const allNeededCompleted = quests.length > 0 && quests.filter((q) => !q.relations.every((r) => r === 'reward')).every((q) => q.status === 'completed' || q.status === 'inaccessible');

    let discardVerdict;
    if (activeQuests.length) {
      discardVerdict = { verdict: 'keep_active_quest', reason: `Needed for active quest(s): ${activeQuests.map((q) => q.name).join(', ')}.` };
    } else if (uncompletedStarter) {
      discardVerdict = { verdict: 'keep_starts_quest', reason: `Starts uncompleted quest "${uncompletedStarter.name}" (#${uncompletedStarter.questId}, status: ${uncompletedStarter.status}).` };
    } else if (futureNeeded.length) {
      discardVerdict = { verdict: 'keep_future_quest', reason: `Needed for uncompleted quest(s): ${futureNeeded.slice(0, 3).map((q) => `${q.name} (${q.status})`).join(', ')}.` };
    } else if (allNeededCompleted && (item.bonding === 'quest_item' || item.classId === 12)) {
      discardVerdict = { verdict: 'safe_to_discard', reason: 'All quests using this quest item are already completed (or not available to your faction/class).' };
    } else if (yourProfRecipes.length) {
      discardVerdict = { verdict: 'keep_profession_reagent', reason: `Used in ${yourProfRecipes.length} recipe(s) for your profession(s) (e.g. ${yourProfRecipes.slice(0, 3).map((r) => r.name).join(', ')}).` };
    } else if (ahPrice) {
      discardVerdict = { verdict: 'sell_on_ah', reason: `No uncompleted quests require it; listed on AH (${ahPrice.realm}) from ${ahPrice.cheapest}.` };
    } else if (otherProfCount > 0 && item.bonding !== 'bind_on_pickup') {
      discardVerdict = { verdict: 'tradeable_reagent', reason: `Used in ${otherProfCount} recipe(s) for other professions; consider selling on AH rather than vendoring.` };
    } else if (item.quality === 'poor') {
      discardVerdict = { verdict: 'vendor_junk', reason: `Poor quality junk item; vendor for ${money(item.sellPrice) || '0c'}.` };
    } else {
      discardVerdict = { verdict: 'no_quest_requirement', reason: 'Not required for any known quest or your professions.' };
    }

    const vsEquipped = item.equipSlot ? compareVsEquipped(item, eqMap) : undefined;
    const inBags = player.bagCounts.get(id) || 0;
    const vendorSell = money(item.sellPrice) || '0c';

    if (compactTriage) {
      const slim = {
        itemId: item.itemId,
        name: item.name,
        ...(inBags ? { count: inBags } : {}),
        ...(item.quality && item.quality !== 'common' ? { quality: item.quality } : {}),
        ...(item.bonding !== 'none' ? { bonding: item.bonding } : {}),
        ...(item.sellPrice ? { vendorSell } : {}),
        ...(ahPrice ? { ahPrice: ahPrice.cheapest } : {}),
        ...(vsEquipped ? { vsEquipped } : {}),
        verdict: discardVerdict.verdict,
        reason: discardVerdict.reason,
      };
      const v = discardVerdict.verdict;
      if (v === 'safe_to_discard') buckets.safeToDiscard.push(slim);
      else if (v === 'vendor_junk') buckets.vendorJunk.push(slim);
      else if (v === 'keep_active_quest' || v === 'keep_starts_quest' || v === 'keep_future_quest') buckets.keepQuest.push(slim);
      else if (v === 'keep_profession_reagent') buckets.keepProfession.push(slim);
      else if (item.equipSlot) buckets.gearInBags.push(slim);
      else if (v === 'sell_on_ah' || v === 'tradeable_reagent') buckets.sellOnAh.push(slim);
      else buckets.other.push(slim);
      continue;
    }

    const sources = db.getItemSources(id);
    results.push({
      itemId: item.itemId,
      name: item.name,
      quality: item.quality,
      type: item.type,
      bonding: item.bonding,
      ...(item.itemLevel ? { itemLevel: item.itemLevel } : {}),
      ...(item.reqLevel ? { reqLevel: item.reqLevel } : {}),
      ...(item.equipSlot ? { equipSlot: item.equipSlot, slots: item.slots } : {}),
      ...(vsEquipped ? { vsEquipped } : {}),
      ...(item.stats ? { stats: item.stats } : {}),
      ...(item.weaponSpeed ? { weaponSpeed: item.weaponSpeed } : {}),
      ...(item.description ? { description: item.description } : {}),
      ...(effects.length ? { effects: effects.map((e) => ({ trigger: e.trigger, spell: e.spellName, description: e.description })) } : {}),
      vendorSell,
      ...(ahPrice ? { ahPrice } : {}),
      inBags,
      inBank: Math.max(0, (player.totalCounts.get(id) || 0) - inBags),
      ...(quests.length ? { quests } : {}),
      ...(yourProfRecipes.length ? { usedInYourRecipes: yourProfRecipes.slice(0, 8) } : {}),
      ...(otherProfCount ? { usedInOtherProfessionRecipesCount: otherProfCount } : {}),
      ...(sources?.npcDrops?.length ? { droppedByNpcs: sources.npcDrops.slice(0, 5).map((nid) => formatNpcSummary(nid, db)) } : {}),
      ...(sources?.vendors?.length ? { soldByVendors: sources.vendors.slice(0, 5).map((nid) => formatNpcSummary(nid, db)) } : {}),
      discardVerdict,
    });
  }

  if (compactTriage) {
    const nonEmpty = Object.fromEntries(Object.entries(buckets).filter(([, arr]) => arr.length > 0));
    return `inspect_items triage (${ids.length} items scanned in one call)\n${JSON.stringify({
      mode: 'triage',
      scannedCount: ids.length,
      ...nonEmpty,
    })}`;
  }

  return `inspect_items (${results.length} item${results.length === 1 ? '' : 's'})\n${JSON.stringify({ items: results })}`;
}

// --- Tool 2: inspect_quest ---------------------------------------------------------------------

function walkQuestChain(rootId, db, player, maxNodes = 30) {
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

  // Walk downstream follow-ups (BFS over quest_edges)
  const downSeen = new Set([rootId]);
  const downQueue = [rootId];
  let totalRemainingXp = 0;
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
        totalRemainingXp += dq.xp || 0;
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
      notableRewards: rewardItems.slice(0, 10),
    },
  };
}

export function toolInspectQuest(args, { sections, db }) {
  if (!db) return 'game database: not yet indexed.';
  const player = buildPlayerProfile(sections, db);

  let q = null;
  let candidates = [];
  if (args?.questId) {
    q = db.getQuest(Number(args.questId));
  } else if (typeof args?.query === 'string' && args.query.trim()) {
    candidates = db.findQuests(args.query.trim(), 10);
    // Prefer quests eligible/relevant to player's faction, or active in log
    candidates.sort((a, b) => {
      const score = (x) => {
        let s = 0;
        if (player.active.has(x.id)) s += 100;
        const elig = evaluateQuestEligibility(x, player, db);
        if (elig.status !== 'inaccessible') s += 20;
        if (normalizeText(x.name).trim() === normalizeText(args.query).trim()) s += 50;
        return s;
      };
      return score(b) - score(a);
    });
    q = candidates[0] || null;
  }

  if (!q) {
    return `inspect_quest: no quest found for ${args?.questId ? `#${args.questId}` : JSON.stringify(args?.query || '')}. (Quest database requires QuestieDB installed.)`;
  }

  const eligibility = evaluateQuestEligibility(q, player, db);
  const mechanics = analyzeQuestMechanics(q, db);
  const area = q.zoneOrSort > 0 ? db.getArea(q.zoneOrSort) : null;
  const rewards = db.getItemsForQuest(q.id)
    .filter((r) => r.relation === 'reward')
    .map((r) => ({ itemId: r.item_id, name: r.item_name || `Item #${r.item_id}` }));
  const chain = args?.includeChain === false ? null : walkQuestChain(q.id, db, player);

  const out = {
    questId: q.id,
    name: q.name,
    level: q.questLevel,
    reqLevel: q.reqLevel,
    ...(q.xp ? { xp: q.xp } : {}),
    ...(area ? { zone: area.name } : {}),
    ...(q.objectivesText?.length ? { objectivesText: q.objectivesText } : {}),
    eligibility,
    ...(q.startedBy?.npcs?.length ? { startedByNpcs: q.startedBy.npcs.slice(0, 5).map((id) => formatNpcSummary(id, db)) } : {}),
    ...(q.startedBy?.items?.length ? { startedByItems: q.startedBy.items.map((id) => ({ itemId: id, name: db.getItem(id)?.name || `Item #${id}` })) } : {}),
    ...(q.finishedBy?.npcs?.length ? { finishedByNpcs: q.finishedBy.npcs.slice(0, 5).map((id) => formatNpcSummary(id, db)) } : {}),
    ...(rewards.length ? { rewardItems: rewards } : {}),
    ...(q.exclusiveTo?.length ? { exclusiveTo: q.exclusiveTo.map((id) => ({ questId: id, name: db.getQuest(id)?.name || `Quest #${id}`, completed: player.completed.has(id) })) } : {}),
    mechanics,
    ...(chain ? { chain } : {}),
    ...(candidates.length > 1 ? { otherMatches: candidates.slice(1, 5).map((c) => ({ questId: c.id, name: c.name, level: c.questLevel })) } : {}),
  };

  return `inspect_quest (#${q.id} ${q.name})\n${JSON.stringify(out)}`;
}

// --- Tool 3: check_quest_eligibility -----------------------------------------------------------

export function toolCheckQuestEligibility(args, { sections, db }) {
  if (!db) return 'game database: not yet indexed.';
  const player = buildPlayerProfile(sections, db);

  // Mode 1: Check a specific quest
  if (args?.questId || (typeof args?.query === 'string' && args.query.trim() && !args?.npcId)) {
    let q = args?.questId ? db.getQuest(Number(args.questId)) : null;
    let matches = [];
    if (!q && args?.query) {
      matches = db.findQuests(args.query.trim(), 8);
      q = matches.find((c) => evaluateQuestEligibility(c, player, db).status !== 'inaccessible') || matches[0] || null;
    }
    if (!q) {
      return `check_quest_eligibility: quest not found for ${args?.questId ? `#${args.questId}` : JSON.stringify(args?.query || '')}.`;
    }
    const check = evaluateQuestEligibility(q, player, db);
    const out = {
      questId: q.id,
      name: q.name,
      level: q.questLevel,
      reqLevel: q.reqLevel,
      ...check,
      ...(q.startedBy?.npcs?.length ? { startedByNpcs: q.startedBy.npcs.slice(0, 5).map((id) => formatNpcSummary(id, db)) } : {}),
      ...(q.startedBy?.items?.length ? { startedByItems: q.startedBy.items.map((id) => ({ itemId: id, name: db.getItem(id)?.name || `Item #${id}` })) } : {}),
      ...(matches.length > 1 ? { otherMatches: matches.slice(1, 5).map((m) => ({ questId: m.id, name: m.name, level: m.questLevel })) } : {}),
    };
    return `check_quest_eligibility (#${q.id} ${q.name})\n${JSON.stringify(out)}`;
  }

  // Mode 2: Check all quests offered by an NPC (by npcId, npcName, or current target/open window)
  let npc = null;
  const npcId = Number(args?.npcId) || sections.screen?.gossip?.npcId || sections.screen?.questGreeting?.npcId || sections.target?.npcId || 0;
  if (npcId > 0) npc = db.getNpc(npcId);
  if (!npc && typeof args?.npcName === 'string' && args.npcName.trim()) {
    npc = db.findNpcs(args.npcName.trim(), 5)[0] || null;
  }
  if (!npc) {
    return 'check_quest_eligibility: provide questId, query, npcId, or npcName (or target/open an NPC in game).';
  }

  const offered = [];
  const blocked = [];
  const completed = [];
  const active = [];
  for (const qid of npc.questStarts || []) {
    const q = db.getQuest(qid);
    if (!q) continue;
    const res = evaluateQuestEligibility(q, player, db);
    const entry = { questId: q.id, name: q.name, level: q.questLevel, status: res.status, ...(res.reasons ? { reasons: res.reasons } : {}), ...(res.warnings ? { warnings: res.warnings } : {}) };
    if (res.status === 'completed') completed.push(entry);
    else if (res.status === 'active') active.push(entry);
    else if (res.eligible) offered.push(entry);
    else blocked.push(entry);
  }

  return `check_quest_eligibility (NPC #${npc.id} ${npc.name})\n${JSON.stringify({
    npc: formatNpcSummary(npc.id, db),
    shouldOfferNow: offered,
    blocked,
    active,
    completedCount: completed.length,
    completed: completed.slice(0, 15),
  })}`;
}

// --- Tool 4: find_recipes ----------------------------------------------------------------------

export function toolFindRecipes(args, { sections, db, prices }) {
  if (!db) return 'game database: not yet indexed.';
  const player = buildPlayerProfile(sections, db);
  const bagCounts = args?.includeBank ? player.totalCounts : player.bagCounts;
  const limit = Math.min(Math.max(Number(args?.limit) || 20, 1), 40);

  let recipes = [];
  if (args?.reagentItemId || (typeof args?.reagentQuery === 'string' && args.reagentQuery.trim())) {
    const rid = Number(args?.reagentItemId) || db.findItems(args.reagentQuery.trim(), 1)[0]?.itemId;
    if (!rid) return `find_recipes: no reagent item found for ${JSON.stringify(args?.reagentQuery || args?.reagentItemId)}.`;
    recipes = db.getRecipesForReagent(rid);
  } else if (typeof args?.profession === 'string' && args.profession.trim()) {
    const q = normalizeText(args.profession).trim();
    const sl = db.getSkillLines().find((s) => normalizeText(s.name).trim().includes(q));
    if (!sl) return `find_recipes: no skill line matches "${args.profession}".`;
    recipes = db.getRecipesBySkill(sl.id);
  } else {
    // Default to player's known professions
    for (const [slId] of player.skillById) {
      recipes.push(...db.getRecipesBySkill(slId));
    }
  }

  if (typeof args?.profession === 'string' && args.profession.trim() && (args?.reagentItemId || args?.reagentQuery)) {
    const q = normalizeText(args.profession).trim();
    recipes = recipes.filter((r) => normalizeText(r.skillName || '').includes(q));
  }

  const enriched = [];
  for (const r of recipes) {
    const prof = player.skillById.get(r.skillLineId) || (r.skillName ? player.skillByName.get(normalizeText(r.skillName).trim()) : null);
    const rank = prof?.rank ?? null;
    let color = null;
    if (rank !== null) {
      if (rank < r.minSkill) color = 'too_low';
      else if (r.greySkill > 0 && rank >= r.greySkill) color = 'grey';
      else if (r.yellowSkill > 0 && rank >= r.yellowSkill) color = r.greySkill > r.yellowSkill && rank >= Math.floor((r.yellowSkill + r.greySkill) / 2) ? 'green' : 'yellow';
      else color = 'orange';
    }
    if (args?.skillUpOnly && (color === 'grey' || color === 'too_low')) continue;

    let canMake = r.reagents?.length ? Infinity : 0;
    const reagentList = [];
    for (const [rid, need] of r.reagents || []) {
      const have = bagCounts.get(rid) || 0;
      canMake = Math.min(canMake, Math.floor(have / need));
      reagentList.push({ itemId: rid, name: db.getItem(rid)?.name || `Item #${rid}`, need, have });
    }
    if (!Number.isFinite(canMake)) canMake = 0;
    if (args?.craftableNow && canMake <= 0) continue;

    let outputAh = null;
    if (prices && r.createdItemId) {
      const p = lookupPrices(prices, { itemIds: [r.createdItemId], limit: 1 });
      const rec = p?.items?.[0];
      if (rec?.entries?.length) outputAh = rec.entries[0].price;
    }

    enriched.push({
      spellId: r.spellId,
      name: r.name,
      profession: r.skillName,
      minSkill: r.minSkill,
      yellowSkill: r.yellowSkill || undefined,
      greySkill: r.greySkill || undefined,
      ...(color ? { difficulty: color } : {}),
      canMake,
      ...(r.createdItemId ? { creates: { itemId: r.createdItemId, name: r.createdItemName, count: r.createdCount || 1, ...(outputAh ? { ahPrice: outputAh } : {}) } } : {}),
      reagents: reagentList,
    });
  }

  // Sort craftable & skill-up recipes first
  const diffOrder = { orange: 0, yellow: 1, green: 2, grey: 3, too_low: 4 };
  enriched.sort((a, b) => (b.canMake > 0 ? 1 : 0) - (a.canMake > 0 ? 1 : 0)
    || (diffOrder[a.difficulty] ?? 5) - (diffOrder[b.difficulty] ?? 5)
    || a.minSkill - b.minSkill);

  return `find_recipes (${Math.min(enriched.length, limit)} of ${enriched.length} matching)\n${JSON.stringify({
    recipes: enriched.slice(0, limit),
    totalMatched: enriched.length,
  })}`;
}
