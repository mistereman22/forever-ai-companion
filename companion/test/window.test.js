// Companion HTTP server: window-close debounce, CSRF header enforcement, and static asset isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/app/server.js';

test('closing the window is detected quickly; a reload or another window is not', async (t) => {
  let closed = 0;
  const server = createServer({ status: async () => ({}) }, { onWindowClosed: () => { closed++; }, closeDelayMs: 150 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const closeWin = (page) => fetch(base + '/api/window-closed', {
    method: 'POST', headers: { 'x-wow-copilot': '1', 'content-type': 'application/json' }, body: JSON.stringify({ page }),
  });
  const status = (page) => fetch(`${base}/api/status?page=${page}`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // Reload: page closes and a new page asks right away.
  await status('a');
  await closeWin('a');
  await wait(30);
  await status('b');
  await wait(220);
  assert.equal(closed, 0, 'a reload must not count as closing');

  // Two windows open, one closes: the other keeps the app open.
  await status('c');
  await closeWin('c');
  await wait(220);
  assert.equal(closed, 0, 'another window is still open');

  // The last window closes.
  await closeWin('b');
  await wait(220);
  assert.equal(closed, 1);

  // CSRF header enforcement and instance discovery ping.
  const r = await fetch(base + '/api/window-closed', { method: 'POST' });
  assert.equal(r.status, 403);
  assert.deepEqual(await (await fetch(base + '/api/ping')).json(), { app: 'WoWCopilot' });
});

test('static /ui/* routes serve mapped assets and block unmapped or traversal paths', async (t) => {
  const server = createServer({ status: async () => ({}) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const appJs = await fetch(base + '/ui/app.js');
  assert.equal(appJs.status, 200);
  assert.match(appJs.headers.get('content-type') || '', /text\/javascript/);
  assert.ok((await appJs.text()).length > 0);

  assert.equal((await fetch(base + '/ui/nope.js')).status, 404);
  assert.equal((await fetch(base + '/ui/../src/app/server.js')).status, 404);
});
