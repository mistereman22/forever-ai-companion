// Answer sanitization (cleanAnswer / plainAnswer), structural prompt invariants,
// cache-friendly ordering, and message framing (buildMessages).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMessages, buildSystem, cleanAnswer, flattenPrompt, LENGTH_REMINDER, MAX_PROMPT_TURNS, plainAnswer,
} from '../src/prompt.js';

test('cleanAnswer strips markdown, links, source lists, emoji, tables, and maps non-WoW Unicode symbols', () => {
  const md = '## Ruta\n**Minas de la Muerte** 🗡️ es tu mejor opción.\n* Ve a `Páramos de Poniente (42, 72)`\n\n\n\nSuerte';
  assert.equal(cleanAnswer(md), 'Ruta\nMinas de la Muerte  es tu mejor opción.\n- Ve a Páramos de Poniente (42, 72)\n\nSuerte');

  const withLinks = 'La entrada está en Tuercespina (21, 28), según [Warcraft Tavern](https://www.warcrafttavern.com/forever/guides/x/).\n\nFuentes:\n- [Guía](https://example.com)';
  assert.equal(cleanAnswer(withLinks), 'La entrada está en Tuercespina (21, 28), según Warcraft Tavern.');
  assert.equal(cleanAnswer('Mira https://wowhead.com/quest=70 para más.'), 'Mira para más.');

  assert.equal(
    cleanAnswer('Use *Aimed Shot* first.\n| Stat | Value |\n| --- | --- |\n| Agi | 12 |'),
    'Use Aimed Shot first.\n- Stat: Value\n- Agi: 12',
  );
  assert.equal(
    cleanAnswer('MH → OH (≈+4%, hit ≥ 9%, crit ≤ 30%, −2 sta, A ↔ B, x ≠ y)'),
    'MH -> OH (~+4%, hit >= 9%, crit <= 30%, -2 sta, A <-> B, x != y)',
  );
});

test('item and waypoint marks survive cleanAnswer and render cleanly in plainAnswer', () => {
  const way = cleanAnswer('Geh zu **Rok Orhan** {{way:Feralas|73.6|45.0|Rok Orhan}} oder {{way:Feralas|75|44.2|}}.');
  assert.equal(way, 'Geh zu Rok Orhan {{way:Feralas|73.6|45.0|Rok Orhan}} oder {{way:Feralas|75|44.2|}}.');
  assert.equal(plainAnswer(way), 'Geh zu Rok Orhan Rok Orhan (73.6, 45.0) oder Feralas (75.0, 44.2).');
  assert.equal(plainAnswer('{{way:Feralas|x|y|Ort}} {{way:Feralas||45|Ort}}'), 'Feralas|x|y|Ort Feralas||45|Ort',
    'malformed marks are shown as-is rather than dropped');

  const items = cleanAnswer('**Equípate** {{item:9999|Anillo del alba}} y vende {{item:858|Poción de sanación inferior}}.');
  assert.equal(items, 'Equípate {{item:9999|Anillo del alba}} y vende {{item:858|Poción de sanación inferior}}.');
  assert.equal(plainAnswer(items), 'Equípate [Anillo del alba] y vende [Poción de sanación inferior].');
  assert.equal(plainAnswer('sin objetos {llaves}'), 'sin objetos {llaves}');
});

test('buildSystem preserves cache-friendly static prefix, injects server knowledge, and never leaks tool names when off', () => {
  const inlineSys = buildSystem('Server fact', { lang: 'en', contextTools: false });
  assert.ok(inlineSys.includes('Server fact'));
  assert.doesNotMatch(inlineSys, /\bget_spells\b|\bget_macros\b|\binspect_items\b|\bcompare_gear\b/, 'no tool names leaked when tools are off');

  // Language guidance follows lang or client locale without cross-language leakage.
  const esFromLang = buildSystem('', { lang: 'es' });
  const esFromLocale = buildSystem('', { client: { locale: 'esMX' } });
  const de = buildSystem('', { lang: 'de' });
  assert.notEqual(inlineSys, esFromLang);
  assert.notEqual(inlineSys, de);
  assert.equal(esFromLang.includes('Spanish'), true);
  assert.equal(esFromLocale.includes('Spanish'), true);
  assert.equal(de.includes('German'), true);

  // Static prefix (toolsSection, base guide, Server knowledge) precedes dynamic per-question topics.
  const toolSys = buildSystem('Custom rule', {
    lang: 'en',
    contextTools: true,
    toolsSection: '## Character data tools\n- get_gear: equipped gear.',
    question: 'Where is the Hall of Thanes?',
  });
  const idxTools = toolSys.indexOf('## Character data tools');
  const idxBase = toolSys.indexOf('<forever-guide>');
  const idxServer = toolSys.indexOf('Custom rule');
  const idxDynamic = toolSys.lastIndexOf('<forever-guide>');
  assert.ok(idxTools >= 0 && idxTools < idxBase && idxBase < idxServer);
  if (idxDynamic !== idxBase) assert.ok(idxServer < idxDynamic, 'dynamic topics come after static prefix');
});

test('buildMessages caps long history, prioritizes open screen, omits LENGTH_REMINDER for proactive tips, and flattenPrompt skips null system', () => {
  const longTurns = Array.from({ length: 20 }, (_, i) => ({ q: `q${i}`, a: `a${i}` }));
  const msgs = buildMessages({ question: 'now?', session: longTurns, context: { character: { name: 'S' } } });
  assert.equal(msgs.length, MAX_PROMPT_TURNS * 2 + 1);
  assert.equal(msgs[0].content, `q${20 - MAX_PROMPT_TURNS}`);

  const ordered = buildMessages({
    question: 'buy?',
    context: { character: { name: 'S' }, quests: [{ id: 1 }], gear: [{ slot: 'head' }], screen: { merchant: { npc: 'Bob' } } },
  }).at(-1).content;
  assert.ok(ordered.indexOf('"screen"') < ordered.indexOf('"quests"'));

  const tip = buildMessages({ question: 'Level 10', proactive: { kind: 'level' }, context: { character: { name: 'S' } } });
  assert.ok(!tip[0].content.includes(LENGTH_REMINDER));

  assert.ok(!flattenPrompt(null, [{ role: 'user', content: 'hola' }]).startsWith('null'));
});
