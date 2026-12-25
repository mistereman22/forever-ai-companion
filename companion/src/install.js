// Installs the addon into WoW Forever and creates the slot addons and signal
// files. WoW must be fully restarted afterwards: it only discovers files that
// exist when it starts.
//
// Installs from before the rename have the addon under the project's previous
// name (see config.LEGACY_NAME). Installing or updating moves the player to the
// current addon: their saved chats and settings are copied over (migrate.js)
// and the old folders are removed once the game is closed (a game started
// before the update keeps the old addon loaded and still gets its answers,
// see inbox.js).
import fs from 'node:fs';
import path from 'node:path';
import { ADDON_NAME, LEGACY_NAME, wowPaths } from './config.js';
import { addonFiles } from './assets.js';
import { isWowRunning } from './detect.js';
import { inboxSource, silentWav, writeAtomic } from './inbox.js';
import { createStatusFiles } from './beacon.js';
import { migrateSavedVariables } from './migrate.js';
import { saveState, loadState } from './state.js';

export const TOC_NAME = `${ADDON_NAME}.toc`;

export function addonVersion(tocText) {
  return (String(tocText || '').match(/^## Version:\s*(.+)$/m) || [])[1]?.trim() || null;
}

// Version of the bundled addon files.
export const bundledAddonVersion = (files = addonFiles()) => addonVersion(files[TOC_NAME]);

// Version of the installed addon, or null when the current addon is not there
// (also when only the addon under the previous name is: it needs installing).
export function installedAddonVersion(wowDir) {
  const toc = path.join(wowPaths(wowDir).addonDir, TOC_NAME);
  return fs.existsSync(toc) ? addonVersion(fs.readFileSync(toc, 'utf8')) : null;
}

export function isAddonInstalled(wowDir, cfg) {
  const p = wowPaths(wowDir);
  return fs.existsSync(path.join(p.addonDir, TOC_NAME)) &&
    fs.existsSync(path.join(p.slotDir(cfg.slots), 'Inbox.lua')) &&
    fs.existsSync(p.signal(cfg.signals));
}

// Folders of the addon under the previous name: the addon and its slots.
const LEGACY_FOLDER = new RegExp(`^${LEGACY_NAME}(_S\\d+)?$`, 'i');
export function legacyAddonFolders(wowDir) {
  const { addons } = wowPaths(wowDir);
  let names = [];
  try { names = fs.readdirSync(addons); } catch { /* no AddOns folder */ }
  return names.filter((n) => LEGACY_FOLDER.test(n)).map((n) => path.join(addons, n));
}

export const hasLegacyAddon = (wowDir) => legacyAddonFolders(wowDir).length > 0;

// Removes the addon under the previous name (best effort). Returns true when
// nothing of it is left. Never while the game runs: it may have it loaded.
export function removeLegacyAddon(wowDir) {
  let left = 0;
  for (const dir of legacyAddonFolders(wowDir)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { left++; }
  }
  return left === 0 && !hasLegacyAddon(wowDir);
}

// Copies the saved chats to the current addon and, when the game is closed,
// removes the addon under the previous name. Safe to call often.
// wowRunning: true / false, or undefined to check with a blocking tasklist
// (fine from the CLI; the app always passes an answer, see controller.js).
export function finishLegacyMigration(wowDir, { wowRunning, log = () => {} } = {}) {
  if (!hasLegacyAddon(wowDir)) return true;
  const copied = migrateSavedVariables(wowDir);
  if (copied.length) log(`Saved chats and settings copied to the new addon name (${copied.length} file${copied.length === 1 ? '' : 's'}).`);
  if (wowRunning ?? isWowRunning({ unknown: true })) return false; // the running game may still use it
  const removed = removeLegacyAddon(wowDir);
  log(removed ? 'Removed the addon folders with the previous name.' : 'Could not remove every addon folder with the previous name yet; will retry.');
  return removed;
}

// Copies only the addon's own files (Lua/toc). Used to update an existing install.
export function writeAddonFiles(wowDir, files = addonFiles()) {
  const p = wowPaths(wowDir);
  fs.mkdirSync(p.addonDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(p.addonDir, name), content);
  }
}

export function install(cfg, { wowDir = cfg.wowDir, files = addonFiles(), log = console.log, resetState = true, wowRunning } = {}) {
  const p = wowPaths(wowDir);
  fs.mkdirSync(p.addons, { recursive: true });
  fs.mkdirSync(p.screenshots, { recursive: true });

  const iface = (files[TOC_NAME].match(/^## Interface:\s*(.+)$/m) || [])[1]?.trim() || '16001';

  writeAddonFiles(wowDir, files);
  fs.mkdirSync(p.sigDir, { recursive: true });
  writeAtomic(p.okSignal, silentWav());
  for (let i = 1; i <= cfg.signals; i++) writeAtomic(p.signal(i), Buffer.alloc(0));
  createStatusFiles(p);

  for (let i = 1; i <= cfg.slots; i++) {
    const dir = p.slotDir(i);
    fs.mkdirSync(dir, { recursive: true });
    const num = String(i).padStart(2, '0');
    fs.writeFileSync(path.join(dir, `${p.slotName(i)}.toc`), [
      `## Interface: ${iface}`,
      `## Title: |cff888888Forever AI Companion · inbox ${num}|r`,
      `## Title-esES: |cff888888Forever AI Companion · buzón ${num}|r`,
      `## Title-esMX: |cff888888Forever AI Companion · buzón ${num}|r`,
      `## Title-deDE: |cff888888Forever AI Companion · Postfach ${num}|r`,
      '## Notes: Internal file of Forever AI Companion. Do not disable it.',
      '## Notes-esES: Archivo interno de Forever AI Companion. No lo desactives.',
      '## Notes-esMX: Archivo interno de Forever AI Companion. No lo desactives.',
      '## Notes-deDE: Interne Datei von Forever AI Companion. Nicht deaktivieren.',
      '## LoadOnDemand: 1',
      `## Dependencies: ${ADDON_NAME}`,
      `## Group: ${ADDON_NAME}`,
      '',
      'Inbox.lua',
      '',
    ].join('\n'));
    writeAtomic(path.join(dir, 'Inbox.lua'), inboxSource([], {}, p.inboxGlobal));
  }

  if (resetState) {
    // All signal files are empty again, so numbering restarts.
    const state = loadState();
    state.nextSig = 1;
    saveState(state);
  }

  finishLegacyMigration(wowDir, { wowRunning, log });
  log(`Addon installed in: ${p.addonDir}`);
  return p;
}

// Installs the addon when it is missing but the addon under the previous name
// is there (an update from before the rename), updates its files when this app
// bundles another version, and finishes moving away from the previous name.
// Returns true when the addon is ready.
export function ensureAddon(cfg, { wowDir = cfg.wowDir, files = addonFiles(), log = () => {}, wowRunning } = {}) {
  const bundled = bundledAddonVersion(files);
  if (!isAddonInstalled(wowDir, cfg)) {
    if (!hasLegacyAddon(wowDir)) return false;
    // Same signal numbering as before, so it matches the copied saved variables.
    install(cfg, { wowDir, files, log, resetState: false, wowRunning });
    log(`Addon ${bundled} installed under its new name (Forever AI Companion).`);
    return true;
  }
  if (installedAddonVersion(wowDir) !== bundled) {
    writeAddonFiles(wowDir, files);
    log(`Addon updated to ${bundled}`);
  }
  // Installs from before the app status in the game (addon 1.9.0) lack them.
  createStatusFiles(wowPaths(wowDir));
  finishLegacyMigration(wowDir, { wowRunning, log });
  return true;
}

export function uninstall(cfg, wowDir = cfg.wowDir) {
  const p = wowPaths(wowDir);
  fs.rmSync(p.addonDir, { recursive: true, force: true });
  for (let i = 1; i <= cfg.slots; i++) fs.rmSync(p.slotDir(i), { recursive: true, force: true });
  removeLegacyAddon(wowDir);
}
