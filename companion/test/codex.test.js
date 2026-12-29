// Codex CLI provider: argument isolation, event parsing, feature-drop retry, and end-to-end execution.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyPreset, loadConfig } from '../src/config.js';
import {
  CODEX_DISABLE, CODEX_MUST_DISABLE, codexArgs, codexFailure, parseCodexEvents, parseLoginStatus, rejectedCodexFeatures,
} from '../src/codex.js';
import { ask, callWithoutFeatures, canSearch } from '../src/providers.js';
import { runInLang } from '../src/i18n.js';

test('codexArgs runs Codex read-only with TOML-literal instructions path and optional default model', () => {
  const args = codexArgs({ model: 'gpt-6-luna', effort: 'low' }, {
    instructionsFile: 'C:\\Users\\Ana Pérez\\tmp\\sys.txt', outFile: 'C:\\tmp\\out.txt', workDir: 'C:\\tmp', webSearch: true,
  });
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(args[0], 'exec');
  assert.equal(after('--sandbox'), 'read-only');
  assert.equal(after('--model'), 'gpt-6-luna');
  assert.equal(after('--output-last-message'), 'C:\\tmp\\out.txt');
  const configs = args.filter((_, i) => args[i - 1] === '-c');
  assert.ok(configs.includes("model_instructions_file='C:/Users/Ana Pérez/tmp/sys.txt'"));
  assert.ok(configs.includes("web_search='live'"));
  assert.ok(configs.includes("model_reasoning_effort='low'"));
  assert.equal(args.at(-1), '-', 'question goes in on stdin');

  const plain = codexArgs({ model: 'default' }, { instructionsFile: 'a', outFile: 'b', workDir: 'c', webSearch: false, disable: [] });
  assert.ok(!plain.includes('--model'), '"default" lets the plan choose');
  assert.ok(plain.includes("web_search='disabled'"));
  assert.ok(!plain.includes('--disable'));
});

test('parseCodexEvents, codexFailure, and parseLoginStatus handle streaming output and errors', () => {
  const ok = parseCodexEvents([
    '{"type":"thread.started","thread_id":"t"}',
    'WARNING: not json',
    '{"type":"item.completed","item":{"id":"1","type":"reasoning","text":"thinking"}}',
    '{"type":"item.completed","item":{"id":"2","type":"agent_message","text":"Ve a Minas de la Muerte."}}',
    '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}',
  ].join('\n'));
  assert.equal(ok.text, 'Ve a Minas de la Muerte.');
  assert.equal(ok.error, null);
  assert.equal(ok.usage.output_tokens, 5);

  const bad = parseCodexEvents([
    '{"type":"error","message":"Reconnecting... 2/5 (unexpected status 401 Unauthorized)"}',
    '{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Missing bearer"}}',
  ].join('\n'));
  assert.match(bad.error, /401/);
  assert.equal(codexFailure(bad.error).key, 'codexSignedOut');
  assert.equal(codexFailure("You've hit your usage limit").key, 'codexLimit');
  assert.deepEqual(parseLoginStatus('Not logged in'), { loggedIn: false, method: null });
  assert.deepEqual(parseLoginStatus('Logged in using ChatGPT'), { loggedIn: true, method: 'chatgpt' });
});

test('codex preset enables web search by default and respects webSearch: false', () => {
  const cfg = applyPreset({ ...loadConfig(path.join(os.tmpdir(), 'no-config.json')), preset: 'codex', models: { codex: 'custom-codex' } });
  assert.equal(cfg.provider, 'codex');
  assert.equal(cfg.codex.model, 'custom-codex');
  assert.equal(canSearch(cfg), true);
  assert.equal(canSearch({ ...cfg, webSearch: false }), false);
});

const FAKE = `
import fs from 'node:fs';
const args = process.argv.slice(2);
const log = process.env.FAKE_CODEX_LOG;
if (args[0] === 'login') { console.log(process.env.FAKE_CODEX_LOGIN || 'Logged in using ChatGPT'); process.exit(process.env.FAKE_CODEX_LOGIN ? 1 : 0); }
let stdin = '';
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  const val = (f) => args[args.indexOf(f) + 1];
  const outFile = val('--output-last-message');
  const cfgs = args.filter((_, i) => args[i - 1] === '-c');
  const instr = cfgs.find((c) => c.startsWith('model_instructions_file=')).slice(25, -1);
  const system = fs.readFileSync(instr, 'utf8');
  fs.writeFileSync(log, JSON.stringify({ args, stdin, system, outFile }));
  if (process.env.FAKE_CODEX_FAIL) {
    if (process.env.FAKE_CODEX_LATE_FAIL) fs.writeFileSync(outFile, 'Media respuesta');
    console.log(JSON.stringify({ type: 'turn.failed', error: { message: process.env.FAKE_CODEX_FAIL } }));
    process.exit(1);
  }
  fs.writeFileSync(outFile, 'Respuesta de Codex');
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Respuesta de Codex' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));
});
`;

test('asking through Codex end to end (spaced path, error propagation, and failed answer-file cleanup)', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake codex '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'fake-codex.mjs'), FAKE);
  const bin = path.join(dir, 'codex.cmd');
  fs.writeFileSync(bin, '@node "%~dp0fake-codex.mjs" %*\r\n');
  const logFile = path.join(dir, 'call.json');
  process.env.FAKE_CODEX_LOG = logFile;
  t.after(() => {
    delete process.env.FAKE_CODEX_LOG;
    delete process.env.FAKE_CODEX_FAIL;
    delete process.env.FAKE_CODEX_LATE_FAIL;
    delete process.env.FAKE_CODEX_LOGIN;
  });

  const cfg = applyPreset({ ...loadConfig(path.join(dir, 'none.json')), preset: 'codex', timeoutMs: 30000 });
  cfg.codex = { ...cfg.codex, bin };
  const messages = [{ role: 'user', content: '¿Qué hago ahora?' }];
  const r = await runInLang('es', () => ask(cfg, 'Eres WoW Copilot.', messages, {}));
  assert.equal(r.text, 'Respuesta de Codex');
  const call = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.ok(call.system.startsWith('Eres WoW Copilot.'), 'prompt reached Codex as instructions');
  assert.ok(call.stdin.includes('¿Qué hago ahora?'));
  assert.ok(call.args.includes("web_search='live'"));
  assert.equal(fs.existsSync(call.outFile), false, 'temporary answer file cleaned up on success');

  // Late failure after writing --output-last-message still removes its own answer file.
  process.env.FAKE_CODEX_FAIL = "You've hit your usage limit. Try again later.";
  process.env.FAKE_CODEX_LATE_FAIL = '1';
  await assert.rejects(runInLang('en', () => ask(cfg, 'Eres WoW Copilot.', messages, {})));
  const failedCall = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.equal(fs.existsSync(failedCall.outFile), false, 'temporary answer file cleaned up on failure');
});

test('callWithoutFeatures drops removed benign features and fails closed on safety features', async () => {
  const unknown = (name) => Object.assign(new Error('codex exited with 2'), { stderr: `Error: unknown feature \`${name}\`` });
  const fakeCodex = (rejects) => {
    const calls = [];
    return {
      calls,
      call: async (list) => {
        calls.push(list);
        const bad = list.find((f) => rejects.includes(f));
        if (bad) throw unknown(bad);
        return 'ok';
      },
    };
  };
  const a = fakeCodex(['goals', 'tool_suggest']);
  assert.equal(await callWithoutFeatures(a.call), 'ok');
  const last = a.calls.at(-1);
  assert.ok(!last.includes('goals') && !last.includes('tool_suggest'));
  for (const f of CODEX_MUST_DISABLE) assert.ok(last.includes(f), `${f} stays disabled`);
  assert.equal(last.length, CODEX_DISABLE.length - 2);

  // Safety feature rejected -> fail closed without retry.
  const b = fakeCodex(['shell_tool']);
  await assert.rejects(runInLang('en', () => callWithoutFeatures(b.call)), { code: 'codexUnsafe' });
  assert.equal(b.calls.length, 1);

  // Unnamed unknown-feature error -> fail closed.
  await assert.rejects(
    runInLang('en', () => callWithoutFeatures(async () => { throw Object.assign(new Error('x'), { stderr: 'unknown feature flags in config' }); })),
    { code: 'codexUnsafe' },
  );

  // Unrelated errors pass through untouched.
  await assert.rejects(callWithoutFeatures(async () => { throw new Error('usage limit'); }), /usage limit/);
  assert.equal(rejectedCodexFeatures('all good'), null);
  assert.deepEqual(rejectedCodexFeatures("error: unknown feature 'image_generation'"), ['image_generation']);
});
