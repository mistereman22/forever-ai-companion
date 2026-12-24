// The app's chat session (session.js): the addon signs how far the player
// has seen (req.seen), and the replay follows that signifier; legacy addons
// without it are aligned by their inline turns.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages, LENGTH_REMINDER } from '../src/prompt.js';
import { SESSION_TURNS, loadSession, rememberTurn, sessionKey } from '../src/session.js';

const state = () => ({ nextSig: 1, answers: [], processed: [], chats: {} });
const req = (over = {}) => ({
  charKey: 'Sharp-Forever',
  chat: { id: 7, title: 'Wool' },
  question: 'q3',
  history: [],
  ...over,
});
const reqId = (id, over = {}) => req({ id, ...over });
const remember = (s, id, q, a, over = {}) => rememberTurn(s, reqId(id, over), q, a);

test('sessionKey separates characters and chats', () => {
  assert.equal(sessionKey(req()), 'Sharp-Forever|7');
  assert.equal(sessionKey(req({ chat: { title: 'Dungeons' } })), 'Sharp-Forever|Dungeons', 'addons without chat id');
  assert.equal(sessionKey(req({ charKey: 'Other-R' })), 'Other-R|7');
  assert.equal(sessionKey({ chat: { id: 1 } }), null, 'no character, no session');
});

test('bootstrap: an empty log adopts the addon\'s inline history', () => {
  const s = state();
  const history = [{ id: 'r1', q: 'q1', a: 'a1' }, { id: 'r2', q: 'q2', a: 'a2' }];
  assert.deepEqual(loadSession(s, req({ history })), history);
  assert.deepEqual(loadSession(state(), req({ history: [] })), []);
});

test('the signifier replays the log up to the answer the player saw', () => {
  const s = state();
  remember(s, 'r1', 'q1', 'a1');
  remember(s, 'r2', 'q2', 'a2');
  // The second answer is still traveling to the game: the player has seen one.
  assert.deepEqual(loadSession(s, req({ seen: { count: 1, last: 'r1' } })), [
    { id: 'r1', q: 'q1', a: 'a1' },
  ]);
  // It landed: the whole conversation replays.
  assert.deepEqual(loadSession(s, req({ seen: { count: 2, last: 'r2' } })), [
    { id: 'r1', q: 'q1', a: 'a1' },
    { id: 'r2', q: 'q2', a: 'a2' },
  ]);
});

test('a retried question replaces the attempt it retries', () => {
  const s = state();
  remember(s, 'r1', 'slow question', 'an answer nobody saw');
  // The game gave up and the player asked again; the retry carries retryOf.
  remember(s, 'r2', 'slow question', 'the answer they kept', { retryOf: 'r1' });
  assert.equal(s.chats['Sharp-Forever|7'].turns.length, 1);
  assert.deepEqual(loadSession(s, req({ seen: { count: 1, last: 'r2' } })), [
    { id: 'r2', q: 'slow question', a: 'the answer they kept' },
  ]);
});

test('the timed-out attempt: the app replays what the player has, not what it has', () => {
  const s = state();
  remember(s, 'r1', 'q1', 'a1');
  remember(s, 'r2', 'q2', 'a2');
  remember(s, 'r3', 'q3', 'a3'); // answered by the app, still traveling
  // The player asks again before it lands: the X-message state is served.
  const replay = loadSession(s, req({ seen: { count: 2, last: 'r2' }, history: [] }));
  assert.deepEqual(replay.map((t) => t.q), ['q1', 'q2']);
  // The player retried instead: the unseen attempt leaves the log.
  remember(s, 'r4', 'q3', 'a3 again', { retryOf: 'r3' });
  assert.equal(s.chats['Sharp-Forever|7'].turns.length, 3);
  assert.deepEqual(loadSession(s, req({ seen: { count: 3, last: 'r4' } })).map((t) => t.q),
    ['q1', 'q2', 'q3']);
});

test('an unknown signifier adopts the inline turns (with their ids)', () => {
  const s = state();
  const history = [{ id: 'r9', q: 'q9', a: 'a9' }];
  const replay = loadSession(s, req({ seen: { count: 1, last: 'r9' }, history }));
  assert.deepEqual(replay, [{ id: 'r9', q: 'q9', a: 'a9' }]);
  assert.equal(s.chats['Sharp-Forever|7'].turns[0].id, 'r9', 'the adopted turn keeps its id');
  // So the next signifier validates instead of drifting again.
  assert.deepEqual(loadSession(s, req({ seen: { count: 1, last: 'r9' }, history })), replay);
});

test('a log from before the signifier existed is kept until a new turn re-aligns', () => {
  const s = state();
  s.chats['Sharp-Forever|7'] = { at: 1, turns: [{ q: 'old', a: 'turn' }] };
  const replay = loadSession(s, req({ seen: { count: 2, last: 'r-new' }, history: [] }));
  assert.deepEqual(replay, [{ q: 'old', a: 'turn' }], 'no ids to match: the log stays');
  remember(s, 'r-new', 'q-new', 'a-new');
  assert.deepEqual(loadSession(s, req({ seen: { count: 2, last: 'r-new' } })).map((t) => t.q),
    ['old', 'q-new'], 'the new id re-aligned the log');
});

test('a signifier with no turns: the addon\'s chat has nothing seen', () => {
  const s = state();
  remember(s, 'r1', 'q1', 'a1');
  assert.deepEqual(loadSession(s, req({ seen: { count: 0 } })), []);
  assert.equal(s.chats['Sharp-Forever|7'].turns.length, 0, 'the unseen turns leave the log');
});

test('the log grows with answered turns and replays beyond the inline window', () => {
  const s = state();
  const turns = Array.from({ length: 8 }, (_, i) => ({ q: `q${i}`, a: `a${i}` }));
  // The app accumulated all 8 turns over previous questions:
  for (const { q, a } of turns) rememberTurn(s, req(), q, a);
  // A new question arrives; the addon sends the last 6 turns inline — they
  // match the log's tail, so the replay covers all 8, not just the 6 inline.
  const replay = loadSession(s, req({ history: turns.slice(-6) }));
  assert.equal(replay.length, 8);
  assert.deepEqual(replay.map((t) => t.q), turns.map((t) => t.q));
});

test('failed turns stay out of the log, like the addon\'s own history', () => {
  const s = state();
  rememberTurn(s, req(), 'q1', 'a1');
  // The addon would not send the failed turn inline; the app never stored it.
  const replay = loadSession(s, req({ history: [{ q: 'q1', a: 'a1' }] }));
  assert.deepEqual(replay, [{ q: 'q1', a: 'a1' }]);
  rememberTurn(s, req(), 'q2', ''); // an empty answer is not a turn either
  assert.equal(loadSession(s, req({ history: [{ q: 'q1', a: 'a1' }] })).length, 1);
});

test('follow-up asked before the answer reached the game keeps the log', () => {
  const s = state();
  rememberTurn(s, req(), 'q1', 'a1');
  // The player asks again while the first answer is still traveling to the
  // game (signals unheard while WoW is unfocused): no inline turns, but it is
  // the same chat id — the log stays and the replay keeps the context.
  assert.deepEqual(loadSession(s, req({ history: [] })), [{ q: 'q1', a: 'a1' }]);
  rememberTurn(s, req(), 'q2', 'a2');
  assert.equal(loadSession(s, req({ history: [] })).length, 2);
  // Once the answers land, the inline turns match the log again.
  assert.equal(loadSession(s, req({ history: [{ q: 'q1', a: 'a1' }] })).length, 2);
});

test('drift resets the session: edited tail, another PC, restored variables', () => {
  const s = state();
  rememberTurn(s, req(), 'q1', 'a1');
  rememberTurn(s, req(), 'q2', 'a2');
  // A tail that does not match (another PC, restored variables): the addon wins.
  const history = [{ q: 'other', a: 'turns' }];
  const replay = loadSession(s, req({ history }));
  assert.deepEqual(replay, history);
  assert.deepEqual(s.chats['Sharp-Forever|7'].turns, history);
});

test('without a character key there is no session: the inline history passes through', () => {
  assert.equal(loadSession(state(), { chat: { id: 1 }, history: [{ q: 'h', a: 'H' }] }), undefined);
  const messages = buildMessages({ chat: { id: 1 }, question: 'q', history: [{ q: 'h', a: 'H' }], context: {} });
  assert.equal(messages.length, 3, 'buildMessages falls back to the inline history');
});

test('the addon truncates inline answers: alignment forgives the cut', () => {
  const s = state();
  const long = 'x'.repeat(900);
  rememberTurn(s, req(), 'q1', long);
  // The addon sends the first 600 characters of the same answer.
  const replay = loadSession(s, req({ history: [{ q: 'q1', a: long.slice(0, 600) }] }));
  assert.equal(replay.length, 1);
  assert.equal(replay[0].a.length, 900, 'the app keeps the full answer for the replay');
});

test('compaction: only the last 40 turns replay and are stored per chat', () => {
  const s = state();
  for (let i = 0; i < 45; i++) rememberTurn(s, req(), `q${i}`, `a${i}`);
  const replay = loadSession(s, req({ history: [{ q: 'q44', a: 'a44' }] }));
  assert.equal(replay.length, SESSION_TURNS);
  assert.equal(replay[0].q, 'q5');
  assert.equal(s.chats['Sharp-Forever|7'].turns.length, SESSION_TURNS);
});

test('buildMessages: the session replay replaces the addon\'s inline turns', () => {
  const reqWithSession = req({
    session: [{ q: 'q1', a: 'a1' }, { q: 'q2', a: 'a2' }],
    history: [{ q: 'ignored', a: 'ignored' }],
  });
  const messages = buildMessages(reqWithSession);
  assert.deepEqual(messages.slice(0, 4), [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: 'a2' },
  ]);
});

test('buildMessages: without a session, the addon\'s inline history', () => {
  const plain = req({ history: [{ q: 'h1', a: 'H1' }], context: { character: { name: 'S' } } });
  const messages = buildMessages(plain);
  assert.deepEqual(messages, [
    { role: 'user', content: 'h1' },
    { role: 'assistant', content: 'H1' },
    { role: 'user', content: 'Current state of my character (JSON):\n{"character":{"name":"S"}}\n\nQuestion: q3\n\n' + LENGTH_REMINDER },
  ]);
  // A proactive tip stands alone even when a session is attached.
  const tip = buildMessages({ ...req({ session: [{ q: 'q1', a: 'a1' }] }), proactive: { kind: 'level' } });
  assert.equal(tip.length, 1);
  assert.ok(tip[0].content.startsWith('Current state of my character (JSON):'));
});