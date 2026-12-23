// The Warcraft wiki (warcraft.wiki.gg) as tools, so the model can look up game
// facts the built-in guides do not have (where something drops, an NPC or
// quest, a dungeon's bosses, how a system works) instead of trusting its
// memory. Plain fetch against the wiki's MediaWiki api.php: no new
// dependencies. Reuses the ideas of a wiki MCP server (rate limiting,
// truncation with section reads, a descriptive User-Agent) without the MCP.
const WIKI_API = 'https://warcraft.wiki.gg/api.php';
const WIKI_HOST = 'warcraft.wiki.gg';
const REPO_URL = 'https://github.com/lucasmenares/forever-ai-companion';

// wiki.gg etiquette: a descriptive contactable User-Agent, one per app.
const USER_AGENT = `forever-ai-companion (${WIKI_HOST}; +${REPO_URL})`;

// One outbound call at a time, never closer together than this, so a burst of
// tool calls stays polite to the wiki.
const MIN_GAP_MS = 250;
let lastCallAt = 0;
let tail = Promise.resolve();

function throttle() {
  const run = async () => {
    const wait = lastCallAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCallAt = Date.now();
  };
  tail = tail.then(run, run);
  return tail;
}

const TIMEOUT_MS = 15000;

async function wikiApi(params) {
  await throttle();
  const qs = new URLSearchParams({ format: 'json', formatversion: '2', ...params });
  const res = await fetch(`${WIKI_API}?${qs}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  // MediaWiki answers errors with HTTP 200: the body carries them.
  if (json.error) throw new Error(json.error.info || json.error.code);
  return json;
}

// Pages and searches repeat within a session (and across proactive tips), so
// results are cached in memory for a day, few entries: this is a lookup aid,
// not a mirror of the wiki.
const CACHE_TTL_MS = 24 * 3600000;
const CACHE_MAX = 100;
const cache = new Map();

function cacheKey(params) {
  return JSON.stringify(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cachePut(key, value) {
  if (cache.size >= CACHE_MAX) {
    for (const k of cache.keys()) {
      cache.delete(k);
      if (cache.size < CACHE_MAX) break;
    }
  }
  cache.set(key, { at: Date.now(), value });
}

export function resetWikiCache() {
  cache.clear();
}

// Long pages are read by section, like the guide topics: the tool result says
// how, instead of pushing the whole page into the model.
const MAX_RESULT_CHARS = 24000;

function truncate(text, hint) {
  if (text.length <= MAX_RESULT_CHARS) return text;
  return `${text.slice(0, MAX_RESULT_CHARS)}\n[Truncated at ${MAX_RESULT_CHARS} chars: ${hint}]`;
}

const stripHtml = (s) => String(s || '')
  .replace(/<[^>]+>/g, '')
  .replace(/&(#039|apos);/g, "'")
  .replace(/&quot;/g, '"')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&nbsp;/g, ' ');

// Search page titles with a snippet: what the model uses to pick the page to
// read. The wiki covers every version of WoW, so exact names ("Wailing
// Caverns") beat broad phrases.
export async function searchWiki(query, limit = 8) {
  const q = String(query || '').trim();
  if (!q) return 'search_wiki: give a search phrase, e.g. the name of a dungeon, quest, item or NPC.';
  const n = Math.min(10, Math.max(1, Math.floor(Number(limit) || 8)));
  const params = { action: 'query', list: 'search', srsearch: q, srlimit: String(n), srprop: 'snippet|wordcount' };
  const key = cacheKey(params);
  const cached = cacheGet(key);
  const data = cached || await wikiApi(params);
  if (!cached) cachePut(key, data);
  const hits = data?.query?.search || [];
  if (!hits.length) return `search_wiki: no pages match "${q.slice(0, 80)}".`;
  const lines = hits.map((h) => `- ${h.title} (${h.wordcount || 0} words): ${stripHtml(h.snippet).trim()}`);
  return `Pages matching "${q.slice(0, 80)}" — read one with get_wiki_page:\n${lines.join('\n')}`;
}

// One page, in two shapes: wikitext (the default: templates show as {{...}},
// and the infoboxes with the ids, drop rates and coordinates live there) or
// plain text ("plain": the page without templates, easy to read; full page or
// lead only). outline lists the numbered sections first, so long pages are
// read one section at a time instead of whole. Sections only exist in
// wikitext mode: plain text has no section numbers.
export async function getWikiPage({ title, section, outline, plain } = {}) {
  const page = String(title || '').trim();
  if (!page) return 'get_wiki_page: give a page title, e.g. from search_wiki.';
  if (plain) {
    const params = { action: 'query', prop: 'extracts', titles: page, redirects: '1', explaintext: '1', exsectionformat: 'wiki' };
    const key = cacheKey(params);
    const cached = cacheGet(key);
    let data;
    try {
      data = cached || await wikiApi(params);
    } catch (e) {
      if (/doesn't exist|not exist/i.test(String(e?.message))) {
        return `get_wiki_page: no page titled "${page.slice(0, 80)}". search_wiki finds the right title.`;
      }
      throw e;
    }
    if (!cached) cachePut(key, data);
    const hit = Array.isArray(data?.query?.pages) ? data.query.pages[0] : null;
    if (!hit || hit.missing) {
      return `get_wiki_page: no page titled "${page.slice(0, 80)}". search_wiki finds the right title.`;
    }
    const head = hit.title ? `${hit.title}\n` : '';
    return head + truncate(
      String(hit.extract || ''),
      `the page is long: call again with "plain": false and "outline": true to list its sections, then read one with "section": N`,
    );
  }
  const params = { action: 'parse', page, redirects: '1' };
  let data;
  if (outline) {
    params.prop = 'sections';
    const key = cacheKey(params);
    const cached = cacheGet(key);
    data = cached || await wikiApi(params);
    if (!cached) cachePut(key, data);
    const sections = data?.parse?.sections || [];
    const lines = ['0: (lead)'];
    for (const s of sections) lines.push(`${s.index}: ${s.line}`);
    return `${data?.parse?.title || page} — sections (read one with "section": N):\n${lines.join('\n')}`;
  }
  if (section !== undefined && section !== null && String(section) !== '') {
    const n = Number(section);
    if (!Number.isInteger(n) || n < 0) return 'get_wiki_page: "section" must be a section number from the outline (0 = lead).';
    params.section = String(n);
  }
  params.prop = 'wikitext';
  const key = cacheKey(params);
  const cached = cacheGet(key);
  try {
    data = cached || await wikiApi(params);
  } catch (e) {
    // A wrong title (MediaWiki "missingtitle") is a model mistake to recover
    // from, not a tool failure: point it at the search instead.
    if (/doesn't exist|not exist/i.test(String(e?.message))) {
      return `get_wiki_page: no page titled "${page.slice(0, 80)}". search_wiki finds the right title.`;
    }
    throw e;
  }
  if (!cached) cachePut(key, data);
  const text = String(data?.parse?.wikitext || '');
  const head = data?.parse?.title ? `${data.parse.title}${params.section !== undefined ? ` · section ${params.section}` : ''}\n` : '';
  return head + truncate(
    text,
    `use "outline": true on "${page}" to list its sections, then read one with "section": N`,
  );
}

export const WIKI_TOOLS = ['search_wiki', 'get_wiki_page'];

// The data plane calls these; errors become readable text there, never throws.
export async function serveWikiTool(name, args = {}) {
  if (name === 'search_wiki') return searchWiki(args?.query, args?.limit);
  if (name === 'get_wiki_page') return getWikiPage(args);
  throw new Error(`not a wiki tool: ${name}`);
}