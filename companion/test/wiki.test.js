// The Warcraft wiki tools (wiki.js): request shapes, response shaping and
// recovery, over a mocked fetch. Real traffic is rate limited by the module,
// so each test awaits one call's spacing naturally.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getWikiPage, searchWiki, serveWikiTool, WIKI_TOOLS } from '../src/wiki.js';

// The mocked fetch records each call and answers from `routes` (a URL string
// -> body). Bodies are the exact JSON shapes warcraft.wiki.gg returns.
const mockWiki = (routes) => {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    for (const [match, body] of Object.entries(routes)) {
      if (String(url).includes(match)) {
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 });
      }
    }
    return new Response(JSON.stringify({ error: { code: 'unmatched', info: 'no route in the test mock' } }), { status: 200 });
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
};

const SEARCH_BODY = {
  batchcomplete: true,
  query: {
    searchinfo: { totalhits: 686 },
    search: [
      { ns: 0, title: 'Wailing Caverns', pageid: 78912, wordcount: 2142, snippet: 'The <span class="searchmatch">Wailing</span> <span class="searchmatch">Caverns</span> is in the Northern Barrens, to the south of Crossroads' },
      { ns: 0, title: 'Adventurers Wanted: Wailing Caverns', pageid: 375448, wordcount: 217, snippet: 'Level: 17 (Requires 17) Type: Dungeon Hero&#039;s Call Board' },
    ],
  },
};

const SECTIONS_BODY = {
  parse: {
    title: 'Wailing Caverns',
    sections: [
      { index: '1', level: '2', line: 'History' },
      { index: '2', level: '3', line: 'Adventure Guide' },
      { index: '6', level: '2', line: 'Geography' },
    ],
  },
};

test('wiki tools: the names the data plane dispatches', () => {
  assert.deepEqual(WIKI_TOOLS, ['search_wiki', 'get_wiki_page']);
});

test('search_wiki: titles with clean snippets, asked in English over the right URL', async () => {
  const m = mockWiki({ 'list=search': SEARCH_BODY });
  try {
    const text = await searchWiki('Wailing Caverns');
    assert.match(text, /^Pages matching "Wailing Caverns" — read one with get_wiki_page:\n/);
    assert.ok(text.includes('- Wailing Caverns (2142 words): The Wailing Caverns is in the Northern Barrens'), 'searchmatch spans and entities stripped');
    assert.ok(text.includes("Hero's Call Board"), 'numeric entities decoded');
    const { url, init } = m.calls[0];
    assert.ok(url.startsWith('https://warcraft.wiki.gg/api.php?'), 'the wiki api on warcraft.wiki.gg');
    assert.ok(url.includes('srsearch=Wailing'), 'the phrase goes as srsearch');
    assert.ok(url.includes('srlimit=8'), 'default limit');
    assert.ok(url.includes('format=json') && url.includes('formatversion=2'));
    assert.match(init.headers['User-Agent'], /forever-ai-companion/, 'descriptive User-Agent per wiki.gg etiquette');
  } finally {
    m.restore();
  }
});

test('search_wiki: an empty result says so, a phrase is required', async () => {
  const m = mockWiki({ 'list=search': { query: { searchinfo: { totalhits: 0 }, search: [] } } });
  try {
    assert.match(await searchWiki('zzz nothing'), /^search_wiki: no pages match "zzz nothing"\.$/);
    assert.match(await searchWiki('   '), /^search_wiki: give a search phrase/);
    assert.equal(m.calls.length, 1, 'an empty phrase makes no request');
  } finally {
    m.restore();
  }
});

test('search_wiki: limit is clamped to 1..10', async () => {
  const m = mockWiki({ 'list=search': SEARCH_BODY });
  try {
    await searchWiki('wailing', 99);
    await searchWiki('wailing', 0.7);
    assert.ok(m.calls[0].url.includes('srlimit=10'), 'over 10 clamps to 10');
    assert.ok(m.calls[1].url.includes('srlimit=1'), 'under 1 clamps to 1');
  } finally {
    m.restore();
  }
});

test('get_wiki_page: wikitext with a title header, redirects followed', async () => {
  const m = mockWiki({ 'prop=wikitext': { parse: { title: 'Wailing Caverns', wikitext: "The '''Wailing Caverns''' are in the [[Northern Barrens]]." } } });
  try {
    const text = await getWikiPage({ title: 'Wailing Caverns' });
    assert.ok(text.startsWith('Wailing Caverns\n'), 'the served title leads');
    assert.ok(text.includes("The '''Wailing Caverns''' are in the [[Northern Barrens]]."), 'wikitext served as-is');
    const url = decodeURIComponent(m.calls[0].url);
    assert.ok(url.includes('action=parse'), 'the parse api');
    assert.ok(url.includes('redirects=1'), 'redirects followed');
    assert.ok(url.includes('prop=wikitext'), 'wikitext, not rendered HTML');
  } finally {
    m.restore();
  }
});

test('get_wiki_page outline: numbered sections with the lead first', async () => {
  const m = mockWiki({ 'prop=sections': SECTIONS_BODY });
  try {
    const text = await getWikiPage({ title: 'Wailing Caverns', outline: true });
    assert.ok(text.startsWith('Wailing Caverns — sections (read one with "section": N):\n'));
    assert.ok(text.includes('0: (lead)'));
    assert.ok(text.includes('1: History'));
    assert.ok(text.includes('2: Adventure Guide'));
    assert.ok(text.includes('6: Geography'));
    const url = decodeURIComponent(m.calls[0].url);
    assert.ok(url.includes('prop=sections') && !url.includes('prop=wikitext'));
  } finally {
    m.restore();
  }
});

test('get_wiki_page: one section reads one section', async () => {
  const m = mockWiki({ 'prop=wikitext': { parse: { title: 'Wailing Caverns', wikitext: '==History==\nUnderground waterways.' } } });
  try {
    const text = await getWikiPage({ title: 'Wailing Caverns', section: 1 });
    assert.ok(text.startsWith('Wailing Caverns · section 1\n'));
    assert.ok(text.includes('==History=='));
    const url = decodeURIComponent(m.calls[0].url);
    assert.ok(url.includes('section=1'));
  } finally {
    m.restore();
  }
});

test('get_wiki_page: a wrong title points at the search, not an error', async () => {
  const m = mockWiki({ 'prop=wikitext': { error: { code: 'missingtitle', info: "The page you specified doesn't exist." } } });
  try {
    const text = await getWikiPage({ title: 'Zqzzvx Nothing Page' });
    assert.match(text, /^get_wiki_page: no page titled "Zqzzvx Nothing Page"\. search_wiki finds the right title\.$/);
    assert.equal(m.calls.length, 1);
  } finally {
    m.restore();
  }
});

test('get_wiki_page: oversized pages truncate with the outline hint', async () => {
  const m = mockWiki({ 'prop=wikitext': { parse: { title: 'Big Page', wikitext: 'x'.repeat(30000) } } });
  try {
    const text = await getWikiPage({ title: 'Big Page' });
    assert.equal(text.length, 'Big Page\n'.length + 24000 + '\n[Truncated at 24000 chars: use "outline": true on "Big Page" to list its sections, then read one with "section": N]'.length);
    assert.match(text, /\[Truncated at 24000 chars: use "outline": true/);
  } finally {
    m.restore();
  }
});

test('get_wiki_page plain: clean text without templates, no section machinery', async () => {
  const m = mockWiki({ 'prop=extracts': { query: { pages: [{ ns: 0, title: 'Wailing Caverns', extract: 'The Wailing Caverns is in the Northern Barrens.\n\n== History ==\nNaralex named them after the mournful howls.' }] } } });
  try {
    const text = await getWikiPage({ title: 'Wailing Caverns', plain: true });
    assert.ok(text.startsWith('Wailing Caverns\n'));
    assert.ok(text.includes('== History =='), 'wiki-style headings kept');
    assert.ok(!text.includes('{{'), 'no templates in plain mode');
    const url = decodeURIComponent(m.calls[0].url);
    assert.ok(url.includes('prop=extracts') && url.includes('explaintext=1'), 'the TextExtracts api');
    assert.ok(url.includes('redirects=1'));
  } finally {
    m.restore();
  }
});

test('get_wiki_page plain: a wrong title points at the search too', async () => {
  const m = mockWiki({ 'prop=extracts': { query: { pages: [{ ns: 0, title: 'Zqzzvx Nothing Page', missing: true }] } } });
  try {
    const text = await getWikiPage({ title: 'Zqzzvx Nothing Page', plain: true });
    assert.match(text, /^get_wiki_page: no page titled "Zqzzvx Nothing Page"\. search_wiki finds the right title\.$/);
  } finally {
    m.restore();
  }
});

test('get_wiki_page: a section must be a number from the outline', async () => {
  assert.match(await getWikiPage({ title: 'X', section: -1 }), /"section" must be a section number/);
  assert.match(await getWikiPage({ title: 'X', section: 1.5 }), /"section" must be a section number/);
  assert.match(await getWikiPage({}), /^get_wiki_page: give a page title/);
});

test('a request that fails (network, HTTP) throws for the data plane to wrap', async () => {
  const m = mockWiki({ 'list=search': { error: { code: 'readenough', info: 'Served by the mock' } } });
  try {
    await assert.rejects(searchWiki('anything'), /Served by the mock/);
  } finally {
    m.restore();
  }
});

test('serveWikiTool dispatches by name and rejects strangers', async () => {
  const m = mockWiki({ 'list=search': SEARCH_BODY });
  try {
    const text = await serveWikiTool('search_wiki', { query: 'Wailing Caverns' });
    assert.ok(text.includes('Wailing Caverns'));
    await assert.rejects(serveWikiTool('get_not_a_tool'), /not a wiki tool/);
  } finally {
    m.restore();
  }
});

test('the second identical call is served from the cache (one request, same answer)', async () => {
  const m = mockWiki({ 'list=search': SEARCH_BODY });
  try {
    const first = await searchWiki('Wailing Caverns', 3);
    const second = await searchWiki('Wailing Caverns', 3);
    assert.equal(first, second);
    assert.equal(m.calls.length, 1, 'only the first call goes out');
    const other = await searchWiki('Wailing Caverns', 4);
    assert.ok(other.includes('Wailing Caverns'), 'a different limit is a different key');
    assert.equal(m.calls.length, 2);
  } finally {
    m.restore();
  }
});