// What the player's own install gives this app for item names, counted through the app's own
// readers: how much of the archive could be opened with the keys that install holds, how many rows
// of the item table that yielded, how many names the client's hotfix cache added on top, and - the
// number that decides whether an answer can name a price - how many of the items the price store
// actually holds end up with a name.
//
//   node scripts/item-index-report.mjs "<_forever_ folder>" [--write]
//
// --write also refreshes the index the price tool reads (the same call the app makes), so what this
// prints is what the tool will answer with.
import fs from 'node:fs';

import { readStore } from '../src/ah-store.js';
import { env } from '../src/config.js';
import { describe, installItemNames, itemNameIndex } from '../src/item-names.js';

const [wowDir, ...flags] = process.argv.slice(2);
if (!wowDir) { console.log('usage: node scripts/item-index-report.mjs "<_forever_ folder>" [--write]'); process.exit(1); }

const started = Date.now();
const { names, report } = installItemNames({ wowDir });
const secs = ((Date.now() - started) / 1000).toFixed(1);

console.log(`\n${report.dataDir ?? 'no game data folder'} - build ${report.build || '?'} ${report.buildName ? `(${report.buildName})` : ''}`);
console.log(`  read in ${secs} s, ${report.ok ? 'accepted' : 'NOT ACCEPTED'}${report.ok ? '' : `: ${report.problems.join('; ')}`}`);
if (report.notes.length) console.log(`  note: ${report.notes.join('; ')}`);
console.log(`  hotfix cache ${report.hotfixFile ?? 'absent'}${report.hotfixLocale ? ` (locale ${report.hotfixLocale})` : ''}`);
console.log(`    ${report.hotfixRecords.toLocaleString('en-US')} records, walk ${report.hotfixEnd || 'n/a'}, build ${report.hotfixBuild}, ${report.keys} key candidates`);
console.log(`  item table: ${report.frames} frames, ${report.opened} opened, ${report.holes} closed`);
console.log(`    ${report.keyNames} key names asked for, ${report.keysMissing} with no candidate on this computer`);
console.log(`    ${report.rows.toLocaleString('en-US')} rows of ${report.declared.toLocaleString('en-US')} declared, ${report.sectionsLocked} sections locked`);
console.log(`    ${report.unnamed} rows did not fit the row model${report.hotfixUnnamed ? `, ${report.hotfixUnnamed} hotfix payloads among them` : ''}`);
console.log(`  names: ${report.baseNames.toLocaleString('en-US')} from the game files, ${report.hotfixNames.toLocaleString('en-US')} from ${report.hotfixRows.toLocaleString('en-US')} hotfix rows`);
console.log(`    ${report.withdrawn} taken back by the server, ${report.hidden} in the cache but not live here`);
console.log(`    ${report.names.toLocaleString('en-US')} in all`);

// The number that matters is not how many names exist but how many of *this market's* items have one.
const store = readStore(env.dataDir);
const priced = new Set();
for (const realm of Object.values(store?.realms ?? {})) for (const id of Object.keys(realm.items ?? {})) priced.add(Number(id));
if (priced.size) {
  const named = [...priced].filter((id) => names.has(id));
  console.log(`\nagainst the price store in ${env.dataDir}`);
  console.log(`  ${named.length.toLocaleString('en-US')} of ${priced.size.toLocaleString('en-US')} priced items have a name = ${(100 * named.length / priced.size).toFixed(2)}%`);
  const missing = [...priced].filter((id) => !names.has(id));
  if (missing.length) console.log(`  unnamed: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ` (+${missing.length - 20} more)` : ''}`);
} else {
  console.log('\nno price store here, so coverage of the items this market actually trades is not measured');
}

if (flags.includes('--write')) {
  const dataDir = env.dataDir;
  const out = itemNameIndex({ wowDir, dataDir, log: console.log, force: true });
  const file = `${dataDir}/prices/install-item-names.json`;
  console.log(`\nwrote ${file}: ${Object.keys(out.names).length.toLocaleString('en-US')} names, ${(fs.statSync(file).size / 1024).toFixed(0)} KB, source ${out.source}`);
}

console.log(`\n${describe(report)}`);
