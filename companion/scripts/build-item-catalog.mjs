// Builds data/item-catalog.txt: the item id -> name list that ships with the app.
//
//   node scripts/build-item-catalog.mjs [--cache <folder>] [--out <file>] [--no-check]
//
// Why the app needs this file: Auctionator's price database is keyed by item id
// and holds no names at all, and the app only learns names from what the game
// shows it. On a fresh install that is nothing, so every one of the thousands of
// priced items was invisible to a name and "I cannot name it" came back from the
// model as "nobody is paying for it". The catalog makes a new install able to
// name the whole classic item space on its first question; what the player shows
// the app afterwards still wins, item by item.
//
// Sources are the community item databases below. Item names are the game's own
// strings, taken from the retail client's name table and from two Wowhead caches;
// the headers of the output file say where each line came from. Nothing here is
// read from the player's install.
//
// The downloads are kept in a cache folder (the temporary folder by default) so
// re-running the script is free; delete it to force a fresh pull.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../src/config.js';
import { cleanName, readStore } from '../src/ah-store.js';

const OUT = path.join(ROOT, 'data', 'item-catalog.txt');
// Item ids above this are modern retail content that cannot exist on Forever, so
// only the ids a Forever or Wrath cache names are kept from up there.
const CUT = 50_000;

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? null : args[at + 1];
};
const cache = flag('cache') || path.join(os.tmpdir(), 'faic-item-sources');
const out = flag('out') || OUT;

const SOURCES = [
  {
    tag: 'client',
    // The retail client's item name table (every item id the game has ever had).
    url: 'https://raw.githubusercontent.com/kaminaris/wow-item-names/master/retail/enUS/ItemNames.lua',
    parse: (text) => {
      const found = new Map();
      for (const one of text.matchAll(/\[(\d+)\]\s*=\s*"([^"]*)"/g)) {
        const name = cleanName(one[2]);
        if (name) found.set(Number(one[1]), name);
      }
      return found;
    },
  },
  {
    tag: 'wrath',
    url: 'https://raw.githubusercontent.com/Napalmsteak/WoW-Classic-Item-Caches/main/Wrath%20Classic%20Cache.json',
    parse: jsonItems,
  },
  {
    tag: 'forever',
    // Wowhead's Forever tooltips: what the item is called on this server, which
    // is not always what Blizzard called it.
    url: 'https://raw.githubusercontent.com/Napalmsteak/WoW-Classic-Item-Caches/main/Forever%20Cache.json',
    parse: jsonItems,
  },
];

function jsonItems(text) {
  const found = new Map();
  for (const one of JSON.parse(text)) {
    const name = cleanName(one.name);
    if (name && Number.isSafeInteger(one.itemId)) found.set(Number(one.itemId), name);
  }
  return found;
}

async function grab(source) {
  const file = path.join(cache, decodeURIComponent(source.url.split('/').pop()));
  if (!fs.existsSync(file) || fs.statSync(file).size < 10_000) {
    process.stderr.write(`  ${source.tag}: ${source.url}\n`);
    const res = await fetch(source.url, { headers: { 'user-agent': 'forever-ai-companion item catalog builder' } });
    if (!res.ok) throw new Error(`${source.url}: HTTP ${res.status}`);
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return { file, size: fs.statSync(file).size };
}

const fetched = [];
// Weakest first: a later source replaces an earlier one's name for the same id.
const catalog = new Map();
for (const source of SOURCES) {
  const { file, size } = await grab(source);
  const found = source.parse(fs.readFileSync(file, 'utf8'));
  let kept = 0;
  for (const [id, name] of found) {
    if (id > CUT && source.tag === 'client') continue;
    catalog.set(id, name);
    kept++;
  }
  fetched.push({ tag: source.tag, url: source.url, file: path.basename(file), size, ids: found.size, kept });
}

const lines = [...catalog.keys()].sort((a, b) => a - b)
  .map((id) => `${id}\t${catalog.get(id)}`);

// How much of the player's own price database this can name, when there is one
// to measure against: the number that matters, and the one to notice falling.
let check = null;
if (!flag('no-check')) {
  // The development data folder of this checkout (companion/prices/), which the
  // app writes as it runs: the player's own priced items are the measure.
  const store = readStore(ROOT);
  const items = store?.realms && Object.values(store.realms)[0]?.items;
  if (items) {
    const ids = Object.keys(items);
    const named = ids.filter((id) => catalog.has(Number(id))).length;
    check = { realm: Object.keys(store.realms)[0], total: ids.length, named };
  }
}

const header = [
  '# item id <tab> item name, one per line, lowest id first. A # starts a comment.',
  '# Read at startup by src/ah-store.js; scripts/bundle.js embeds it in the built',
  '# program. Rebuild it with:  node scripts/build-item-catalog.mjs',
  '#',
  '# Auctionator prices items by id and never stores a name, so this table is what',
  '# lets the app say what a priced item is on an install that has been shown',
  '# nothing. It is only a starting point: a name the game showed the player beats',
  '# any line here, item by item (those go to prices/item-names.json).',
  '#',
  `# Built ${new Date().toISOString().slice(0, 10)} from public item databases, weakest first, so the`,
  '# last one wins for an id more than one of them names:',
  ...fetched.map((one) => `#   ${one.tag.padEnd(8)} ${one.kept} of ${one.ids} ids  ${one.url}`),
  `# Ids above ${CUT.toLocaleString('en-US')} are only kept when a Forever or Wrath cache names them.`,
  `# ${catalog.size.toLocaleString('en-US')} item ids.`,
  ...(check ? [`# Named ${check.named} of the ${check.total} priced items in this PC's own price database`,
    `# (${((check.named / check.total) * 100).toFixed(1)}%) on realm "${check.realm}", ${new Date().toISOString().slice(0, 10)}.`] : []),
  '',
];
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, header.join('\n') + lines.join('\n') + '\n');

const mb = (fs.statSync(out).size / 1048576).toFixed(2);
process.stderr.write(`\n${out}: ${catalog.size} ids, ${mb} MB\n`);
if (check) process.stderr.write(`Names ${check.named} of ${check.total} priced items (${((check.named / check.total) * 100).toFixed(1)}%) on "${check.realm}"\n`);
