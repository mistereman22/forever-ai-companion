// Context data plane (context-tools.js) and the inline-vs-tools fork in buildMessages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages, coreContext } from '../src/prompt.js';
import {
  anthropicTools, buildSnapshot, buildSystemSection, contextServer, openaiTools, TOOL_DEFS, TOOL_NAMES, TOOL_SECTIONS,
} from '../src/context-tools.js';
import { parseTopics } from '../src/guide.js';
import { supportsContextTools } from '../src/providers.js';

const daysAgoAt = (now, n) => {
  const d = new Date(now.getTime() - n * 86400000);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const NOW = new Date('2026-12-04T12:00:00');

const fixtureReq = (over = {}) => ({
  id: 'r1',
  charKey: 'Sharp-Forever',
  lang: 'en',
  question: 'What can I craft?',
  history: [{ q: 'hi', a: 'hello' }],
  context: {
    character: { name: 'Sharp', class: 'Hunter', level: 24 },
    position: { zone: 'Duskwood', x: 44, y: 2 },
    quests: [{ id: 1, title: 'Wolves' }],
    questRewards: [{ id: 1, xp: 500, items: [{ itemId: 12, name: 'Sharp Sword' }] }],
    gear: [{ slot: 'MainHand', name: 'Sharp Sword' }],
    skills: [{ name: 'Bows', level: 150, cap: 180 }],
    gearInBags: [{ name: 'Worn Shortsword', equipSlot: 'INVTYPE_MAINHAND', itemId: 25 }],
    stacks: [{ name: 'Linen Cloth', count: 4, quality: 'common', type: 'Tela' }],
    bank: { seenAt: daysAgoAt(NOW, 3), items: [{ name: 'Copper Ore', count: 5 }] },
    professions: [{ name: 'Leatherworking', level: 150 }],
    knownRecipes: [{ profession: 'Leatherworking', recipes: [] }],
    pet: { name: 'Fang', level: 23, family: 'Wolf' },
    reputations: [{ name: 'Stormwind', standing: 'Friendly' }],
    currencies: [{ name: 'Copper', count: 100 }],
    lockouts: [],
    spells: [{ tab: 'Beast Mastery', spells: ['Growl'] }],
    actionBars: [{ bar: 1, slots: ['Growl'] }],
    spellsNotOnBars: [],
    macros: [
      { name: 'WWCP Burst', icon: 'Spell_Holy_HolySmite', body: '#showtooltip\n/cast Growl', scope: 'account', keybinding: '1' },
      { name: 'Pet Attack', icon: 'Ability_Hunter_Pet_Bite', body: '/petattack', scope: 'char' },
    ],
    beastTraining: { seenAt: daysAgoAt(NOW, 1), abilities: [{ name: 'Bite' }] },
    stable: { seenAt: daysAgoAt(NOW, 9), pets: [{ name: 'Sleepy' }] },
    knownFlightPaths: ['Stormwind', 'Ironforge'],
    recentlyCompletedQuests: [{ id: 99, title: 'Done Deal' }],
  },
  ...over,
});

const server = (req = fixtureReq(), over = {}) => contextServer(req, { now: NOW, ...over });

const TOPICS = parseTopics(`date = "2026-11-15"
gameVersion = "1.60.1"
build = 70938

[[sections]]
id = "wailing-caverns"
title = "The Wailing Caverns (es: Cuevos de los Lamentos)"
keywords = ["wailing caverns", "wc", "cuevos de los lamentos"]
body = '''
- Level 17-24. Entrance in the Barrens.
'''

[[sections]]
id = "gnomeregan"
title = "Gnomeregan"
keywords = ["gnomeregan", "gnomer"]
body = '''
- Level 29-38.
'''`);

test('tool definitions expose valid schemas for both Anthropic and OpenAI adapters', () => {
  assert.ok(TOOL_DEFS.length > 0);
  assert.equal(TOOL_SECTIONS.get_prices, undefined, 'get_prices reads disk store, not addon sections');
  for (const d of TOOL_DEFS) {
    assert.ok(d.name && d.description && d.summary, `${d.name}: name, description and summary`);
    assert.equal(d.parameters.type, 'object');
  }
  assert.deepEqual(anthropicTools().map((t) => t.name), TOOL_NAMES);
  assert.ok(anthropicTools().every((t) => t.input_schema.type === 'object'));
  assert.deepEqual(openaiTools().map((t) => t.function.name), TOOL_NAMES);
  assert.ok(openaiTools().every((t) => t.function.parameters.type === 'object'));
});

test('buildSnapshot and coreContext isolate inline core and never leak diagnostics', () => {
  const snap = buildSnapshot(fixtureReq());
  assert.equal(snap.charKey, 'Sharp-Forever');
  assert.equal(snap.reqId, 'r1');
  assert.equal(snap.lang, 'en');
  assert.deepEqual(Object.keys(snap.inlineCore).sort(), ['character', 'position']);
  assert.equal(snap.sections.quests.length, 1);
  assert.equal(snap.history, undefined);
  assert.deepEqual(buildSnapshot({ id: 'r2' }).sections, {});

  const core = coreContext({ localTime: 'x', character: { name: 'S' }, quests: [], serverTime: 'y', diagnostics: { a: 1 } });
  assert.deepEqual(Object.keys(core), ['character', 'localTime', 'serverTime']);
  assert.equal(core.diagnostics, undefined);
  assert.deepEqual(coreContext(null), {});
});

test('each section tool serves its assigned sections, handles missing sections, and ignores unknown tools', async () => {
  const s = server();
  assert.deepEqual(Object.keys(JSON.parse((await s.call('get_inventory')).split('\n')[1])).sort(), ['gearInBags', 'stacks']);
  assert.deepEqual(Object.keys(JSON.parse((await s.call('get_quests')).split('\n')[1])).sort(), ['questRewards', 'quests', 'recentlyCompletedQuests']);
  assert.deepEqual(Object.keys(JSON.parse((await s.call('get_gear')).split('\n')[1])).sort(), ['gear', 'skills']);
  assert.deepEqual(JSON.parse((await s.call('get_travel')).split('\n')[1]).knownFlightPaths, ['Stormwind', 'Ironforge']);
  assert.deepEqual(Object.keys(JSON.parse((await s.call('get_reputation')).split('\n')[1])).sort(), ['currencies', 'lockouts', 'reputations']);
  assert.deepEqual(Object.keys(JSON.parse((await s.call('get_spells')).split('\n')[1])).sort(), ['actionBars', 'spells', 'spellsNotOnBars']);

  const missing = await server(fixtureReq({ context: { character: { name: 'Sharp' } } })).call('get_pet');
  assert.ok(!missing.includes('{'), 'absent section returns message without JSON payload');

  const fresh = server();
  const unknown = await fresh.call('get_not_a_tool');
  assert.ok(unknown.includes('get_not_a_tool'));
  assert.deepEqual(fresh.stats(), { calls: 0, bytes: 0 });
});

test('seenAt and staleResolved propagate to tool headers, context index, manifest, and inline messages', async () => {
  const req = fixtureReq({ staleResolved: ['bank', 'macros', 'knownRecipes'] });
  req.context.knownRecipes = [{ profession: 'Alchemy', seenAt: daysAgoAt(NOW, 2), recipes: [] }];
  const s = server(req, { topics: TOPICS });

  assert.match(await s.call('get_bank'), /3 days ago/);
  assert.match(await s.call('get_bank'), /outdated/i);
  assert.match(await s.call('get_pet'), /1 day ago[\s\S]*9 days ago/);
  assert.match(await s.call('get_professions'), /2 days ago/);
  assert.match(await s.call('get_professions'), /outdated/i);

  const index = await s.call('get_context_index');
  assert.ok(index.includes('get_bank') && index.includes('3 days ago') && /outdated/i.test(index));
  assert.ok(!/character:|position:|screen:/.test(index), 'inline core sections omitted from pull index');

  const manifest = s.manifest();
  assert.ok(manifest.includes('get_professions') && manifest.includes('get_bank') && manifest.includes('get_guide_topic'));

  // Inline mode notes stale sections; contextTools mode omits the inline note.
  const inlineMsg = buildMessages(fixtureReq({ staleResolved: ['bank'] })).at(-1).content;
  assert.match(inlineMsg, /out of date.*bank/i);
  assert.ok(!buildMessages(fixtureReq()).at(-1).content.includes('out of date'));
  assert.ok(!buildMessages(fixtureReq({ staleResolved: ['bank'] }), { contextTools: true }).at(-1).content.includes('out of date'));
});

test('name filters narrow inventory, bank, and macros while preserving metadata', async () => {
  const req = fixtureReq({
    context: {
      character: { name: 'S' },
      stacks: [{ name: 'Wool Cloth', count: 20 }, { name: 'Copper Ore', count: 5 }],
      bank: { seenAt: daysAgoAt(NOW, 3), items: [{ name: 'Wool Cloth', count: 40 }, { name: 'Iron Ore', count: 12 }] },
      macros: [
        { name: 'WWCP Burst', body: '/cast Growl', scope: 'account' },
        { name: 'Pet Attack', body: '/petattack', scope: 'char' },
      ],
    },
  });
  const s = server(req);

  const inv = JSON.parse((await s.call('get_inventory', { filter: 'ore' })).split('\n')[1]);
  assert.deepEqual(inv.stacks.map((e) => e.name), ['Copper Ore']);

  const bank = JSON.parse((await s.call('get_bank', { filter: 'wool' })).split('\n')[1]);
  assert.deepEqual(bank.bank.items.map((e) => e.name), ['Wool Cloth']);
  assert.equal(bank.bank.seenAt, req.context.bank.seenAt);

  const macro = JSON.parse((await s.call('get_macros', { filter: 'burst' })).split('\n')[1]);
  assert.deepEqual(macro.macros.map((m) => m.name), ['WWCP Burst']);

  const miss = await s.call('get_inventory', { filter: 'silithyst' });
  assert.ok(!miss.includes('{'));
});

test('get_professions filters by profession and difficulty and reports available professions on a miss', async () => {
  const req = fixtureReq();
  req.context.knownRecipes = [
    {
      profession: 'Alchemy',
      rank: 225,
      max: 300,
      seenAt: daysAgoAt(NOW, 2),
      recipes: [
        { name: 'Healing Potion', difficulty: 'orange', reagents: '1x Sungrass' },
        { name: 'Minor Seal', difficulty: 'grey' },
      ],
    },
    { profession: 'Cooking', rank: 150, max: 225, seenAt: daysAgoAt(NOW, 5), recipes: [{ name: 'Boiled Clams', difficulty: 'yellow' }] },
  ];
  const s = server(req);

  const alc = JSON.parse((await s.call('get_professions', { profession: 'alchemy' })).split('\n')[1]);
  assert.deepEqual(alc.knownRecipes.map((e) => e.profession), ['Alchemy']);
  assert.equal(alc.knownRecipes[0].recipes.length, 2);

  const orange = JSON.parse((await s.call('get_professions', { profession: 'Alchemy', difficulty: ['orange'] })).split('\n')[1]);
  assert.deepEqual(orange.knownRecipes[0].recipes.map((r) => r.name), ['Healing Potion']);

  const miss = await s.call('get_professions', { profession: 'enchanteering' });
  assert.ok(miss.includes('Alchemy') && miss.includes('Cooking'));
});

test('get_guide_topic returns fenced reference data, lists related topics, and handles misses', async () => {
  const multi = parseTopics(`date = "2026-12-01"
gameVersion = "1.60.1"

[[sections]]
id = "wailing-caverns"
title = "The Wailing Caverns"
keywords = ["wailing caverns", "wc"]
body = '''
- Level 17-24.
'''

[[sections]]
id = "macros-syntax"
title = "Macros: modern syntax"
keywords = ["macro", "macros"]
body = '''
- Use [@mouseover].
'''

[[sections]]
id = "macros-patterns"
title = "Macros: proven patterns"
keywords = ["macro", "macros", "mouseover"]
body = '''
- Common mouseover heal macros.
'''`);
  const s = server(fixtureReq(), { topics: multi });

  const hit = await s.call('get_guide_topic', { topic: 'wailing caverns' });
  assert.ok(hit.includes('<forever-guide>') && hit.includes('</forever-guide>'));
  assert.ok(hit.includes('Level 17-24'));

  const related = await s.call('get_guide_topic', { topic: 'macro' });
  assert.ok(related.includes('Macros: proven patterns'));

  const miss = await s.call('get_guide_topic', { topic: 'zzz nothing matches this' });
  assert.ok(miss.includes('The Wailing Caverns'));

  const noTopics = await server().call('get_guide_topic', { topic: 'wc' });
  assert.ok(!noTopics.includes('<forever-guide>'));
});

test('tool availability filters dynamically to present snapshot sections and data sources', () => {
  const full = buildSystemSection();
  for (const name of TOOL_NAMES) assert.ok(full.includes(`- ${name}: `), `${name} listed`);

  const withoutExtras = server().toolDefs().map((d) => d.name);
  assert.ok(withoutExtras.includes('get_context_index') && withoutExtras.includes('get_gear') && withoutExtras.includes('get_pet'));
  assert.ok(!withoutExtras.includes('get_prices') && !withoutExtras.includes('get_guide_topic') && !withoutExtras.includes('inspect_items'));

  const slim = server(fixtureReq({ context: { character: { name: 'Tank', class: 'Warrior' }, gear: [{ slot: 'head', name: 'Helm' }] } }));
  const slimNames = slim.toolDefs().map((d) => d.name);
  assert.ok(slimNames.includes('get_gear') && slimNames.includes('compare_gear') && slimNames.includes('search_wiki'));
  assert.ok(!slimNames.includes('get_pet') && !slimNames.includes('get_bank') && !slimNames.includes('get_quests'));
});

test('buildMessages inline-vs-tools fork and supportsContextTools provider gate', () => {
  const req = fixtureReq();
  const forked = buildMessages(req, { contextTools: true });
  assert.equal(forked.length, 3);
  const last = forked.at(-1).content;
  assert.ok(last.includes('"character"') && last.includes('"position"'));
  assert.ok(!last.includes('"quests"') && !last.includes('"bank"') && !last.includes('"knownFlightPaths"'));
  assert.ok(last.includes(req.question));

  const inline = buildMessages(req, { contextTools: false }).at(-1).content;
  assert.ok(inline.includes('"quests"') && inline.includes('"bank"'));
  assert.deepEqual(buildMessages(req), buildMessages(req, { contextTools: false }));

  assert.equal(supportsContextTools({ provider: 'anthropic', contextTools: true }), true);
  assert.equal(supportsContextTools({ provider: 'openai', contextTools: true }), true);
  assert.equal(supportsContextTools({ provider: 'claude-code', contextTools: true }), true);
  assert.equal(supportsContextTools({ provider: 'codex', contextTools: true }), true);
  assert.equal(supportsContextTools({ provider: 'antigravity', contextTools: true }), false);
  assert.equal(supportsContextTools({ provider: 'echo', contextTools: true }), false);
  assert.equal(supportsContextTools({ provider: 'anthropic', contextTools: false }), false);
  assert.equal(supportsContextTools({ provider: 'anthropic' }), false);
});
