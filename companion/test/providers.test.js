// Provider presets, token usage math, CLI argument quoting, sandbox sweep,
// capability flags, HTTP error mapping, and 503 busy retries.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyPreset, DEFAULTS, merge, normalizeBaseUrl } from '../src/config.js';
import {
  anthropicWebTools, ask, askWithRetries, canSearch, claudeCodeArgs, claudeCodeUsage,
  openaiUsage, retryableProviderError, sweepSandbox, tokenUsage,
} from '../src/providers.js';
import { shellQuote } from '../src/cli-common.js';

test('token usage accounting: claudeCodeUsage, tokenUsage clamping, and openaiUsage reasoning tokens', () => {
  const json = {
    usage: { input_tokens: 2, cache_read_input_tokens: 649, cache_creation_input_tokens: 3120, output_tokens: 24 },
    modelUsage: {
      'claude-sonnet-5-5': { inputTokens: 10, cacheReadInputTokens: 9000, cacheCreationInputTokens: 3000, outputTokens: 200 },
      'claude-haiku-5-5': { inputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 20 },
    },
  };
  assert.deepEqual(claudeCodeUsage(json), { input: 12015, cached: 9000, output: 220 });
  assert.deepEqual(claudeCodeUsage({ usage: json.usage }), { input: 3771, cached: 649, output: 24 }, 'legacy fallback without modelUsage');
  assert.equal(claudeCodeUsage({}), null);
  assert.deepEqual(tokenUsage('7', undefined, -3), { input: 7, cached: 0, output: 0 });

  // xAI bills reasoning tokens outside completion_tokens (total_tokens - prompt_tokens > completion_tokens).
  assert.deepEqual(
    openaiUsage({
      prompt_tokens: 32,
      completion_tokens: 9,
      total_tokens: 135,
      prompt_tokens_details: { cached_tokens: 6 },
      completion_tokens_details: { reasoning_tokens: 94 },
    }),
    { input: 32, cached: 6, output: 103 },
  );
  // OpenAI includes reasoning inside completion_tokens: unchanged.
  assert.deepEqual(
    openaiUsage({ prompt_tokens: 10, completion_tokens: 50, total_tokens: 60, completion_tokens_details: { reasoning_tokens: 40 } }),
    { input: 10, cached: 0, output: 50 },
  );
});

test('claudeCodeArgs isolates CLI sessions and quotes spaced paths for Windows cmd.exe', () => {
  const args = claudeCodeArgs({ model: 'sonnet', effort: 'low' }, 'C:\\tmp\\sys.txt', false);
  const at = (list, flag) => list[list.indexOf(flag) + 1];
  assert.equal(at(args, '--system-prompt-file'), 'C:\\tmp\\sys.txt');
  assert.ok(args.includes('--no-session-persistence'));
  assert.equal(at(args, '--tools'), '');
  assert.equal(at(args, '--setting-sources'), '');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(at(args, '--model'), 'sonnet');
  assert.equal(at(args, '--effort'), 'low');

  const viaShell = claudeCodeArgs({ model: 'default' }, 'x', true);
  assert.equal(at(viaShell, '--tools'), '""');
  assert.ok(!viaShell.includes('--model'), '"default" omits --model');

  const sys = 'C:\\Users\\John Smith\\AppData\\Local\\Temp\\wow-copilot-cli\\system-1-2.txt';
  const mcp = 'C:\\Users\\John Smith\\AppData\\Local\\Temp\\wow-copilot-cli\\mcp-1-2.json';
  const quoted = shellQuote(claudeCodeArgs({ model: 'sonnet', extraArgs: ['--tag', 'my tag'] }, sys, true, { mcpConfig: mcp }));
  assert.equal(at(quoted, '--system-prompt-file'), `"${sys}"`);
  assert.equal(at(quoted, '--mcp-config'), `"${mcp}"`);
  assert.equal(at(quoted, '--tag'), '"my tag"');
  assert.equal(at(quoted, '--tools'), '""');
});

test('applyPreset configures endpoints, models, effort overrides, and baseUrl normalization', () => {
  assert.equal(normalizeBaseUrl(' localhost:1234/v1/ '), 'http://localhost:1234/v1');
  assert.equal(normalizeBaseUrl('https://openrouter.ai/api/v1'), 'https://openrouter.ai/api/v1');
  assert.equal(normalizeBaseUrl('   '), '');

  const grok = applyPreset({ preset: 'grok', keys: { grok: 'xai-test' }, models: { grok: 'custom-grok' } });
  assert.equal(grok.provider, 'openai');
  assert.equal(grok.openai.baseUrl, 'https://api.x.ai/v1');
  assert.equal(grok.openai.model, 'custom-grok');
  assert.deepEqual(grok.openai.params, { reasoning_effort: 'low' });

  // Effort overrides apply per preset and fall back to low on unknown values.
  assert.deepEqual(applyPreset({ preset: 'grok', efforts: { grok: 'high' } }).openai.params, { reasoning_effort: 'high' });
  assert.deepEqual(applyPreset({ preset: 'grok', efforts: { grok: 'invalid' } }).openai.params, { reasoning_effort: 'low' });
  assert.deepEqual(applyPreset({ preset: 'gemini', efforts: { grok: 'high', gemini: 'medium' } }).openai.params, { reasoning_effort: 'medium' });
  assert.equal(applyPreset({ preset: 'openai' }).openai.params, null);

  const subs = { efforts: { 'claude-code': 'high', codex: 'medium', claude: 'medium' } };
  assert.equal(applyPreset({ ...subs, preset: 'claude-code', claudeCode: { effort: 'low' } }).claudeCode.effort, 'high');
  assert.equal(applyPreset({ ...subs, preset: 'codex', codex: { effort: 'low' } }).codex.effort, 'medium');
  assert.equal(applyPreset({ ...subs, preset: 'claude', anthropic: { effort: 'low' } }).anthropic.effort, 'medium');

  const customOpenAI = applyPreset(merge(DEFAULTS, { preset: 'openai', bases: { openai: 'http://192.168.1.50:8080/v1' } }));
  assert.equal(customOpenAI.openai.baseUrl, 'http://192.168.1.50:8080/v1');
  assert.equal(applyPreset(merge(DEFAULTS, { preset: 'openai', bases: { openai: null } })).openai.baseUrl, 'http://localhost:11434/v1');
});

test('canSearch and anthropicWebTools match provider capabilities', () => {
  assert.equal(canSearch({ provider: 'claude-code' }), true);
  assert.equal(canSearch({ provider: 'anthropic', webSearch: false }), false);
  assert.equal(canSearch({ provider: 'openai' }), true);
  assert.equal(canSearch({ provider: 'openai', webSearch: false }), false);
  assert.equal(canSearch({ provider: 'echo' }), false);

  const opusTools = anthropicWebTools('claude-opus-5-5').map((x) => x.name);
  const haikuTools = anthropicWebTools('claude-haiku-5-5').map((x) => x.name);
  assert.ok(opusTools.includes('web_search') && opusTools.includes('web_fetch'));
  assert.deepEqual(haikuTools, ['web_search']);
});

test('OpenAI-compatible ask maps auth/credit/rate-limit/model/network errors and retries 503 overload', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const calls = [];
  const reply = (status, body) => {
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), { status });
    };
  };

  const grok = applyPreset({ preset: 'grok', keys: { grok: 'xai-test' }, timeoutMs: 5000 });
  reply(200, {
    model: grok.openai.model,
    choices: [{ message: { content: 'Hola' } }],
    usage: { prompt_tokens: 32, completion_tokens: 9, total_tokens: 135, prompt_tokens_details: { cached_tokens: 6 } },
  });
  const out = await ask(grok, 'system', [{ role: 'user', content: 'hi' }]);
  assert.equal(out.text, 'Hola');
  assert.deepEqual(out.usage, { input: 32, cached: 6, output: 103 });
  assert.equal(calls[0].url, 'https://api.x.ai/v1/chat/completions');
  assert.equal(calls[0].init.headers.authorization, 'Bearer xai-test');
  assert.equal(JSON.parse(calls[0].init.body).reasoning_effort, 'low');

  reply(403, { code: 'forbidden', error: "Your newly created team doesn't have any credits yet." });
  await assert.rejects(ask(grok, 's', []), { code: 'apiNoCredit' });
  reply(400, { error: 'Incorrect API key provided: xa***st.' });
  await assert.rejects(ask(grok, 's', []), { code: 'badKey' });
  reply(429, { error: 'Too many requests' });
  await assert.rejects(ask(grok, 's', []), { code: 'apiRateLimit' });

  const gem = applyPreset({ preset: 'gemini', keys: { gemini: 'AIza-test' }, timeoutMs: 5000 });
  reply(404, [{ error: { code: 404, message: 'This model models/gemini-2.5-flash is no longer available to new users.' } }]);
  await assert.rejects(ask({ ...gem, openai: { ...gem.openai, model: 'gemini-2.5-flash' } }, 's', []), { code: 'modelGone' });

  // 503 overload retries and succeeds when the server recovers.
  let attempts = 0;
  globalThis.fetch = async () => (++attempts === 1
    ? new Response('{"error":{"code":503,"message":"The model is overloaded."}}', { status: 503 })
    : new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }));
  assert.equal((await ask({ ...gem, busyRetryMs: [1, 1] }, 's', [])).text, 'ok');
  assert.equal(attempts, 2);

  // Persistent 503 fails with apiBusy after retries exhaust.
  reply(503, { error: { code: 503, message: 'The model is overloaded.' } });
  await assert.rejects(ask({ ...gem, busyRetryMs: [1, 1] }, 's', []), { code: 'apiBusy' });

  // Unreachable local server reports the target URL rather than raw "fetch failed".
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  const local = applyPreset({ preset: 'openai', bases: { openai: 'http://localhost:9231/v1' }, timeoutMs: 5000 });
  await assert.rejects(ask(local, 's', []), (e) => e.code === 'apiUnreachable' && e.message.includes('http://localhost:9231/v1/chat/completions'));
});

test('sweepSandbox removes leftover files and subdirectories', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-sandbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'codex-answer-1-2.txt'), 'private answer');
  fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'nested', 'context-1-2.json'), '{}');
  sweepSandbox(dir);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('askWithRetries retries transient errors and bails out immediately on fatal provider codes', async () => {
  assert.equal(retryableProviderError(new Error('HTTP 502 bad gateway')), true);
  assert.equal(retryableProviderError(Object.assign(new Error('bad key'), { code: 'badKey' })), false);
  assert.equal(retryableProviderError(Object.assign(new Error('no credit'), { code: 'apiNoCredit' })), false);

  const delays = [];
  let hits = 0;
  const ok = await askWithRetries(
    async () => {
      hits++;
      if (hits < 3) throw new Error('HTTP 502');
      return 'recovered';
    },
    { retries: [100, 200], wait: async (ms) => { delays.push(ms); } },
  );
  assert.equal(ok, 'recovered');
  assert.equal(hits, 3);
  assert.deepEqual(delays, [100, 200]);

  let fatalHits = 0;
  await assert.rejects(
    askWithRetries(
      async () => { fatalHits++; throw Object.assign(new Error('invalid key'), { code: 'badKey' }); },
      { retries: [100, 200], wait: async () => {} },
    ),
    { code: 'badKey' },
  );
  assert.equal(fatalHits, 1, 'fatal error is not retried');

  let exhaustHits = 0;
  await assert.rejects(
    askWithRetries(
      async () => { exhaustHits++; throw new Error('still 502'); },
      { retries: [50], wait: async () => {} },
    ),
    /still 502/,
  );
  assert.equal(exhaustHits, 2, 'stops after retries exhaust');
});
