// What Auctionator actually stores, counted through the app's own parser, so the numbers that the
// price store reports (records parsed vs distinct items) are decomposed rather than hand-waved: how
// many map keys are item keys, how many are suffix variants of an item the store already has, and
// how many records carry nothing usable.
import { sourceFiles, readSource, parseRealm } from '../src/ah-store.js';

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
  const withVariants = items.filter(([, v]) => v.variants);
  const variantKeys = withVariants.reduce((a, [, v]) => a + Object.keys(v.variants).length, 0);
  console.log(`\nrealm "${realm.key}"`);
  console.log(`  map keys that were item keys and priced (parsed)  ${one.parsed}`);
  console.log(`  records that carried nothing usable (skipped)     ${one.skipped}`);
  console.log(`  keys that are not items at all (meta)             ${one.meta}`);
  console.log(`  distinct items kept                               ${items.length}`);
  console.log(`  of those, items with auction suffix variants      ${withVariants.length}, carrying ${variantKeys} suffix prices`);
  console.log(`  arithmetic: ${items.length} items + ${variantKeys} suffix keys = ${items.length + variantKeys}, against ${one.parsed} records read`);
  const spread = withVariants.map(([, v]) => Object.keys(v.variants).length).sort((a, b) => b - a);
  if (spread.length) console.log(`  suffixes per variant item: max ${spread[0]}, median ${spread[spread.length >> 1]}`);
  const hist = items.map(([, v]) => v.hist.length);
  console.log(`  daily history points kept per item: median ${hist.sort((a, b) => a - b)[hist.length >> 1]}, max ${Math.max(...hist)}`);
}
