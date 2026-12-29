// Tool-loop driver invariants, Anthropic and OpenAI-compatible wire adapters,
// and end-to-end watcher tool-pull / session-replay integration.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ask, runToolLoop, TOOL_ROUNDS_MAX } from '../src/providers.js';
import { contextServer } from '../src/context-tools.js';
import { buildMessages, buildSystem } from '../src/prompt.js';
import { env, loadConfig, wowPaths } from '../src/config.js';
import { install } from '../src/install.js';
import { handleRequest } from '../src/watcher.js';

const toolReq = () => ({
  id: 'r1',
  question: 'What is my wool worth?',
  history: [{ q: 'hi', a: 'hello' }],
  context: {
    character: { name: 'Sharp', level: 24 },
    gear: [{ slot: 'MainHand', name: 'Sharp Sword' }],
    bank: { seenAt: '2026-12-01 12:00', items: [{ name: 'Wool', count: 40 }] },
  },
});

const usage = (input, cached, output) => ({
  input_tokens: input,
  cache_read_input_tokens: cached,
  cache_creation_input_tokens: 0,
  output_tokens: output,
});

const anthropicCfg = ({ webSearch = false, ...over } = {}) => ({
  provider: 'anthropic',
  timeoutMs: 5000,
  webSearch,
  contextTools: true,
  anthropic: { model: 'claude-test-1-1', maxTokens: 100, effort: 'low', apiKey: 'sk-test', fallbacks: false, ...over },
});

function scriptedAnthropic(script) {
  const calls = [];
  let i = 0;
  return {
    calls,
    messages: {
      create: async (params) => {
        calls.push({ ...params, messages: params.messages.map((m) => ({ ...m })) });
        const step = script[Math.min(i, script.length - 1)];
        i++;
        return typeof step === 'function' ? step(params, calls.length) : structuredClone(step);
      },
    },
  };
}

// --- Shared loop driver invariants ------------------------------------------

test('runToolLoop enforces TOOL_ROUNDS_MAX (including pauses), forces final noTools round, preserves last text, and nudges duplicate calls', async () => {
  // 1. Runaway tool loop + pause turns sharing the round cap + lastText fallback.
  const sends = [];
  let n = 0;
  const out = await runToolLoop({
    send: async (convo, { noTools } = {}) => {
      sends.push({ convo, noTools });
      if (noTools) return { stop: 'done', text: '', usage: { input: 1, cached: 0, output: 1 }, toolCalls: [], resume: null, raw: null };
      if (n < 2) {
        n++;
        return { stop: 'pause', text: 'searching...', usage: { input: 2, cached: 0, output: 1 }, toolCalls: [], resume: { role: 'assistant', content: 'p' } };
      }
      return {
        stop: 'tool_use',
        text: n === 2 ? 'thinking...' : '',
        usage: { input: 2, cached: 0, output: 1 },
        toolCalls: [{ id: '', name: 'get_bank', args: { filter: `k${n++}` } }],
        resume: { role: 'assistant', content: 'm' },
        raw: null,
      };
    },
    toolMessages: (results) => [{ role: 'tool', tool_call_id: results[0].id, content: results[0].text }],
    execute: async () => 'data',
    messages: [{ role: 'user', content: 'Q' }],
  });
  assert.equal(sends.length, TOOL_ROUNDS_MAX + 1, 'initial + capped rounds + forced final round');
  assert.equal(sends.at(-1).noTools, true);
  assert.deepEqual(out.usage, { input: 2 * TOOL_ROUNDS_MAX + 1, cached: 0, output: TOOL_ROUNDS_MAX + 1 });
  assert.equal(out.text, 'thinking...', 'preserves last non-empty text when forced round returns empty');
  // Synthetic id assigned when toolCall.id is empty.
  assert.equal(sends[3].convo.at(-1).tool_call_id, 'tool_0');

  // 2. Identical repeat call (even with reordered JSON keys) is nudged instead of re-executed.
  let dupStep = 0;
  const dupExecuted = [];
  const dupSeen = [];
  const dupOut = await runToolLoop({
    send: async (convo) => {
      dupSeen.push(convo);
      if (dupStep === 0) {
        dupStep++;
        return { stop: 'tool_use', toolCalls: [{ id: 'd0', name: 'get_gear', args: { b: 2, a: 1 } }], resume: { role: 'assistant', content: null } };
      }
      if (dupStep === 1) {
        dupStep++;
        return { stop: 'tool_use', toolCalls: [{ id: 'd1', name: 'get_gear', args: { a: 1, b: 2 } }], resume: { role: 'assistant', content: null } };
      }
      return { stop: 'done', text: 'Answered after nudge.' };
    },
    toolMessages: (results) => results.map((r) => ({ role: 'tool', tool_call_id: r.id, content: r.text })),
    execute: async (name) => { dupExecuted.push(name); return 'gear-json'; },
    messages: [{ role: 'user', content: 'Q' }],
  });
  assert.equal(dupOut.text, 'Answered after nudge.');
  assert.equal(dupExecuted.length, 1);
  assert.match(dupSeen[2].at(-1).content, /Already called get_gear/);
});

// --- Anthropic adapter ------------------------------------------------------

test('anthropic: tool pull, usage summation, rolling cache_control on pause_turn and tool_result', async () => {
  const client = scriptedAnthropic([
    { stop_reason: 'pause_turn', content: [{ type: 'text', text: 'searching...' }], usage: usage(50, 0, 2), model: 'm1' },
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'get_bank', input: {} }], usage: usage(100, 20, 5), model: 'm1' },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Wool sells at 1s50c.' }], usage: usage(200, 100, 7), model: 'm2' },
  ]);
  const dp = contextServer(toolReq());
  const out = await ask(anthropicCfg(), 'SYS', [{ role: 'user', content: 'Q' }], toolReq(), dp, { client });
  assert.equal(out.text, 'Wool sells at 1s50c.');
  assert.equal(out.model, 'm2');
  assert.deepEqual(out.usage, { input: 470, cached: 120, output: 14 });
  assert.equal(dp.stats().calls, 1);

  const first = client.calls[0];
  assert.ok(first.tools.map((x) => x.name).includes('get_bank'));
  assert.ok(!first.tools.map((x) => x.name).includes('get_pet'), 'absent sections filtered out');
  assert.equal(first.system[0].cache_control.type, 'ephemeral');

  // Rolling cache breakpoint placed on pause_turn assistant message and tool_result.
  assert.deepEqual(client.calls[1].messages[1], {
    role: 'assistant',
    content: [{ type: 'text', text: 'searching...', cache_control: { type: 'ephemeral' } }],
  });
  const toolResult = client.calls[2].messages.at(-1).content[0];
  assert.equal(toolResult.type, 'tool_result');
  assert.equal(toolResult.tool_use_id, 't1');
  assert.equal(toolResult.cache_control.type, 'ephemeral');
  assert.ok(toolResult.content.includes('"Wool"'));
});

test('anthropic: refusal errors, max_tokens appends [...], web search coexists, null dataPlane omits tools', async () => {
  const refused = scriptedAnthropic([{ stop_reason: 'refusal', content: [], usage: usage(1, 0, 1), model: 'm' }]);
  await assert.rejects(
    ask(anthropicCfg(), 'S', [{ role: 'user', content: 'Q' }], toolReq(), contextServer(toolReq()), { client: refused }),
    { code: 'refused' },
  );

  const clipped = scriptedAnthropic([{ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'The best is' }], usage: usage(1, 0, 9), model: 'm' }]);
  const out = await ask(anthropicCfg(), 'S', [{ role: 'user', content: 'Q' }], toolReq(), null, { client: clipped });
  assert.equal(out.text, 'The best is [...]');
  assert.equal(clipped.calls[0].tools, undefined);
  assert.equal(clipped.calls[0].system[0].text, 'S');

  const withSearch = scriptedAnthropic([{ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: usage(1, 0, 1), model: 'm' }]);
  await ask(anthropicCfg({ webSearch: true }), 'S', [{ role: 'user', content: 'Q' }], toolReq(), contextServer(toolReq()), { client: withSearch });
  const names = withSearch.calls[0].tools.map((x) => x.name);
  assert.ok(names.includes('web_search') && names.includes('get_context_index'));
});

// --- OpenAI-compatible adapter ----------------------------------------------

const openaiCfg = (baseUrl, over = {}) => ({
  provider: 'openai',
  timeoutMs: 5000,
  contextTools: true,
  openai: { baseUrl, model: 'test-model', apiKey: 'k', ...over },
});

const openaiResponse = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('openai-compatible: tool loop sums usage, assigns missing ids, replays reasoning_content, and uses a fresh timeout signal per round', async (t) => {
  const bodies = [];
  const signals = [];
  const replies = [
    {
      choices: [{
        message: {
          content: null,
          reasoning_content: 'thinking...',
          tool_calls: [{ type: 'function', function: { name: 'get_bank', arguments: '{}' } }],
        },
      }],
      usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
    },
    {
      choices: [{ message: { content: 'Sell it in Stormwind.' } }],
      usage: { prompt_tokens: 150, completion_tokens: 8, total_tokens: 158 },
    },
  ];
  let n = 0;
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    signals.push(init.signal);
    return openaiResponse(replies[Math.min(n++, replies.length - 1)]);
  };

  const out = await ask(openaiCfg('https://a.test/v1'), 'SYS', [{ role: 'user', content: 'Q' }], toolReq(), contextServer(toolReq()));
  assert.equal(out.text, 'Sell it in Stormwind.');
  assert.deepEqual(out.usage, { input: 250, cached: 0, output: 13 });
  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1], 'each round gets its own AbortSignal timeout');

  const assistant = bodies[1].messages[2];
  assert.equal(assistant.reasoning_content, 'thinking...');
  assert.deepEqual(assistant.tool_calls, [{ id: 'call_0', type: 'function', function: { name: 'get_bank', arguments: '{}' } }]);
  assert.equal(bodies[1].messages[3].role, 'tool');
  assert.equal(bodies[1].messages[3].tool_call_id, 'call_0');
  assert.ok(bodies[1].messages[3].content.includes('"Wool"'));
});

test('openai-compatible: HTTP 400 tools-unsupported falls back to inline context; unrelated 400 fails fast', async (t) => {
  const bodies = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (_url, init) => {
    const body = init ? JSON.parse(init.body) : null;
    bodies.push(body);
    if (body?.tools) return openaiResponse({ error: { message: 'tools are not supported' } }, 400);
    return openaiResponse({ choices: [{ message: { content: 'Answered inline.' } }], usage: { prompt_tokens: 40, completion_tokens: 4, total_tokens: 44 } });
  };

  const cfg = openaiCfg('https://b.test/v1');
  const req = toolReq();
  const forked = buildMessages(req, { contextTools: true });
  const out = await ask(cfg, 'SYS', forked, req, contextServer(req), { fallbackSystem: 'INLINE_SYS' });
  assert.equal(out.text, 'Answered inline.');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].tools, undefined);
  assert.equal(bodies[1].messages[0].content, 'INLINE_SYS');
  assert.ok(bodies[1].messages.at(-1).content.includes('"bank"'), 'fallback includes full inline context');

  bodies.length = 0;
  globalThis.fetch = async (_url, init) => {
    bodies.push(init ? JSON.parse(init.body) : null);
    return openaiResponse({ error: { message: 'max_tokens must be positive' } }, 400);
  };
  await assert.rejects(ask(cfg, 'SYS', forked, req, contextServer(req)), /HTTP 400/);
  assert.equal(bodies.length, 1);
});

test('openai-compatible: malformed JSON tool args return a retryable error instead of silent {}', async (t) => {
  const bodies = [];
  const replies = [
    { choices: [{ message: { tool_calls: [{ id: 'bad1', type: 'function', function: { name: 'get_bank', arguments: '{not-valid-json' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    { choices: [{ message: { content: 'Fixed and answered.' } }], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } },
  ];
  let n = 0;
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return openaiResponse(replies[Math.min(n++, replies.length - 1)]);
  };

  const dp = contextServer(toolReq());
  const out = await ask(openaiCfg('https://badargs.test/v1'), 'S', [{ role: 'user', content: 'Q' }], toolReq(), dp);
  assert.equal(out.text, 'Fixed and answered.');
  assert.equal(dp.stats().calls, 0);
  assert.match(bodies[1].messages.at(-1).content, /Invalid JSON arguments for get_bank/);
});

// --- End-to-end watcher integration -----------------------------------------

test('handleRequest forks context for tool pull, emits events, writes Inbox.lua, and replays session turns', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-loop-data-'));
  const wowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-wow-'));
  const prevDataDir = env.dataDir;
  env.dataDir = dataDir;
  t.after(() => {
    env.dataDir = prevDataDir;
    fs.rmSync(wowDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(wowDir, 'Interface', 'AddOns'), { recursive: true });
  const cfg = {
    ...loadConfig(path.join(os.tmpdir(), 'no-config.json')),
    wowDir,
    slots: 2,
    signals: 5,
    provider: 'openai',
    contextTools: true,
    timeoutMs: 5000,
    providerRetries: [],
  };
  cfg.openai = { baseUrl: 'REPLACED', model: 'scripted' };
  install(cfg, { log: () => {}, resetState: false });

  const bodies = [];
  const replies = [
    { choices: [{ message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_bank', arguments: '{}' } }] } }], usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } },
    { choices: [{ message: { content: 'Wool sells for about 1s50c.' } }], usage: { prompt_tokens: 80, completion_tokens: 6, total_tokens: 86 } },
    { choices: [{ message: { content: 'Linen is cheaper.' } }], usage: { prompt_tokens: 90, completion_tokens: 4, total_tokens: 94 } },
  ];
  let step = 0;
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(replies[Math.min(step++, replies.length - 1)]));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  cfg.openai.baseUrl = `http://127.0.0.1:${srv.address().port}/v1`;

  const events = [];
  const state = { nextSig: 1, answers: [], processed: [] };
  const opts = { cfg, paths: wowPaths(wowDir), state, system: buildSystem(''), save: () => {}, log: () => {}, onEvent: (e) => events.push(e) };
  const chat = { id: 7, title: 'Wool' };

  const a1 = await handleRequest({
    id: 'e2e-1',
    sig: 1,
    charKey: 'Sharp-Forever',
    chat,
    seen: { count: 0 },
    question: 'What is my wool worth?',
    context: {
      character: { name: 'Sharp', class: 'Hunter', level: 24 },
      position: { zone: 'Stormwind' },
      bank: { seenAt: '2026-12-01 12:00', items: [{ name: 'Wool', count: 40 }] },
    },
    history: [],
  }, opts);

  assert.ok(a1.ok);
  assert.equal(a1.answer, 'Wool sells for about 1s50c.');
  assert.deepEqual(a1.tokens, { i: 130, c: 0, o: 11 });
  assert.deepEqual(events.map((e) => e.type), ['question', 'think', 'tool', 'think', 'answer']);
  assert.equal(events[2].tool, 'get_bank');

  const firstUser = bodies[0].messages.at(-1).content;
  assert.ok(firstUser.includes('"character"') && !firstUser.includes('"bank"'));
  assert.ok(fs.readFileSync(path.join(wowPaths(wowDir).slotDir(1), 'Inbox.lua'), 'utf8').includes('Wool sells for about 1s50c.'));

  // Second question signed at e2e-1 replays turn 1 from the app's session log even with empty inline history.
  await handleRequest({
    id: 'e2e-2',
    sig: 2,
    charKey: 'Sharp-Forever',
    chat,
    seen: { count: 1, last: 'e2e-1' },
    question: 'And linen?',
    context: { character: { name: 'Sharp', class: 'Hunter', level: 24 } },
    history: [],
  }, opts);
  const secondConvo = bodies[2].messages.filter((m) => m.role !== 'system');
  assert.deepEqual(secondConvo.slice(0, 2), [
    { role: 'user', content: 'What is my wool worth?' },
    { role: 'assistant', content: 'Wool sells for about 1s50c.' },
  ]);
  assert.ok(secondConvo.at(-1).content.includes('And linen?'));
});
