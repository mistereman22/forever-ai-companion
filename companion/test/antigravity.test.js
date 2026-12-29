// Antigravity CLI provider: model/effort resolution, settings lockdown, event/usage/model parsing,
// OAuth URL & code validation, end-to-end execution, and ACP OAuth login flow.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_CODE_REDIRECT_URI, antigravityArgs, antigravityAuthStatus, antigravityFailure,
  antigravityInput, antigravityLoginState, antigravitySettings, antigravityUsage,
  cancelAntigravityLogin, fallbackAntigravityEffort, findAntigravity, parseAntigravityAuthStatus,
  parseAntigravityAuthUrl, parseAntigravityEvents, parseAntigravityLoginCode, parseAntigravityModels,
  prettyAntigravityModel, resolveAntigravityModel, startAntigravityLogin, stopAntigravityLogin,
  submitAntigravityLoginCode,
} from '../src/antigravity.js';
import { applyPreset, env, loadConfig } from '../src/config.js';
import { runInLang } from '../src/i18n.js';
import { ask, canSearch } from '../src/providers.js';
import { createController } from '../src/app/controller.js';
import { createServer } from '../src/app/server.js';

const isWin = process.platform === 'win32';

test('model resolution, effort fallback, and display-name formatting handle each model family', () => {
  assert.deepEqual(resolveAntigravityModel('default', 'low'), { model: null, effort: 'low' });
  assert.deepEqual(resolveAntigravityModel('default', ''), { model: null, effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-4-hydrogen', 'low'), { model: 'gemini-4-hydrogen-low', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-4-hydrogen-xhigh', 'low'), { model: 'gemini-4-hydrogen-xhigh', effort: null });
  assert.deepEqual(resolveAntigravityModel('gemini-pro-orchestrator-neon', 'low'), { model: 'gemini-pro-orchestrator-neon', effort: null });

  assert.equal(fallbackAntigravityEffort("Effort isn't adjustable for Orchestrator (Neon).", 'low'), null);
  assert.equal(fallbackAntigravityEffort('gemini-3.8-flash has no "low" effort (available: medium, high)', 'low'), 'medium');
  assert.equal(fallbackAntigravityEffort('x has no "max" effort (available: low, medium, high)', 'max'), 'low');
  assert.equal(fallbackAntigravityEffort('rate limit exceeded', 'low'), undefined);

  assert.equal(prettyAntigravityModel('default'), null);
  assert.equal(prettyAntigravityModel('gemini-4-hydrogen-low'), 'Gemini 4 Hydrogen');
  assert.equal(prettyAntigravityModel('gemini-pro-orchestrator-neon'), 'Orchestrator (Neon)');
  assert.equal(prettyAntigravityModel('claude-sonnet-5-5'), 'Claude Sonnet 5.5');
});

test('antigravitySettings locks down local tools and toggles web reading; antigravityArgs wires CLI flags', () => {
  const withoutWeb = antigravitySettings({ webSearch: false });
  assert.deepEqual(withoutWeb.permissions.allow, []);
  for (const rule of ['command(*)', 'read_file(*)', 'write_file(*)', 'execute_url(*)', 'mcp(*)', 'read_url(*)']) {
    assert.ok(withoutWeb.permissions.deny.includes(rule), rule);
  }

  const withWeb = antigravitySettings({ webSearch: true });
  assert.deepEqual(withWeb.permissions.allow, ['read_url(*)']);
  assert.ok(!withWeb.permissions.deny.includes('read_url(*)'));

  const args = antigravityArgs({ model: 'gemini-4-hydrogen', effort: 'low' }, {
    settingsFile: 'C:\\tmp\\agy-settings.json', webSearch: true, timeoutMs: 180000,
  });
  const at = (f) => args[args.indexOf(f) + 1];
  assert.equal(at('--input-format'), 'stream-json');
  assert.equal(at('--output-format'), 'stream-json');
  assert.equal(at('--settings'), 'C:\\tmp\\agy-settings.json');
  assert.equal(at('--print-timeout'), '180s');
  assert.equal(at('--model'), 'gemini-4-hydrogen-low');
  assert.ok(!args.includes('--effort'));

  const defArgs = antigravityArgs({ model: 'default', effort: 'low' }, { settingsFile: 's.json' });
  assert.ok(!defArgs.includes('--model'));
  assert.equal(defArgs[defArgs.indexOf('--effort') + 1], 'low');
  assert.ok(!antigravityArgs({ model: 'default', effort: 'low' }, { settingsFile: 's.json', effortOverride: null }).includes('--effort'));

  const line = antigravityInput('Hola');
  assert.ok(line.endsWith('\n'));
  assert.deepEqual(JSON.parse(line), { event: 'user', message: { content: 'Hola' } });
});

test('events, usage, models, auth status, and failure classification parse Antigravity CLI formats', () => {
  const stream = [
    'Warning: minor notice',
    JSON.stringify({ event: 'init', conversation_id: 'c1', init: { model: 'gemini-4-hydrogen-low' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Go to ' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: 'Deadmines.' } }),
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'Go to Deadmines.\n',
        usage: { input_tokens: 10415, output_tokens: 657, thinking_tokens: 616, cache_read_tokens: 8113, total_tokens: 11072 },
      },
    }),
  ].join('\n');
  const parsed = parseAntigravityEvents(stream);
  assert.equal(parsed.text, 'Go to Deadmines.\n');
  assert.equal(parsed.error, null);
  assert.equal(parsed.model, 'gemini-4-hydrogen-low');
  assert.deepEqual(antigravityUsage(parsed.usage), { input: 10415, cached: 8113, output: 657 });

  // Delta fallback if result.response is omitted; Claude-style uncached input_tokens.
  const claudeStyle = parseAntigravityEvents([
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: 'Hi' } }),
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', usage: { input_tokens: 278, output_tokens: 4, thinking_tokens: 12, cache_read_tokens: 30214 } } }),
  ].join('\n'));
  assert.equal(claudeStyle.text, 'Hi');
  assert.deepEqual(antigravityUsage(claudeStyle.usage), { input: 30492, cached: 30214, output: 12 });
  assert.equal(antigravityUsage(null), null);

  // Error envelopes (stream-json & single-json).
  assert.equal(parseAntigravityEvents(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'Authentication required' } })).error, 'Authentication required');
  assert.equal(parseAntigravityEvents(JSON.stringify({ status: 'ERROR', finished_reason: 'print_timeout' })).error, 'ERROR (print_timeout)');

  // JSON, ANSI/tab-separated, and space-aligned model outputs.
  const modelsJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'models',
      data: { models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }] },
    },
  });
  assert.deepEqual(parseAntigravityModels(modelsJson), [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
  assert.deepEqual(
    parseAntigravityModels('gemini-4-neon-high\tGemini 4 Neon (High)\n\x1b[1mgemini-4-hydrogen-low\x1b[0m\tGemini 4 Hydrogen (Low)'),
    [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }, { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' }],
  );
  assert.equal(
    parseAntigravityModels('Fetching available models...\ngemini-4-neon-xhigh   Gemini 4 Neon (XHigh)\ngemini-3.8-flash-low Gemini 3.8 Flash (Low)').length,
    2,
  );
  assert.deepEqual(parseAntigravityModels('connection reset'), []);

  // Auth status distinguishes logged-in, clean sign-out, and transport errors.
  assert.equal(parseAntigravityAuthStatus(0, '   \n', 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n').loggedIn, true);
  assert.deepEqual(parseAntigravityAuthStatus(1, '', 'Error: Please sign in to view available models.'), { loggedIn: false, models: [] });
  assert.deepEqual(parseAntigravityAuthStatus(1, '', 'unexpected status 401 Unauthorized'), { loggedIn: false, models: [] });
  const failedStatus = parseAntigravityAuthStatus(1, '', 'connection reset');
  assert.equal(failedStatus.loggedIn, false);
  assert.ok(failedStatus.error);

  // Failure classifier keys (and false-positive guards on embedded numbers/substrings).
  assert.equal(antigravityFailure('Please sign in').key, 'antigravitySignedOut');
  assert.equal(antigravityFailure('HTTP 401 Unauthorized').key, 'antigravitySignedOut');
  assert.equal(antigravityFailure('weekly rate limit reached').key, 'antigravityLimit');
  assert.equal(antigravityFailure('429 quota exceeded').key, 'antigravityLimit');
  assert.equal(antigravityFailure('invalid model selection (--model "x")').key, 'antigravityModel');
  assert.equal(antigravityFailure('the answer used 1429 tokens and stopped').key, 'antigravityError');
  assert.equal(antigravityFailure('bad loginHint value').key, 'antigravityError');
});

test('preset, config, web search gate, and binary discovery work for Antigravity', (t) => {
  const cfg = applyPreset({
    ...loadConfig(path.join(os.tmpdir(), 'no-config.json')),
    preset: 'antigravity',
    models: { antigravity: 'gemini-4-hydrogen' },
    efforts: { antigravity: 'medium' },
  });
  assert.equal(cfg.provider, 'antigravity');
  assert.equal(cfg.antigravity.model, 'gemini-4-hydrogen');
  assert.equal(cfg.antigravity.effort, 'medium');
  assert.equal(canSearch(cfg), true);
  assert.equal(canSearch({ ...cfg, webSearch: false }), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-agy-find-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const custom = path.join(dir, 'custom-agy.cmd');
  fs.writeFileSync(custom, '@echo off\r\n');
  assert.deepEqual(findAntigravity(custom), { path: custom, source: 'config' });

  if (isWin) {
    const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, USERPROFILE: process.env.USERPROFILE };
    process.env.LOCALAPPDATA = path.join(dir, 'Local');
    process.env.USERPROFILE = dir;
    t.after(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const nativeExe = path.join(dir, 'Local', 'agy', 'bin', 'agy.exe');
    fs.mkdirSync(path.dirname(nativeExe), { recursive: true });
    fs.writeFileSync(nativeExe, 'x');
    assert.deepEqual(findAntigravity(null), { path: nativeExe, source: 'native' });
  }
});

test('OAuth URL and pasted login-code validation reject untrusted origins, state mismatches, and injection', () => {
  const codeUrl = `https://accounts.google.com/o/oauth2/auth?response_type=code&state=st-1&redirect_uri=${encodeURIComponent(ANTIGRAVITY_CODE_REDIRECT_URI)}`;
  const parsedCode = parseAntigravityAuthUrl(codeUrl, 'code');
  assert.deepEqual(parsedCode, { authUrl: codeUrl, redirectUri: ANTIGRAVITY_CODE_REDIRECT_URI, state: 'st-1' });
  assert.equal(parseAntigravityAuthUrl(codeUrl, 'loopback'), null);

  const loopUrl = 'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=st-loop&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F';
  assert.deepEqual(parseAntigravityAuthUrl(loopUrl, 'loopback'), { authUrl: loopUrl, redirectUri: 'http://127.0.0.1:51234/', state: 'st-loop' });
  assert.equal(parseAntigravityAuthUrl('https://accounts.google.com/o/oauth2/auth?response_type=code&state=s&redirect_uri=http%3A%2F%2F%5B%3A%3A1%5D%3A45678%2Foauth-callback', 'loopback')?.state, 's');

  assert.equal(parseAntigravityAuthUrl('https://evil.example/o/oauth2/auth?response_type=code&state=s&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback', 'code'), null);
  assert.equal(parseAntigravityAuthUrl('https://accounts.google.com/o/oauth2/auth?response_type=token&state=s&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback', 'code'), null);
  assert.equal(parseAntigravityAuthUrl('https://accounts.google.com/o/oauth2/auth?response_type=code&state=s&state=s2&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback', 'code'), null);
  assert.equal(parseAntigravityAuthUrl('https://accounts.google.com/o/oauth2/auth?response_type=code&state=s&redirect_uri=http%3A%2F%2F127.0.0.1%3A80%2F', 'loopback'), null);
  assert.equal(parseAntigravityAuthUrl(`${codeUrl} extra`, 'code'), null);
  assert.equal(parseAntigravityAuthUrl(`${codeUrl}#frag`, 'code'), null);

  assert.equal(parseAntigravityLoginCode(parsedCode, '  4/0AeanS0_xyz-123  \n'), '4/0AeanS0_xyz-123');
  const fullCallback = `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=st-1&code=4%2F0AeanS0_xyz`;
  assert.equal(parseAntigravityLoginCode(parsedCode, fullCallback), fullCallback);
  assert.equal(parseAntigravityLoginCode(parsedCode, ''), null);
  assert.equal(parseAntigravityLoginCode(parsedCode, 'abc\ndef'), null);
  assert.equal(parseAntigravityLoginCode(parsedCode, `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=WRONG&code=abc`), null);
  assert.equal(parseAntigravityLoginCode(parsedCode, `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=st-1`), null);
  assert.equal(parseAntigravityLoginCode(parsedCode, 'https://evil.example/oauth-callback?state=st-1&code=abc'), null);
});

// Unified stand-in for `agy`: simulates models, chat, effort fallback, ACP OAuth, and code-paste login.
const FAKE_AGY = `
import fs from 'node:fs';
const args = process.argv.slice(2);
const logFile = process.env.FAKE_AGY_LOG;
const authFile = process.env.FAKE_AGY_AUTH_FILE;
const record = (entry) => {
  if (!logFile) return;
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  prev.push(entry);
  fs.writeFileSync(logFile, JSON.stringify(prev));
};

if (args.includes('models')) {
  const isJson = args.includes('--output-format') && args[args.indexOf('--output-format') + 1] === 'json';
  record({ cmd: 'models', args, noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });
  const authed = authFile ? fs.existsSync(authFile) : process.env.FAKE_AGY_SIGNED_OUT !== '1';
  if (!authed) {
    console.error('Error: Please sign in to view available models.');
    process.exit(1);
  }
  if (isJson && process.env.FAKE_AGY_LEGACY_MODELS === '1') {
    console.error('Error: flags provided but not defined: -output-format');
    process.exit(1);
  }
  if (isJson) {
    console.log(JSON.stringify({
      conversation_id: '', status: 'SUCCESS',
      response: 'gemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)\\n',
      command: { name: 'models', data: { models: [{ id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' }] } },
    }));
  } else {
    console.log('gemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)');
  }
  process.exit(0);
}

if (args[0] === 'acp' && process.env.FAKE_AGY_OLD_CLI === '1') {
  console.error('Error: unknown command "acp" for "agy"');
  process.exit(1);
}

if (args[0] === 'acp' && args.includes('--stdio')) {
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    const lines = buf.split(/\\r?\\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        record({ cmd: 'acp-init', noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });
        console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }] } }));
      } else if (msg.method === 'authenticate') {
        const mode = process.env.FAKE_ACP_MODE || 'delayed';
        record({ cmd: 'acp-auth', methodId: msg.params?.methodId, mode, noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });
        if (mode === 'immediate') {
          if (authFile) fs.writeFileSync(authFile, 'ok');
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        } else if (mode === 'delayed') {
          console.log('Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=loop1&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2F');
          setTimeout(() => {
            if (authFile) fs.writeFileSync(authFile, 'ok');
            console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
          }, Number(process.env.FAKE_ACP_DELAY_MS || 260));
        } else if (mode === 'no-browser') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'No browser is available here.' } }));
        } else if (mode === 'denied') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'access_denied' } }));
        }
      }
    }
  });
  setInterval(() => {}, 1000);
} else if (args[0] === 'acp' && args.includes('--login')) {
  record({ cmd: 'acp-login', pid: process.pid, noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });
  console.log('Open this link in a browser to log in with Google:\\n');
  console.log('  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=test&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=st-test-123\\n');
  console.log('Then paste the authorization code, or the full URL of the page you land on, and press Enter:');
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    const idx = buf.indexOf('\\n');
    if (idx === -1) return;
    const code = buf.slice(0, idx).trim();
    record({ cmd: 'acp-login-code', code });
    if (process.env.FAKE_AGY_EXCHANGE_FAIL === '1') {
      console.log('\\ncouldn\\'t log in: token exchange failed: oauth2: "invalid_grant"');
      process.exit(1);
    }
    if (authFile) fs.writeFileSync(authFile, 'ok');
    process.exit(0);
  });
  setInterval(() => {}, 1000);
} else {
  let stdin = '';
  process.stdin.on('data', (d) => { stdin += d; });
  process.stdin.on('end', () => {
    const settingsPath = args[args.indexOf('--settings') + 1];
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    record({ cmd: 'chat', args, stdin, settings, noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });
    if (process.env.FAKE_AGY_ORCHESTRATOR === '1' && args.includes('--effort')) {
      console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: "Effort isn't adjustable for Orchestrator (Neon)." } }));
      process.exit(1);
    }
    if (process.env.FAKE_AGY_FAIL) {
      console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: process.env.FAKE_AGY_FAIL } }));
      process.exit(1);
    }
    console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: { model: 'gemini-4-hydrogen-low' } }));
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: 'Ve a Minas de la Muerte.' } }));
    console.log(JSON.stringify({
      event: 'result',
      result: { status: 'SUCCESS', response: 'Ve a Minas de la Muerte.', usage: { input_tokens: 120, output_tokens: 15, thinking_tokens: 5, cache_read_tokens: 40 } },
    }));
  });
}
`;

function setupFakeAgy(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(dir, 'fake-agy.mjs'), FAKE_AGY);
  const bin = path.join(dir, 'agy.cmd');
  fs.writeFileSync(bin, '@node "%~dp0fake-agy.mjs" %*\r\n');
  const logFile = path.join(dir, 'calls.json');
  process.env.FAKE_AGY_LOG = logFile;
  const envKeys = ['FAKE_AGY_LOG', 'FAKE_AGY_AUTH_FILE', 'FAKE_AGY_FAIL', 'FAKE_AGY_SIGNED_OUT', 'FAKE_AGY_ORCHESTRATOR', 'FAKE_AGY_LEGACY_MODELS', 'FAKE_ACP_MODE', 'FAKE_ACP_DELAY_MS', 'FAKE_AGY_OLD_CLI', 'FAKE_AGY_EXCHANGE_FAIL'];
  t.after(async () => {
    await cancelAntigravityLogin();
    for (const k of envKeys) delete process.env[k];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const readCalls = () => (fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : []);
  return { dir, bin, logFile, readCalls };
}

test('asking through Antigravity end to end: login caching, effort retry, auth invalidation, and legacy models fallback', { skip: !isWin }, async (t) => {
  const { dir, bin, readCalls } = setupFakeAgy(t, 'fake agy ');
  const cfg = applyPreset({ ...loadConfig(path.join(dir, 'none.json')), preset: 'antigravity', timeoutMs: 30000 });
  cfg.antigravity = { ...cfg.antigravity, bin };
  const messages = [{ role: 'user', content: '¿Qué hago ahora?' }];

  // Signed-out pre-check fails fast.
  process.env.FAKE_AGY_SIGNED_OUT = '1';
  await assert.rejects(runInLang('es', () => ask(cfg, 'Eres WoW Copilot.', messages, {})), { code: 'antigravitySignedOut' });
  delete process.env.FAKE_AGY_SIGNED_OUT;

  // Normal request succeeds and cleans up temp settings file.
  const r1 = await runInLang('es', () => ask(cfg, 'Eres WoW Copilot.', messages, {}));
  assert.equal(r1.text, 'Ve a Minas de la Muerte.');
  assert.deepEqual(r1.usage, { input: 120, cached: 40, output: 15 });
  const chat1 = readCalls().find((c) => c.cmd === 'chat');
  assert.equal(chat1.noUpdate, 'true');
  assert.equal(fs.existsSync(chat1.args[chat1.args.indexOf('--settings') + 1]), false, 'temp settings removed');
  assert.ok(JSON.parse(chat1.stdin.trim()).message.content.includes('¿Qué hago ahora?'));

  // Second request reuses cached login without calling `agy models`.
  const beforeCached = readCalls().filter((c) => c.cmd === 'models').length;
  await runInLang('en', () => ask({ ...cfg, webSearch: false }, 'You are WoW Copilot.', messages, {}));
  assert.equal(readCalls().filter((c) => c.cmd === 'models').length, beforeCached);

  // Effort fallback retry when account default is Orchestrator.
  process.env.FAKE_AGY_ORCHESTRATOR = '1';
  const rOrch = await runInLang('en', () => ask(cfg, 'You are WoW Copilot.', messages, {}));
  assert.equal(rOrch.text, 'Ve a Minas de la Muerte.');
  const chats = readCalls().filter((c) => c.cmd === 'chat');
  assert.ok(chats.at(-2).args.includes('--effort') && !chats.at(-1).args.includes('--effort'));
  delete process.env.FAKE_AGY_ORCHESTRATOR;

  // Auth error clears cached login so the next call re-checks `agy models`.
  process.env.FAKE_AGY_FAIL = 'Authentication required';
  await assert.rejects(runInLang('en', () => ask(cfg, 's', messages, {})), { code: 'antigravitySignedOut' });
  delete process.env.FAKE_AGY_FAIL;
  const beforeReauth = readCalls().filter((c) => c.cmd === 'models').length;
  await runInLang('en', () => ask(cfg, 's', messages, {}));
  assert.equal(readCalls().filter((c) => c.cmd === 'models').length, beforeReauth + 1, 'login cache invalidated by auth error');

  // Legacy CLI without `--output-format` falls back to plain `agy models`.
  process.env.FAKE_AGY_LEGACY_MODELS = '1';
  const legacyStatus = await antigravityAuthStatus(bin);
  assert.equal(legacyStatus.loggedIn, true);
  const lastTwo = readCalls().slice(-2);
  assert.deepEqual(lastTwo[0].args, ['--output-format', 'json', 'models']);
  assert.deepEqual(lastTwo[1].args, ['models']);
});

const SETTLE_BUDGET_MS = 4000;

test('startAntigravityLogin runs headless ACP OAuth, falls back to code paste, and kills cancelled child', { skip: !isWin }, async (t) => {
  const { dir, bin, readCalls } = setupFakeAgy(t, 'wwcp-agy login ');
  const authFile = path.join(dir, 'authed.flag');
  process.env.FAKE_AGY_AUTH_FILE = authFile;

  // 1. Delayed ACP browser callback transitions browser -> succeeded.
  process.env.FAKE_ACP_MODE = 'delayed';
  let loggedInCount = 0;
  const opened = [];
  const s1 = await startAntigravityLogin(bin, dir, { settleMs: 120, openUrl: (u) => opened.push(u), onLoggedIn: () => { loggedInCount++; } });
  assert.equal(s1.phase, 'browser');
  assert.equal(opened.length, 0);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && antigravityLoginState().phase !== 'succeeded') await new Promise((r) => setTimeout(r, 40));
  assert.equal(antigravityLoginState().phase, 'succeeded');
  assert.equal(loggedInCount, 1);

  // 2. Immediate keyring auth succeeds before settleMs.
  process.env.FAKE_ACP_MODE = 'immediate';
  assert.equal((await startAntigravityLogin(bin, dir, { settleMs: SETTLE_BUDGET_MS, onLoggedIn: () => { loggedInCount++; } })).phase, 'succeeded');
  assert.equal(loggedInCount, 2);

  // 3. No-browser fallback spawns `acp --login`, validates code paste, and exchanges code.
  process.env.FAKE_ACP_MODE = 'no-browser';
  try { fs.unlinkSync(authFile); } catch {}
  const s3 = await startAntigravityLogin(bin, dir, { settleMs: SETTLE_BUDGET_MS, openUrl: (u) => opened.push(u), onLoggedIn: () => { loggedInCount++; } });
  assert.equal(s3.phase, 'code');
  assert.equal(opened.at(-1), s3.authUrl);

  await assert.rejects(submitAntigravityLoginCode(''));
  await assert.rejects(submitAntigravityLoginCode('bad\ncode'));
  assert.equal(antigravityLoginState().phase, 'code', 'invalid paste keeps session alive');

  const submit1 = await submitAntigravityLoginCode('4/0AeanS0_good_code');
  assert.equal(submit1.ok, true);
  assert.equal(submit1.login.phase, 'succeeded');
  assert.equal(loggedInCount, 3);
  assert.equal(readCalls().at(-1).code, '4/0AeanS0_good_code');

  // 4. Rejected exchange code sets phase = failed; cancel kills child process tree.
  process.env.FAKE_AGY_EXCHANGE_FAIL = '1';
  await startAntigravityLogin(bin, dir, { mode: 'code', openUrl: () => {} });
  await assert.rejects(submitAntigravityLoginCode('4/0Abad'));
  assert.equal(antigravityLoginState().phase, 'failed');
  delete process.env.FAKE_AGY_EXCHANGE_FAIL;

  const s6 = await startAntigravityLogin(bin, dir, { mode: 'code', openUrl: () => {} });
  assert.equal(s6.phase, 'code');
  const loginPid = readCalls().filter((c) => c.cmd === 'acp-login').at(-1).pid;
  await cancelAntigravityLogin();
  assert.equal(antigravityLoginState().phase, 'idle');
  let alive = true;
  try { process.kill(loginPid, 0); } catch (e) { alive = e?.code === 'EPERM'; }
  assert.equal(alive, false, 'cancelled login process terminated');

  // 5. Denied consent and outdated CLI transition to failed.
  process.env.FAKE_ACP_MODE = 'denied';
  assert.equal((await startAntigravityLogin(bin, dir, { settleMs: SETTLE_BUDGET_MS })).phase, 'failed');
  process.env.FAKE_AGY_OLD_CLI = '1';
  assert.equal((await startAntigravityLogin(bin, dir, { settleMs: SETTLE_BUDGET_MS })).phase, 'failed');
});

test('controller and HTTP server wire antigravity preset, status, login code submit, and cancel', { skip: !isWin }, async (t) => {
  const { dir, bin } = setupFakeAgy(t, 'wwcp-agy-http-');
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');
  fs.mkdirSync(env.dataDir, { recursive: true });
  const authFile = path.join(dir, 'authed.flag');
  process.env.FAKE_AGY_AUTH_FILE = authFile;
  process.env.FAKE_ACP_MODE = 'no-browser';

  const wowDir = path.join(dir, 'World of Warcraft', '_forever_');
  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  fs.mkdirSync(path.join(wowDir, 'WTF'), { recursive: true });
  fs.writeFileSync(path.join(env.dataDir, 'config.json'), JSON.stringify({ wowDir, antigravity: { bin } }));

  const controller = createController({ log: () => {}, openUrl: () => {} });
  const server = createServer(controller, { log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    stopAntigravityLogin();
    controller.stop();
    server.close();
    env.dataDir = prevDataDir;
    await new Promise((r) => setTimeout(r, 80));
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body = {}) => {
    const res = await fetch(`${base}/api/${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wow-copilot': '1' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  await post('install-addon');
  await post('set-ai', { preset: 'antigravity', model: 'gemini-4-hydrogen', effort: 'medium' });

  const signedOut = await post('antigravity-status');
  assert.equal(signedOut.json.installed, true);
  assert.equal(signedOut.json.loggedIn, false);
  let status = await fetch(`${base}/api/status`).then((r) => r.json());
  assert.equal(status.ai.preset, 'antigravity');
  assert.equal(status.ai.issue, 'need-login');

  // Code login + invalid code 400 + valid code 200 clears need-login.
  const started = await post('antigravity-login', { mode: 'code' });
  assert.equal(started.status, 200);
  assert.equal(started.json.login.phase, 'code');
  assert.equal((await post('antigravity-login-code', { code: 'bad\ncode' })).status, 400);
  const done = await post('antigravity-login-code', { code: '4/0Avalid-via-http' });
  assert.equal(done.status, 200);
  assert.equal(done.json.loggedIn, true);
  status = await fetch(`${base}/api/status`).then((r) => r.json());
  assert.equal(status.ai.issue, null);

  // Cancel route resets active login to idle.
  await post('antigravity-login', { mode: 'code' });
  const cancelled = await post('antigravity-login-cancel');
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.login.phase, 'idle');
});
