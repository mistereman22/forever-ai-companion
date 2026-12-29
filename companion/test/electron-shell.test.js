// Electron desktop shell: window bounds persistence, file filter parsing,
// BrowserWindow security, navigation guards, close confirmation, and native dialogs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createElectronShell, loadWindowBounds, parseDialogFilters, saveWindowBounds } from '../src/app/electron-shell.js';

function fakeElectron() {
  const createdWindows = [];
  const externalUrls = [];
  const openDialogCalls = [];
  let messageBoxCalls = 0;
  let messageBoxImpl = async () => ({ response: 0, checkboxChecked: false });
  let openDialogResult = { canceled: false, filePaths: ['/chosen/path'] };
  const notifications = [];

  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.destroyed = false;
      this.maximized = false;
      this.shown = false;
      this.loadedUrl = null;
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = (fn) => { this.windowOpenHandler = fn; };
      createdWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    isMaximized() { return this.maximized; }
    restore() {}
    maximize() { this.maximized = true; }
    show() { this.shown = true; }
    focus() {}
    removeMenu() {}
    getBounds() { return { width: 1400, height: 900 }; }
    getNormalBounds() { return { width: 1200, height: 700 }; }
    loadURL(url) { this.loadedUrl = url; }
    destroy() { this.destroyed = true; }
  }

  class FakeTray extends EventEmitter {
    constructor(img) { super(); this.img = img; this.destroyed = false; }
    isDestroyed() { return this.destroyed; }
    setToolTip() {}
    setContextMenu() {}
    displayBalloon() {}
    destroy() { this.destroyed = true; }
  }

  class FakeNotification extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; notifications.push(this); }
    show() { this.shown = true; }
    static isSupported() { return true; }
  }

  const electron = {
    app: { isPackaged: false, dock: { show() {}, hide() {} } },
    BrowserWindow: FakeBrowserWindow,
    Tray: FakeTray,
    Notification: FakeNotification,
    Menu: {
      setApplicationMenu() {},
      buildFromTemplate(tpl) { return { tpl, popup() {} }; },
    },
    nativeImage: {
      createFromPath(p) { return { path: p }; },
      createFromBuffer(b) { return { buf: b, resize(s) { return { buf: b, size: s }; } }; },
    },
    nativeTheme: { themeSource: 'system' },
    shell: {
      openExternal: async (u) => { externalUrls.push(u); },
    },
    dialog: {
      showMessageBox: async () => { messageBoxCalls++; return messageBoxImpl(); },
      showOpenDialog: async (_win, opts) => { openDialogCalls.push(opts); return openDialogResult; },
      showErrorBox() {},
    },
  };

  return {
    electron,
    createdWindows,
    externalUrls,
    openDialogCalls,
    notifications,
    getMessageBoxCalls: () => messageBoxCalls,
    setMessageBox: (r) => { messageBoxImpl = typeof r === 'function' ? r : async () => r; },
    setOpenDialog: (r) => { openDialogResult = r; },
  };
}

function makeShell(t, f, hooks = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-shell-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shell = createElectronShell({
    electron: f.electron,
    appName: 'WoW Copilot',
    boundsDir: dir,
    iconIcoPath: null,
    iconPngBuffer: Buffer.from('png'),
    ...hooks,
  });
  t.after(() => shell.stop());
  return { shell, dir };
}

test('window bounds persist and clamp invalid values to defaults', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-bounds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(loadWindowBounds(dir), { w: 1280, h: 720, maximized: false });
  saveWindowBounds(dir, { w: 1440.4, h: 860.6, maximized: true });
  assert.deepEqual(loadWindowBounds(dir), { w: 1440, h: 861, maximized: true });

  fs.writeFileSync(path.join(dir, 'window.json'), JSON.stringify({ w: 50, h: 99999 }));
  assert.deepEqual(loadWindowBounds(dir), { w: 1280, h: 720, maximized: false });
});

test('parseDialogFilters converts WinForms filter strings to Electron filters', () => {
  assert.deepEqual(
    parseDialogFilters('Codex (codex*.exe;codex.cmd)|codex*.exe;codex.cmd'),
    [{ name: 'Codex (codex*.exe;codex.cmd)', extensions: ['exe', 'cmd'] }],
  );
  assert.deepEqual(
    parseDialogFilters('All files (*.*)|*.*'),
    [{ name: 'All files (*.*)', extensions: ['*'] }],
  );
  assert.equal(parseDialogFilters(''), undefined);
});

test('BrowserWindow enforces sandboxed webPreferences and blocks external navigation', (t) => {
  const f = fakeElectron();
  const { shell } = makeShell(t, f);
  shell.openWindow('http://127.0.0.1:47375/');
  const win = f.createdWindows[0];

  assert.equal(win.opts.webPreferences.contextIsolation, true);
  assert.equal(win.opts.webPreferences.sandbox, true);
  assert.equal(win.opts.webPreferences.nodeIntegration, false);
  assert.match(win.opts.webPreferences.preload, /preload\.cjs$/);

  // window.open always denies and delegates to the system browser.
  assert.deepEqual(win.windowOpenHandler({ url: 'https://example.com' }), { action: 'deny' });
  assert.deepEqual(f.externalUrls, ['https://example.com']);

  // will-navigate allows local app URLs and intercepts external ones.
  let prevented = false;
  win.webContents.emit('will-navigate', { preventDefault: () => { prevented = true; } }, 'http://127.0.0.1:47375/settings');
  assert.equal(prevented, false);

  win.webContents.emit('will-navigate', { preventDefault: () => { prevented = true; } }, 'https://evil.example/phish');
  assert.equal(prevented, true);
  assert.deepEqual(f.externalUrls, ['https://example.com', 'https://evil.example/phish']);
});

test('window close persists normal bounds even when maximized and notifies controller', (t) => {
  const f = fakeElectron();
  const events = [];
  const { shell, dir } = makeShell(t, f, { onWindowClosed: () => events.push('closed') });

  shell.openWindow('http://127.0.0.1:47375/');
  const win = f.createdWindows[0];
  win.emit('close');
  win.emit('closed');
  assert.deepEqual(loadWindowBounds(dir), { w: 1400, h: 900, maximized: false });
  assert.deepEqual(events, ['closed']);

  // Maximized window saves getNormalBounds() rather than the screen-sized maximized bounds.
  shell.openWindow('http://127.0.0.1:47375/');
  const win2 = f.createdWindows[1];
  win2.maximize();
  win2.emit('close');
  win2.emit('closed');
  assert.deepEqual(loadWindowBounds(dir), { w: 1200, h: 700, maximized: true });
});

test('close confirmation routes user choices, guards re-entrancy, and pickers forward parsed filters', async (t) => {
  const f = fakeElectron();
  const choices = [];
  const { shell } = makeShell(t, f, { onChoice: (c, rem) => choices.push(`${c}:${rem}`) });

  let resolveFirst;
  f.setMessageBox(() => new Promise((r) => { resolveFirst = r; }));
  const p1 = shell.ask();
  const p2 = shell.ask(); // re-entrant call must be ignored while dialog is open
  resolveFirst({ response: 0, checkboxChecked: true });
  await Promise.all([p1, p2]);
  assert.equal(f.getMessageBoxCalls(), 1);
  assert.deepEqual(choices, ['tray:true']);
  assert.equal(f.notifications.length, 1);

  f.setMessageBox({ response: 1, checkboxChecked: false });
  await shell.ask();
  assert.deepEqual(choices, ['tray:true', 'quit:false']);

  assert.equal(await shell.pickFolder('Pick'), '/chosen/path');
  assert.equal(await shell.pickFile({ title: 'Pick file', filter: 'Codex|codex*.exe;codex.cmd' }), '/chosen/path');
  assert.deepEqual(f.openDialogCalls.at(-1).filters, [{ name: 'Codex', extensions: ['exe', 'cmd'] }]);

  f.setOpenDialog({ canceled: true, filePaths: [] });
  assert.equal(await shell.pickFolder('Pick'), null);
});
