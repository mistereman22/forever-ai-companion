// Per-question stdio MCP server protocol round trip, snapshot handoff, and CLI MCP arguments.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { contextMcpPayload, contextMcpSpawn } from '../src/mcp.js';
import { contextServer } from '../src/context-tools.js';
import { parseTopics } from '../src/guide.js';
import { claudeCodeArgs } from '../src/providers.js';
import { codexArgs } from '../src/codex.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const START = path.join(root, 'bin', 'start.js');

test('the MCP server serves one snapshot over stdio, emits only JSON-RPC, and deletes the snapshot on EOF', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwcp-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const snapshotFile = path.join(dir, 'snapshot.json');
  const topics = parseTopics(`date = "2026-11-15"
gameVersion = "1.60.1"

[[sections]]
id = "gnomeregan"
title = "Gnomeregan"
keywords = ["gnomer"]
body = '''
- Level 29-38.
'''`);
  fs.writeFileSync(snapshotFile, JSON.stringify({
    sections: {
      character: { name: 'Sharp', class: 'Hunter', level: 24 },
      bank: { seenAt: '2026-12-01 12:00', items: [{ name: 'Wool', count: 40 }] },
    },
    topics,
  }));

  const child = spawn(process.execPath, [START, '--context-mcp-server', snapshotFile], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = [];
  const waiters = [];
  const nonJson = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { nonJson.push(line); continue; }
      const w = waiters.shift();
      if (w) w(msg); else pending.push(msg);
    }
  });
  const next = () => (pending.length ? Promise.resolve(pending.shift()) : new Promise((r) => waiters.push(r)));
  const rpc = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);

  try {
    rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } });
    const init = await next();
    assert.equal(init.id, 1);
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'forever');
    assert.deepEqual(init.result.capabilities.tools, {});

    // Notifications carry no id and receive no reply.
    rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });

    rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const listed = await next();
    assert.equal(listed.id, 2);
    const names = listed.result.tools.map((tool) => tool.name);
    assert.ok(names.includes('get_bank') && names.includes('get_context_index') && names.includes('get_guide_topic'));
    assert.ok(!names.includes('get_quests') && !names.includes('get_inventory'), 'absent sections are not exposed');
    assert.ok(listed.result.tools.every((tool) => tool.inputSchema?.type === 'object'));

    rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_bank', arguments: {} } });
    const pulled = await next();
    assert.equal(pulled.id, 3);
    assert.equal(pulled.result.content[0].type, 'text');
    const text = pulled.result.content[0].text;
    assert.equal(JSON.parse(text.split('\n')[1]).bank.items[0].name, 'Wool');

    rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_guide_topic', arguments: { topic: 'gnomer' } } });
    const topic = await next();
    assert.ok(topic.result.content[0].text.includes('Gnomeregan'));
    assert.ok(topic.result.content[0].text.includes('<forever-guide>'));

    rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_not_a_tool' } });
    const unknown = await next();
    assert.ok(unknown.result.content[0].text.includes('get_not_a_tool'));

    rpc({ jsonrpc: '2.0', id: 6, method: 'resources/list' });
    const nope = await next();
    assert.equal(nope.id, 6);
    assert.equal(nope.error.code, -32601);
  } finally {
    child.stdin.end();
  }
  const code = await new Promise((r) => child.on('close', (c) => r(c)));
  assert.equal(code, 0);
  assert.deepEqual(nonJson, [], 'stdout must carry only JSON-RPC frames');
  assert.ok(!fs.existsSync(snapshotFile), 'child removes snapshot on exit');
});

test('contextMcpSpawn builds executable + --context-mcp-server args and contextMcpPayload preserves stale flags', () => {
  const s = contextMcpSpawn('C:/tmp/snap.json');
  assert.equal(s.command, process.execPath);
  assert.deepEqual(s.args.slice(-2), ['--context-mcp-server', 'C:/tmp/snap.json']);

  const topics = { meta: { date: '2026-11-15' }, sections: [{ id: 'x', title: 'X', keywords: [], always: false, text: 'x', plain: ' x ' }] };
  const dp = contextServer({ id: 'r1', context: { character: { name: 'S' }, quests: [] } }, { topics });
  const payload = contextMcpPayload(dp);
  assert.deepEqual(payload.sections, { character: { name: 'S' }, quests: [] });
  assert.deepEqual(payload.stale, []);
  assert.deepEqual(payload.topics, topics);

  const staleDp = contextServer({ id: 'r3', context: { bank: [] }, staleResolved: ['bank'] });
  assert.deepEqual(contextMcpPayload(staleDp).stale, ['bank']);
});

test('claudeCodeArgs locks down built-in tools and wires MCP / web search safely', () => {
  const flag = (args, name) => args[args.indexOf(name) + 1];

  const withMcp = claudeCodeArgs({ model: 'sonnet' }, 'sys.txt', false, { mcpConfig: 'mcp.json' });
  assert.equal(flag(withMcp, '--tools'), '');
  assert.equal(flag(withMcp, '--allowedTools'), 'mcp__forever');
  assert.equal(flag(withMcp, '--mcp-config'), 'mcp.json');
  assert.ok(withMcp.includes('--strict-mcp-config'));

  const webOnly = claudeCodeArgs({ model: 'sonnet' }, 'sys.txt', false, { webSearch: true });
  assert.equal(flag(webOnly, '--tools'), 'WebSearch,WebFetch');
  assert.equal(flag(webOnly, '--allowedTools'), 'WebSearch,WebFetch');
  assert.ok(webOnly.includes('--strict-mcp-config'));

  const both = claudeCodeArgs({ model: 'sonnet' }, 'sys.txt', false, { webSearch: true, mcpConfig: 'mcp.json' });
  assert.equal(flag(both, '--allowedTools'), 'WebSearch,WebFetch,mcp__forever');

  const plain = claudeCodeArgs({ model: 'sonnet' }, 'sys.txt', false, {});
  assert.ok(!plain.includes('--mcp-config') && !plain.includes('--allowedTools'));
});

test('codexArgs formats MCP command/args as TOML literals and falls back to triple quotes for apostrophes', () => {
  const args = codexArgs({ model: 'default' }, {
    instructionsFile: 'a', outFile: 'b', workDir: 'c', webSearch: false,
    mcp: { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:/Users/Ana Pérez/main.js', '--context-mcp-server', 'C:/tmp/snap.json'] },
  });
  const configs = args.filter((_, i) => args[i - 1] === '-c');
  assert.ok(configs.includes("mcp_servers.forever.command='C:/Program Files/nodejs/node.exe'"));
  assert.ok(configs.includes("mcp_servers.forever.args=['C:/Users/Ana Pérez/main.js','--context-mcp-server','C:/tmp/snap.json']"));

  const plain = codexArgs({ model: 'default' }, { instructionsFile: 'a', outFile: 'b', workDir: 'c', webSearch: false });
  assert.ok(plain.every((a) => !String(a).includes('mcp_servers')));

  const weird = codexArgs({ model: 'default' }, {
    instructionsFile: 'a', outFile: 'b', workDir: 'c', webSearch: false,
    mcp: { command: "C:\\Users\\O'Brien\\node.exe", args: ["C:/Users/O'Brien/app/main.js", '--context-mcp-server', 'C:/tmp/snap.json'] },
  });
  const weirdConfigs = weird.filter((_, i) => weird[i - 1] === '-c');
  assert.ok(weirdConfigs.includes("mcp_servers.forever.command='''C:/Users/O'Brien/node.exe'''"));
  assert.ok(weirdConfigs.includes("mcp_servers.forever.args=['''C:/Users/O'Brien/app/main.js''','--context-mcp-server','C:/tmp/snap.json']"));
});
