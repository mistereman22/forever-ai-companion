// The Windows app window as its own native window: a WinForms form hosting
// WebView2 (windows/Host.cs), compiled at runtime with the same C# compiler
// the tray helper uses. This is the default Windows window (FAIC_WIN_HOST=0
// opts out): no browser profiles, no sign-in prompts, and the app owns the
// window, its size and its icon. Falls back to the Edge window wherever the
// WebView2 runtime or the SDK assemblies are missing.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { err, t } from './i18n.js';

const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
export const HOST_EXE = 'ForeverAICompanionWindow.exe';
const here = path.dirname(fileURLToPath(import.meta.url));
export const LIB_DIR = path.join(here, '..', 'windows', 'lib');
const MANAGED = ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll'];
const NATIVE = 'WebView2Loader.dll';
// Edge's WebView2 runtime registers under this client id when installed.
const RUNTIME_KEY = 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
const RUNTIME_KEY_USER = 'HKCU\\Software\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 120000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(file)}: ${(stderr || stdout || err.message).trim()}`));
      else resolve(stdout);
    });
  });
}

// True when the Evergreen WebView2 runtime is registered (ships with Windows
// 11 and any machine that ever ran recent Edge).
export async function runtimeInstalled() {
  for (const key of [RUNTIME_KEY, RUNTIME_KEY_USER]) {
    try {
      const out = await run('reg', ['query', key, '/v', 'pv']);
      if (/pv\s+REG_SZ\s+(?!0\.0\.0\.0)\d/.test(out)) return true;
    } catch { /* not here */ }
  }
  return false;
}

export const sourcesReady = () =>
  fs.existsSync(path.join(here, '..', 'windows', 'Host.cs')) &&
  MANAGED.every((n) => fs.existsSync(path.join(LIB_DIR, n))) &&
  fs.existsSync(path.join(LIB_DIR, NATIVE));

// Compiles the host when it is missing or its source or SDK assemblies changed.
export async function ensureHostExe({ dir, icoPath }) {
  if (!sourcesReady()) throw err('noWebView2Sdk');
  const source = fs.readFileSync(path.join(here, '..', 'windows', 'Host.cs'), 'utf8');
  const exe = path.join(dir, HOST_EXE);
  const hash = crypto.createHash('sha256').update(source);
  for (const name of [...MANAGED, NATIVE]) hash.update(fs.readFileSync(path.join(LIB_DIR, name)));
  if (icoPath && fs.existsSync(icoPath)) hash.update(fs.readFileSync(icoPath));
  const digest = hash.digest('hex');
  const hashFile = `${exe}.source-sha256`;
  const libsCurrent = MANAGED.concat(NATIVE).every((n) =>
    fs.existsSync(path.join(dir, n)) && fs.readFileSync(path.join(dir, n)).equals(fs.readFileSync(path.join(LIB_DIR, n))));
  if (fs.existsSync(exe) && libsCurrent && fs.existsSync(hashFile) && fs.readFileSync(hashFile, 'utf8') === digest) return exe;
  if (!fs.existsSync(CSC)) throw err('noCsc');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of MANAGED.concat(NATIVE)) fs.copyFileSync(path.join(LIB_DIR, name), path.join(dir, name));
  const src = path.join(dir, 'Host.cs');
  fs.writeFileSync(src, source);
  const fresh = path.join(dir, `.window-${Date.now()}.exe`);
  try {
    await run(CSC, ['/nologo', '/codepage:65001', '/target:winexe', '/optimize+',
      ...(icoPath && fs.existsSync(icoPath) ? [`/win32icon:${path.resolve(icoPath)}`] : []),
      '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
      ...MANAGED.map((n) => `/r:${path.join(LIB_DIR, n)}`),
      `/out:${fresh}`, path.resolve(src)]);
    // A running window keeps its exe open: an open file can still be renamed.
    if (fs.existsSync(exe)) {
      try { fs.rmSync(exe); } catch { fs.renameSync(exe, `${exe}.old-${Date.now()}`); }
    }
    fs.renameSync(fresh, exe);
    fs.writeFileSync(hashFile, digest);
  } finally {
    fs.rmSync(fresh, { force: true });
    fs.rmSync(src, { force: true });
  }
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(`${HOST_EXE}.old-`)) { try { fs.rmSync(path.join(dir, name)); } catch { /* in use */ } }
  }
  return exe;
}

// Shows (or opens) the app window. The host exits by itself when its window
// closes or the local server stops, so one process per window lifetime.
export function open({ exe, url, title, icon, userDataDir, log = () => {} }) {
  try {
    const child = spawn(exe, [url, '--title', title, '--data', userDataDir, ...(icon ? ['--icon', icon] : [])], { detached: true, stdio: 'ignore' });
    child.unref();
    child.on('error', (e) => log(`App window: ${e.message}`));
    return true;
  } catch (e) {
    log(`App window: ${e.message}`);
    return false;
  }
}
