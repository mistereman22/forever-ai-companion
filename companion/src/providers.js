// AI providers. Each returns { text, model }.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { flattenPrompt } from './prompt.js';
import { anthropicTools, openaiTools, TOOL_NAMES } from './context-tools.js';
import { MCP_SERVER_NAME, contextMcpPayload, contextMcpSpawn } from './mcp.js';
import { findClaudeCode, spawnArgs } from './claude-code.js';
import { err, t } from './i18n.js';
import {
  CODEX_DISABLE, CODEX_MODELS, CODEX_MUST_DISABLE, codexArgs, codexAuthStatus, codexFailure, findCodex, parseCodexEvents,
  rejectedCodexFeatures, shellQuote,
} from './codex.js';
import {
  ANTIGRAVITY_NOTE, antigravityArgs, antigravityAuthStatus, antigravityFailure, antigravityInput, antigravitySettings, antigravityUsage,
  fallbackAntigravityEffort, findAntigravity, parseAntigravityEvents, prettyAntigravityModel,
} from './antigravity.js';

// Tokens an answer used, the same shape for every provider (shown in the game):
// input = everything the AI read (including what came from the cache),
// cached = the part of input read from the cache, output = what it wrote.
export function tokenUsage(input = 0, cached = 0, output = 0) {
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  return { input: n(input), cached: n(cached), output: n(output) };
}

function addUsage(total, u) {
  return total ? tokenUsage(total.input + u.input, total.cached + u.cached, total.output + u.output) : u;
}

// Claude Code's JSON result: modelUsage adds up every model call of the
// question (web searches included).
export function claudeCodeUsage(json) {
  const models = Object.values(json?.modelUsage || {});
  if (models.length) {
    return models.reduce((t, m) => addUsage(t, tokenUsage(
      (m.inputTokens || 0) + (m.cacheReadInputTokens || 0) + (m.cacheCreationInputTokens || 0),
      m.cacheReadInputTokens, m.outputTokens,
    )), null);
  }
  const u = json?.usage;
  if (!u) return null;
  return tokenUsage((u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), u.cache_read_input_tokens, u.output_tokens);
}

// Models that accept server-side refusal fallbacks (`fallbacks: "default"`).
const FALLBACK_MODELS = new Set(['claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

// Providers that can search the web (WoW Forever is newer than the models).
export function canSearch(cfg) {
  return cfg.webSearch !== false && ['claude-code', 'anthropic', 'codex', 'antigravity'].includes(cfg.provider);
}

// Providers that pull context with tools when the switch is on: the API
// providers inside ask()'s tool loop; claude-code and codex through a
// per-question MCP server (see mcp.js). Antigravity has no MCP settings we
// could set for one question, so it always gets the full inline context.
export function supportsContextTools(cfg) {
  return cfg.contextTools === true && ['anthropic', 'openai', 'claude-code', 'codex'].includes(cfg.provider);
}

// Tool rounds per question (pauses and pulls share the count). On the last
// one the send goes out with no tools at all, so the loop ends in an answer
// and never in an error: tool_choice values are not portable across the
// OpenAI-compatible servers, but an absent tools field is.
export const TOOL_ROUNDS_MAX = 8;

// The tool loop shared by the API providers. `send` performs one request and
// returns a normalized step: stop 'tool_use' (serve `toolCalls`), 'pause' (a
// web search paused server-side, resumed at most 3 times) or 'done'; `resume`
// is the assistant message to append to the conversation when continuing.
// `toolMessages(results)` shapes the answered calls back into provider
// messages; `execute` serves one call (null = no tools to serve). The loop
// owns the round cap and tracks usage plus the model's last words, for when
// the final response has none. A 'done' with no text (some reasoning servers
// end the turn without writing the answer right after tool results) does not
// end the loop: the model is asked again over the same conversation, tools
// included — its follow-up tool calls are served like any other; only the
// round-cap forced round drops them. A `silentNudge` message (the
// OpenAI-compatible path passes one) is appended to the conversation on the
// first silent round: a plain user message that breaks the model out of
// repeating the same unusable reply.
export async function runToolLoop({ send, toolMessages, execute, messages, onThink, silentNudge }) {
  let usage = null;
  let lastText = '';
  const note = (step) => {
    if (step.usage) usage = addUsage(usage, step.usage);
    if (step.text) lastText = step.text;
  };
  const round = async (convo, opts) => {
    const started = Date.now();
    const step = await send(convo, opts);
    onThink?.(Math.round((Date.now() - started) / 1000));
    return step;
  };
  let convo = messages;
  let step = await round(convo, {});
  note(step);
  let pauses = 0;
  let rounds = 0;
  let served = 0;
  let nudged = false;
  while (step.stop === 'pause' || (execute && (step.stop === 'tool_use' || (step.stop === 'done' && !step.text)))) {
    if (step.stop === 'pause') {
      if (++pauses > 3) break;
      convo = [...convo, step.resume];
    } else if (step.stop === 'tool_use') {
      const results = [];
      for (const call of step.toolCalls) {
        results.push({ id: call.id || `tool_${served++}`, text: await execute(call.name, call.args) });
      }
      if (!results.length) break;
      convo = [...convo, step.resume, ...toolMessages(results)];
    } else if (silentNudge && !nudged) {
      convo = [...convo, silentNudge];
      nudged = true;
    }
    // done with no text: nothing else to append — the conversation still ends
    // with the tool results (or the question, or the nudge).
    if (++rounds >= TOOL_ROUNDS_MAX) {
      if (step.text) break;
      step = await round(convo, { noTools: true });
      note(step);
      break;
    }
    step = await round(convo, {});
    note(step);
  }
  return { step, text: step.text || lastText, usage };
}

// Server-side web tools for the Claude API. The newest variants (dynamic
// filtering) need Opus/Sonnet 4.6 or later; Haiku uses the basic web search.
export function anthropicWebTools(model) {
  if (/haiku/.test(model)) return [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }];
  return [
    { type: 'web_search_20260209', name: 'web_search', max_uses: 3 },
    { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 2 },
  ];
}

// Pins each send's last message as a rolling cache breakpoint, so the next
// round of the tool loop reads everything before it as a cache hit.
const cacheTail = (msgs) => {
  const last = msgs[msgs.length - 1];
  if (!last || !Array.isArray(last.content) || !last.content.length) return msgs;
  const content = last.content.slice();
  content[content.length - 1] = { ...content[content.length - 1], cache_control: { type: 'ephemeral' } };
  return [...msgs.slice(0, -1), { ...last, content }];
};

// Input tokens include the cache reads and the cache writes.
const anthropicUsage = (u) => {
  if (!u) return null;
  const cached = u.cache_read_input_tokens || 0;
  return tokenUsage((u.input_tokens || 0) + cached + (u.cache_creation_input_tokens || 0), cached, u.output_tokens);
};

async function anthropic(cfg, system, messages, req, dataPlane = null, deps = {}) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const c = cfg.anthropic;
  const client = deps.client || new Anthropic(c.apiKey ? { apiKey: c.apiKey } : {});
  const sys = dataPlane ? `${system}\n\n${dataPlane.systemSection()}` : system;
  const params = {
    model: c.model,
    max_tokens: c.maxTokens,
    // Stable prefix (rules + server knowledge) first so it can be cached.
    system: [{ type: 'text', text: sys, cache_control: { type: 'ephemeral' } }],
    output_config: { effort: c.effort },
  };
  if (canSearch(cfg)) params.tools = anthropicWebTools(c.model);
  if (dataPlane) params.tools = [...(params.tools || []), ...anthropicTools()];
  // One normalized step per response, so runToolLoop can drive the loop.
  const send = async (convo, { noTools } = {}) => {
    const body = { ...params, messages: cacheTail(convo) };
    // The forced last round carries no tools: with nothing declared, the model
    // can only answer from what the pulls gave it.
    if (noTools) delete body.tools;
    const response = await (c.fallbacks && FALLBACK_MODELS.has(c.model)
      ? client.beta.messages.create({ ...body, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { timeout: cfg.timeoutMs })
      : client.messages.create(body, { timeout: cfg.timeoutMs }));
    const content = response.content || [];
    return {
      stop: response.stop_reason === 'pause_turn' ? 'pause' : response.stop_reason === 'tool_use' ? 'tool_use' : 'done',
      // With web search the answer comes in several text blocks (one per citation).
      text: content.filter((b) => b.type === 'text').map((b) => b.text).join(''),
      usage: anthropicUsage(response.usage),
      toolCalls: content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} })),
      resume: { role: 'assistant', content: response.content },
      raw: response,
    };
  };
  const toolMessages = (results) => [{ role: 'user', content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.text })) }];
  let out;
  try {
    out = await runToolLoop({ send, toolMessages, execute: dataPlane ? (name, args) => dataPlane.call(name, args) : null, messages, onThink: deps.onThink });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) {
      throw err('claudeBadKey');
    } else if (error instanceof Anthropic.PermissionDeniedError) {
      throw err('claudeNoPermission');
    } else if (error instanceof Anthropic.RateLimitError) {
      throw err('apiRateLimit');
    } else if (error instanceof Anthropic.BadRequestError) {
      throw err('apiRejected', { error: error.message });
    } else if (error instanceof Anthropic.APIError) {
      throw err('anthropicError', { status: error.status ?? 'network', error: error.message });
    }
    throw error;
  }
  if (out.step.raw.stop_reason === 'refusal') {
    throw err('refused');
  }
  // A reasoning-only final response (the output budget ran out mid-thought,
  // or the model had nothing to say after the pulls) carries no answer: noText,
  // the same failure the OpenAI-compatible path raises, so the whole question
  // retries instead of reaching the player as an empty or "[...]" answer.
  if (!out.text) throw err('noText');
  if (out.step.raw.stop_reason === 'max_tokens') return { text: `${out.text} [...]`, model: out.step.raw.model, usage: out.usage };
  return { text: out.text, model: out.step.raw.model, usage: out.usage };
}

// Waits between tries when the provider is overloaded (503) or hiccups (500).
export const BUSY_RETRY_MS = [2000, 5000];

const FATAL_PROVIDER_CODES = new Set([
  'badKey', 'claudeBadKey', 'claudeSignedOut', 'claudeNoPermission', 'claudeMissing',
  'codexMissing', 'codexSignedOut', 'codexModel', 'antigravityMissing', 'antigravitySignedOut',
  'antigravityModel', 'apiNoCredit', 'modelGone', 'refused', 'codexUnsafe',
]);

export const retryableProviderError = (e) => !e?.code || !FATAL_PROVIDER_CODES.has(e.code);

// Waits between whole-question retries; cfg.providerRetries overrides.
export const PROVIDER_RETRIES = [2000, 6000];

export async function askWithRetries(ask, { retries = PROVIDER_RETRIES, wait, onRetry } = {}) {
  const pause = wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await ask();
    } catch (e) {
      if (attempt >= retries.length || !retryableProviderError(e)) throw e;
      onRetry?.(e, attempt + 1, retries[attempt]);
      await pause(retries[attempt]);
    }
  }
}

// Tool arguments arrive as a JSON string; broken ones become {}.
function parseToolArgs(raw) {
  try {
    const args = JSON.parse(raw || '{}');
    return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  } catch {
    return {};
  }
}

// Harmony models (gpt-oss) behind simple routers leak their channel tokens
// into the tool name and lose the "get_" head ("quests<|channel|>json" for
// get_quests): strip the tokens, then accept the bare tail of a real tool
// name. Well-behaved servers send exact names and never hit the fallback.
const SPECIAL_TOKEN = /<\|[^|>]*\|>/g;

function repairToolName(name) {
  const raw = String(name || '');
  // The intended name is whatever came before the first leaked token; only
  // fall back to stripping tokens when the leak led the field.
  const head = raw.split(/<\|/)[0].trim();
  const clean = (head || raw.replace(SPECIAL_TOKEN, '')).trim();
  if (!clean || TOOL_NAMES.includes(clean)) return clean;
  return TOOL_NAMES.find((t) => t.endsWith(`_${clean}`)) || clean;
}

// Content: some routers drop the Harmony final channel and answer null
// content with the answer sitting in the reasoning trace; dig it out — the
// text after the last "<|channel|>final", cut at the stream end markers.
function rescueFinalChannel(content, reasoning) {
  if (content != null && content !== '') return content;
  if (typeof reasoning !== 'string' || !/<\|channel\|>\s*final/.test(reasoning)) return content;
  const tail = reasoning.split(/<\|channel\|>\s*final/).pop() || '';
  const clean = tail.split(/<\|(?:end|return|call)\|>/)[0].replace(SPECIAL_TOKEN, '').trim();
  return clean || content;
}

// The silent-round nudge (see runToolLoop): OpenAI-compatible servers
// sometimes drop a tool call or answer null content, and re-sending the same
// conversation just gets the same broken reply. A plain user message breaks
// the loop — and teaches the escape that fixes the dropped-call cases.
// Anthropic turns are structured and never mangle this way: no nudge there.
const SILENT_NUDGE = {
  role: 'user',
  content: 'Your last reply came back empty and could not be used. Answer the question now in plain text with what you have found, or call a tool again with valid JSON arguments (escape any quotation marks inside strings with a backslash).',
};

async function openaiCompatible(cfg, system, messages, req, dataPlane = null, deps = {}) {
  const c = cfg.openai;
  const key = c.apiKey || (c.apiKeyEnv && process.env[c.apiKeyEnv]);
  const signal = AbortSignal.timeout(cfg.timeoutMs);
  const url = `${c.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const headers = { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) };
  const sendRaw = async (body) => {
    const payload = JSON.stringify(body);
    const doFetch = () => fetch(url, { method: 'POST', headers, body: payload, signal }).catch((e) => {
      // A server that is off, or a wrong port or address: say so instead of
      // the raw "fetch failed". The question's own timeout keeps its error.
      if (e?.name === 'AbortError' || e?.name === 'TimeoutError') throw e;
      throw err('apiUnreachable', { url });
    });
    let res = await doFetch();
    for (const wait of cfg.busyRetryMs ?? BUSY_RETRY_MS) {
      if (res.status !== 503 && res.status !== 500) break;
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, wait));
      res = await doFetch();
    }
    if (res.status === 503) throw err('apiBusy');
    const failure = res.ok ? '' : await res.text();
    // No credit left (xAI answers 403, OpenAI 429 "insufficient_quota"): not a wrong key.
    if ([402, 403, 429].includes(res.status) && /credit|insufficient_quota|spending limit|billing/i.test(failure)) throw err('apiNoCredit');
    if (res.status === 401 || res.status === 403 || (res.status === 400 && /api[_ ]?key/i.test(failure))) {
      throw err('badKey');
    }
    if (res.status === 429) throw err('apiRateLimit');
    // The provider retired the model (Gemini: "models/x is no longer available").
    if (res.status === 404 && /model/i.test(failure)) throw err('modelGone', { model: c.model });
    if (!res.ok) {
      const e = new Error(`HTTP ${res.status}: ${failure.slice(0, 300)}`);
      e.status = res.status;
      throw e;
    }
    return res.json();
  };

  const tools = dataPlane ? openaiTools() : null;
  const sys = dataPlane ? `${system}\n\n${dataPlane.systemSection()}` : system;
  const base = { ...(c.params || {}), model: c.model };
  let callSeq = 0;
  // One normalized step per response, so runToolLoop can drive the loop.
  const send = async (convo, { noTools } = {}) => {
    const body = {
      ...base,
      ...(!noTools && tools ? { tools } : {}),
      messages: [{ role: 'system', content: sys }, ...convo],
    };
    const json = await sendRaw(body);
    const msg = json.choices?.[0]?.message;
    // Tool calls in the shapes servers and routers actually send: the standard
    // array, a single object, or the legacy function_call — and entries with
    // the name flat instead of wrapped in "function". This matters because
    // finish_reason can say "tool_calls" while the payload sits in one of
    // these shapes (or nowhere): unparsed, the turn looks silent and the
    // question dies after its rounds.
    let rawCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
    if (!rawCalls.length && msg?.tool_calls && typeof msg.tool_calls === 'object') rawCalls = [msg.tool_calls];
    if (!rawCalls.length && msg?.function_call && typeof msg.function_call === 'object') rawCalls = [msg.function_call];
    // A server that omits the call ids gets stable ones here, so the replayed
    // assistant message and the tool results always pair up.
    const calls = rawCalls
      .map((call) => {
        const fn = call?.function && typeof call.function === 'object' ? call.function : call;
        return {
          id: call.id || `call_${callSeq++}`,
          name: repairToolName(fn.name),
          args: parseToolArgs(fn.arguments),
        };
      })
      .filter((call) => call.name);
    return {
      stop: calls.length ? 'tool_use' : 'done',
      text: rescueFinalChannel(msg?.content, msg?.reasoning_content),
      usage: openaiUsage(json.usage),
      toolCalls: calls,
      resume: {
        role: 'assistant',
        content: msg?.content ?? null,
        ...(msg?.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
        ...(calls.length
          ? { tool_calls: calls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) }
          : {}),
      },
      raw: json,
    };
  };
  const toolMessages = (results) => results.map((r) => ({ role: 'tool', tool_call_id: r.id, content: r.text }));
  const { step, text, usage } = await runToolLoop({ send, toolMessages, execute: dataPlane ? (name, args) => dataPlane.call(name, args) : null, messages, onThink: deps.onThink, silentNudge: SILENT_NUDGE });
  if (!text) {
    // Why the model said nothing matters: "length" means the output budget
    // cut it mid-reasoning (raise max tokens), "stop" means it ended its turn
    // without writing the answer. The response carries the reason.
    const reason = step?.raw?.choices?.[0]?.finish_reason || 'unknown';
    throw err('noText', { reason });
  }
  return { text, model: step.raw.model || c.model, usage };
}

// OpenAI counts reasoning inside completion_tokens; xAI (Grok) doesn't, but
// bills it, and its total_tokens includes it: output = total - prompt.
export function openaiUsage(u) {
  if (!u) return null;
  const output = Math.max(u.completion_tokens || 0, (u.total_tokens || 0) - (u.prompt_tokens || 0));
  return tokenUsage(u.prompt_tokens, u.prompt_tokens_details?.cached_tokens, output);
}

function run(bin, args, input, timeoutMs, cwd, shell = process.platform === 'win32', env = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, shell, windowsHide: true, ...(env ? { env } : {}) });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(err('tooSlow', { bin }));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(err('cannotRun', { bin, error: e.message }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else {
        const e = err('exitCode', { bin, code, output: (stderr || stdout).slice(0, 300) });
        e.stdout = stdout;
        e.stderr = stderr;
        reject(e);
      }
    });
    child.stdin.end(input);
  });
}

// An empty working folder so CLI agents have nothing local to read or edit.
export function sandboxDir() {
  const dir = path.join(os.tmpdir(), 'forever-ai-companion-cli');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Arguments for `claude -p` so it behaves as a plain chat model, not as a
// coding agent: our own system prompt instead of Claude Code's (which alone
// is ~38k tokens of the plan's limit per question), no user/project settings,
// skills or CLAUDE.md, and nothing saved to ~/.claude/projects. Built-in tools
// are web search only (nothing else, allowed without asking); with the tools
// on, the one MCP server is ours (mcp.js), serving this question's character data.
export function claudeCodeArgs(c, systemFile, shell, { webSearch = false, mcpConfig = null } = {}) {
  const empty = shell ? '""' : '';
  const args = [
    '-p', '--output-format', 'json',
    '--system-prompt-file', systemFile,
    '--no-session-persistence',
    ...(webSearch ? ['--tools', 'WebSearch,WebFetch'] : ['--tools', empty]),
  ];
  const allowed = [webSearch ? 'WebSearch,WebFetch' : null, mcpConfig ? `mcp__${MCP_SERVER_NAME}` : null]
    .filter(Boolean).join(',');
  if (allowed) args.push('--allowedTools', allowed);
  if (mcpConfig) args.push('--mcp-config', mcpConfig);
  args.push(
    '--strict-mcp-config',
    '--setting-sources', empty,
    '--disable-slash-commands',
  );
  if (c.model && c.model !== 'default') args.push('--model', c.model);
  if (c.effort) args.push('--effort', c.effort);
  args.push(...(c.extraArgs || []));
  return args;
}

// "claude-sonnet-5-5" -> "Claude Sonnet 5.5"
function prettyModel(id) {
  const m = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id || '');
  return m ? `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}` : id;
}

// Claude Code CLI: uses the account you are logged into (Pro/Max subscription).
async function claudeCode(cfg, system, messages, req, dataPlane = null) {
  const c = cfg.claudeCode;
  const found = findClaudeCode(c.bin);
  if (!found) {
    throw err('claudeMissing');
  }
  const { file, shell } = spawnArgs(found.path);
  const stamp = `${process.pid}-${Date.now()}`;
  // The system prompt goes in a file: with the server knowledge it can be far
  // longer than a Windows command line allows.
  const systemFile = path.join(sandboxDir(), `system-${stamp}.txt`);
  fs.writeFileSync(systemFile, dataPlane ? `${system}\n\n${dataPlane.systemSection()}` : system);
  // The context tools ride as one MCP server over this question's snapshot:
  // the CLI pulls sections itself while it answers (see mcp.js).
  let snapshotFile = null;
  let mcpConfigFile = null;
  if (dataPlane) {
    snapshotFile = path.join(sandboxDir(), `context-${stamp}.json`);
    mcpConfigFile = path.join(sandboxDir(), `mcp-${stamp}.json`);
    fs.writeFileSync(snapshotFile, JSON.stringify(contextMcpPayload(dataPlane)));
    fs.writeFileSync(mcpConfigFile, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: contextMcpSpawn(snapshotFile) } }));
  }
  const args = claudeCodeArgs(c, systemFile, shell, { webSearch: canSearch(cfg), mcpConfig: mcpConfigFile });
  let out;
  try {
    out = await run(file, args, flattenPrompt(null, messages), cfg.timeoutMs, sandboxDir(), shell);
  } catch (e) {
    // claude -p exits with 1 on errors but still prints its JSON result.
    out = e.stdout;
    if (!out) throw e;
  } finally {
    fs.rmSync(systemFile, { force: true });
    if (snapshotFile) fs.rmSync(snapshotFile, { force: true });
    if (mcpConfigFile) fs.rmSync(mcpConfigFile, { force: true });
  }
  let json;
  try {
    json = JSON.parse(out);
  } catch {
    throw err('claudeUnexpected', { output: String(out).slice(0, 200) });
  }
  if (json.is_error) {
    if (/not logged in|\/login/i.test(json.result || '')) {
      throw err('claudeSignedOut');
    }
    throw err('claudeError', { error: json.result || 'error' });
  }
  const used = Object.keys(json.modelUsage || {})[0];
  return {
    text: json.result,
    model: used ? `${prettyModel(used)} · ${t('yourSubscription')}` : t('yourClaudeSubscription'),
    usage: claudeCodeUsage(json),
  };
}

// A newer Codex may no longer know a feature we turn off, and rejects the
// whole call. Only the feature it names is dropped and the call retried; one
// of CODEX_MUST_DISABLE, or an error that names nothing we sent, fails closed.
export async function callWithoutFeatures(call, disable = CODEX_DISABLE) {
  let list = [...disable];
  for (;;) {
    try {
      return await call(list);
    } catch (e) {
      const named = rejectedCodexFeatures(`${e.stderr || ''} ${e.message}`);
      if (!named) throw e;
      const unsafe = named.find((f) => CODEX_MUST_DISABLE.includes(f)) || (named.some((f) => list.includes(f)) ? null : named[0] || '?');
      if (unsafe) {
        const failure = err('codexUnsafe', { feature: unsafe });
        failure.stdout = '';
        throw failure;
      }
      list = list.filter((f) => !named.includes(f));
    }
  }
}

// Codex only: it still offers its agent tools, so say they are not for this.
const CODEX_NOTE = `## Tools
Do not run commands or read or write files: nothing on this PC helps answer. Answer directly from the character data, the guide and, if allowed above, a web search.`;

let codexLogin = { ok: false, at: 0 };

// Codex CLI: uses the ChatGPT Plus / Pro plan you are signed into.
async function codex(cfg, system, messages, req, dataPlane = null) {
  const c = cfg.codex;
  const found = findCodex(c.bin);
  if (!found) {
    throw err('codexMissing');
  }
  // Signed out, Codex retries for ~30 s before failing: check first (cheap, local).
  if (!codexLogin.ok || Date.now() - codexLogin.at > 10 * 60000) {
    const s = await codexAuthStatus(found.path);
    if (!s.loggedIn) throw err('codexSignedOut');
    codexLogin = { ok: true, at: Date.now() };
  }
  const { file, shell } = spawnArgs(found.path);
  const work = sandboxDir();
  const stamp = `${process.pid}-${Date.now()}`;
  const instructionsFile = path.join(work, `codex-system-${stamp}.txt`);
  const outFile = path.join(work, `codex-answer-${stamp}.txt`);
  fs.writeFileSync(instructionsFile, `${system}\n\n${dataPlane ? `${dataPlane.systemSection()}\n\n` : ''}${CODEX_NOTE}`);
  // The context tools ride as one MCP server over this question's snapshot
  // (see mcp.js): Codex pulls sections itself while it answers.
  let snapshotFile = null;
  if (dataPlane) {
    snapshotFile = path.join(work, `codex-context-${stamp}.json`);
    fs.writeFileSync(snapshotFile, JSON.stringify(contextMcpPayload(dataPlane)));
  }
  const call = (disable) => {
    const args = codexArgs(c, {
      instructionsFile, outFile, workDir: work, webSearch: canSearch(cfg), disable,
      mcp: snapshotFile ? contextMcpSpawn(snapshotFile) : null,
    });
    return run(file, shell ? shellQuote(args) : args, flattenPrompt(null, messages), cfg.timeoutMs, work, shell);
  };
  let out;
  try {
    out = await callWithoutFeatures(call);
  } catch (e) {
    out = e.stdout;
    const parsed = parseCodexEvents(out);
    if (parsed.error) {
      if (/401|unauthori[sz]ed/i.test(parsed.error)) codexLogin = { ok: false, at: 0 };
      const f = codexFailure(parsed.error);
      throw err(f.key, f.vars);
    }
    throw e;
  } finally {
    fs.rmSync(instructionsFile, { force: true });
    if (snapshotFile) fs.rmSync(snapshotFile, { force: true });
  }
  const parsed = parseCodexEvents(out);
  let text = parsed.text;
  try { text = fs.readFileSync(outFile, 'utf8') || text; } catch { /* use the event stream */ }
  fs.rmSync(outFile, { force: true });
  if (!text.trim()) {
    if (parsed.error) {
      const f = codexFailure(parsed.error);
      throw err(f.key, f.vars);
    }
    throw err('codexNoAnswer');
  }
  const name = CODEX_MODELS[c.model];
  const u = parsed.usage;
  return {
    text,
    model: `${name || 'ChatGPT'} · ${t('yourSubscription')}`,
    usage: u ? tokenUsage(u.input_tokens, u.cached_input_tokens, u.output_tokens) : null,
  };
}

let antigravityLogin = { ok: false, at: 0, bin: null };

// Antigravity CLI (`agy`): uses the Google account / Google AI plan you are signed into.
async function antigravity(cfg, system, messages) {
  const c = cfg.antigravity;
  const found = findAntigravity(c.bin);
  if (!found) {
    throw err('antigravityMissing');
  }
  // Signed out, `agy` waits 60s for interactive OAuth: check first (`agy models` fails in <1s).
  if (!antigravityLogin.ok || antigravityLogin.bin !== found.path || Date.now() - antigravityLogin.at > 10 * 60000) {
    const s = await antigravityAuthStatus(found.path);
    if (!s.loggedIn && !s.error) throw err('antigravitySignedOut');
    if (s.loggedIn) antigravityLogin = { ok: true, at: Date.now(), bin: found.path };
  }
  const { file, shell } = spawnArgs(found.path);
  const work = sandboxDir();
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const settingsFile = path.join(work, `agy-settings-${stamp}.json`);
  const webSearch = canSearch(cfg);
  fs.writeFileSync(settingsFile, JSON.stringify(antigravitySettings({ webSearch }), null, 2), 'utf8');
  const prompt = antigravityInput(flattenPrompt(`${system}\n\n${ANTIGRAVITY_NOTE}`, messages));
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };

  const invoke = (effortOverride) => {
    const args = antigravityArgs(c, { settingsFile, webSearch, timeoutMs: cfg.timeoutMs, effortOverride });
    return run(file, shell ? shellQuote(args) : args, prompt, cfg.timeoutMs, work, shell, env);
  };

  const hasExplicitModel = Boolean(c.model && c.model !== 'default');
  let out;
  try {
    try {
      out = await invoke(undefined);
    } catch (e) {
      const parsedErr = parseAntigravityEvents(e.stdout);
      const errMsg = parsedErr.error || e.stderr || e.message;
      const retryEffort = !hasExplicitModel && c.effort ? fallbackAntigravityEffort(errMsg, c.effort) : undefined;
      if (retryEffort !== undefined) {
        out = await invoke(retryEffort);
      } else {
        throw e;
      }
    }
  } catch (e) {
    out = e.stdout;
    const parsed = parseAntigravityEvents(out);
    if (parsed.error) {
      if (/authentication required|please sign in|not (?:signed|logged) in|log ?in required|\b401\b|unauthori[sz]ed/i.test(parsed.error)) {
        antigravityLogin = { ok: false, at: 0, bin: null };
      }
      const f = antigravityFailure(parsed.error);
      throw err(f.key, f.vars);
    }
    throw e;
  } finally {
    fs.rmSync(settingsFile, { force: true });
  }

  const parsed = parseAntigravityEvents(out);
  if (parsed.error) {
    if (/authentication required|please sign in|not (?:signed|logged) in|log ?in required|\b401\b|unauthori[sz]ed/i.test(parsed.error)) {
      antigravityLogin = { ok: false, at: 0, bin: null };
    }
    const f = antigravityFailure(parsed.error);
    throw err(f.key, f.vars);
  }
  const text = parsed.text;
  if (!text.trim()) throw err('antigravityNoAnswer');
  const name = prettyAntigravityModel(parsed.model || c.model);
  return {
    text,
    model: `${name || 'Gemini'} · ${t('yourSubscription')}`,
    usage: antigravityUsage(parsed.usage),
  };
}

// No AI: echoes what arrived. Use it to test the in-game round trip for free.
async function echo(cfg, system, messages, req) {
  const ctx = req.context || {};
  const ch = ctx.character || {};
  const pos = ctx.position || {};
  const coords = pos.x != null ? ` (${pos.x}, ${pos.y})` : '';
  return {
    model: 'echo',
    text: [
      t('echoIntro'),
      t('echoQuestion', { q: req.question }),
      t('echoCharacter', { name: ch.name ?? '?', race: ch.race ?? '?', cls: ch.class ?? '?', level: ch.level ?? '?' }),
      t('echoPosition', { where: `${pos.zone ?? '?'}${pos.subzone ? ' - ' + pos.subzone : ''}${coords}` }),
      t('echoCounts', { gear: (ctx.gear || []).length, quests: (ctx.quests || []).length }),
      t('echoPick'),
    ].join('\n'),
  };
}

const PROVIDERS = { anthropic, openai: openaiCompatible, 'claude-code': claudeCode, codex, antigravity, echo };

// dataPlane: the question's context tools (context-tools.js); null = full
// inline context, no tools. deps: test seams (deps.client replaces the
// Anthropic SDK client).
export async function ask(cfg, system, messages, req, dataPlane = null, deps = {}) {
  const fn = PROVIDERS[cfg.provider];
  if (!fn) throw new Error(`Unknown provider "${cfg.provider}". Use: ${Object.keys(PROVIDERS).join(', ')}`);
  return fn(cfg, system, messages, req, dataPlane, deps);
}
