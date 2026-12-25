// Tray text transport: the packer in src/tray.js and the loader in
// tray/Tray.cs must round-trip any text exactly. The old escape-based
// decoder corrupted every backslash followed by "n" (e.g. "C:\notes").
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trayCsSource } from '../src/assets.js';
import { trayTextPayload, trayTexts } from '../src/tray.js';

const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const canBuild = process.platform === 'win32' && fs.existsSync(CSC);

// The real Tray.cs compiled with a probe main that loads the texts and
// prints them back, one base64 value per line, so nothing is lost in transit.
// Program's members are private, so the probe reaches them by reflection.
const PROBE_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Reflection;
using System.Text;
static class Probe {
  static void Main(string[] args) {
    const BindingFlags f = BindingFlags.NonPublic | BindingFlags.Static;
    typeof(Program).GetMethod("LoadTexts", f).Invoke(null, new object[] { args[0] });
    var d = (Dictionary<string, string>)typeof(Program).GetField("T", f).GetValue(null);
    foreach (KeyValuePair<string, string> kv in d)
      Console.WriteLine(kv.Key + "\t" + Convert.ToBase64String(Encoding.UTF8.GetBytes(kv.Value)));
  }
}
`;

function decodedTexts(payload) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-tray-'));
  try {
    const tray = path.join(dir, 'Tray.cs');
    const probe = path.join(dir, 'Probe.cs');
    fs.writeFileSync(tray, trayCsSource());
    fs.writeFileSync(probe, PROBE_CS.trim());
    const exe = path.join(dir, 'probe.exe');
    execFileSync(CSC, ['/nologo', '/codepage:65001', '/target:exe', '/main:Probe',
      '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', `/out:${exe}`, tray, probe], { windowsHide: true });
    const out = execFileSync(exe, [payload], { windowsHide: true, encoding: 'utf8', timeout: 60000 });
    const got = {};
    for (const line of out.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab > 0) got[line.slice(0, tab)] = Buffer.from(line.slice(tab + 1).trim(), 'base64').toString('utf8');
    }
    return got;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const TEXTS = {
  plain: 'Keep running in the background',
  backslash: 'back\\slash',
  winpath: 'C:\\notes',
  literalN: 'a\\nb',
  newline: 'line1\nline2',
  both: 'C:\\notes\nmore \\ text',
  unicode: '¿Sigue en ejecución? ñandú \u{1F600}',
  equals: 'a=b=c',
  empty: '',
};

test('every tricky text round-trips through the real C# loader', { skip: !canBuild }, () => {
  const got = decodedTexts(trayTextPayload(TEXTS));
  for (const [k, v] of Object.entries(TEXTS)) assert.equal(got[k], v, k);
});

test('trayTexts packs all ten app texts as decodable values', () => {
  const raw = Buffer.from(trayTexts(), 'base64').toString('utf8');
  const seen = raw.split('\n').map((l) => [l.slice(0, l.indexOf('=')), Buffer.from(l.slice(l.indexOf('=') + 1), 'base64').toString('utf8')]);
  assert.deepEqual(seen.map(([k]) => k),
    ['running', 'open', 'close', 'stillRunning', 'clickHint', 'askTitle', 'askText', 'remember', 'keep', 'quit']);
  for (const [k, v] of seen) assert.ok(v.length > 0, k);
  assert.ok(seen.find(([k]) => k === 'askText')[1].includes('\n'), 'askText keeps its real newlines');
});
