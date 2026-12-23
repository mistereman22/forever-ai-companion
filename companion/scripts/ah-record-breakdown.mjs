// What Auctionator actually stores, counted through the app's own parser, so the numbers that the
// price store reports (records parsed vs distinct items) are decomposed rather than hand-waved: how
// many map keys are item keys, how many are auction suffixes of an item the store already has, and
// how many records carry nothing usable. It also shows the spread the tool now answers with, since
// those suffix prices are the answer: an item whose suffixes run 1g to 224g is not a 1g item.
import { sourceFiles, readSource, parseRealm, money } from '../src/ah-store.js';

const wowDir = process.argv[2];
if (!wowDir) { console.log('usage: node scripts/ah-record-breakdown.mjs <wow directory>'); process.exit(1); }
const sources = sourceFiles(wowDir);
if (!sources.length) { console.log(`no ${'Auctionator.lua'} found under ${wowDir}`); process.exit(0); }
// Every Auctionator.lua the account left behind: only one of them carries the price database, the
// per-character files are stubs, so each is reported and the one with realms is the one analysed.
let read = null, chosen = null;
for (const source of sources) {
  const one = readSource(source.file);
  console.log(`\n${source.file} (${(source.size / 1048576).toFixed(2)} MB)`);
  console.log(`  price database version ${one.dbVersion}, realms: ${one.realms.map((r) => `${r.key} (${r.bytes.length} b)`).join(', ') || 'none'}`);
  if (!read && one.realms.length) { read = one; chosen = source; }
}
if (!read) { console.log('\nno Auctionator.lua here carries a price database'); process.exit(0); }
console.log(`\nanalysing ${chosen.file}`);

for (const realm of read.realms) {
  const one = parseRealm(realm.bytes);
  const items = Object.entries(one.items);
  const suffixesOf = (v) => v.entries.filter((entry) => entry.suffix !== null);
  const withSuffixes = items.filter(([, v]) => suffixesOf(v).length);
  const suffixEntries = items.reduce((a, [, v]) => a + suffixesOf(v).length, 0);
  console.log(`\nrealm "${realm.key}"`);
  console.log(`  map keys that were item keys and priced (parsed)  ${one.parsed}`);
  console.log(`  records that carried nothing usable (skipped)     ${one.skipped}`);
  console.log(`  keys that are not items at all (meta)             ${one.meta}`);
  console.log(`  distinct items kept                               ${items.length}`);
  console.log(`  of those, items with auction suffixes             ${withSuffixes.length}, carrying ${suffixEntries} suffix prices`);
  console.log(`  arithmetic: ${items.length} items + ${suffixEntries} suffix keys = ${items.length + suffixEntries}, against ${one.parsed} records read`);
  const spread = withSuffixes.map(([, v]) => suffixesOf(v).length).sort((a, b) => b - a);
  if (spread.length) console.log(`  suffixes per suffixed item: max ${spread[0]}, median ${spread[spread.length >> 1]}`);
  const ages = items.flatMap(([, v]) => v.entries.map((entry) => entry.ageDays ?? 9999)).sort((a, b) => a - b);
  console.log(`  how old an entry is, in days: median ${ages[ages.length >> 1]}, worst ${ages[ages.length - 1] === 9999 ? 'no day on the record' : ages[ages.length - 1]}`);
  // The reason the tool stopped quoting one price per item: how far apart an item's own
  // entries are, and how many items the old "cheapest of the family" answer undercut.
  const ratios = items.map(([, v]) => v.entries.map((entry) => entry.price)).filter((list) => list.length > 1);
  const widest = ratios.map((list) => Math.max(...list) / Math.min(...list)).sort((a, b) => b - a);
  const undercut = ratios.filter((list) => Math.max(...list) > Math.min(...list) * 2).length;
  console.log(`  items whose entries differ at all                 ${ratios.length} (${undercut} by more than 2x)`);
  if (widest.length) {
    const top = items
      .map(([id, v]) => {
        const list = v.entries.map((entry) => entry.price);
        return { id, ratio: Math.max(...list) / Math.min(...list), n: v.entries.length, low: money(Math.min(...list)), high: money(Math.max(...list)) };
      })
      .sort((a, b) => b.ratio - a.ratio).slice(0, 5);
    console.log(`  widest: ${top.map((one) => `${one.id} ${one.ratio.toFixed(1)}x over ${one.n} entries (${one.low} to ${one.high})`).join(', ')}`);
  }
}
