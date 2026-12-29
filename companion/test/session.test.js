// The app's chat session (session.js): the addon signs how far the player
// has seen (req.seen), and the replay follows that signifier.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages } from '../src/prompt.js';
import { SESSION_CHATS, SESSION_TURNS, loadSession, rememberTurn, sessionKey } from '../src/session.js';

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
  assert.equal(sessionKey(req({ chat: { title: 'Dungeons' } })), 'Sharp-Forever|Dungeons');
  assert.equal(sessionKey(req({ charKey: 'Other-R' })), 'Other-R|7');
  assert.equal(sessionKey({ chat: { id: 1 } }), null, 'no character, no session');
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

test('a signifier with no turns: the addon\'s chat has nothing seen', () => {
  const s = state();
  remember(s, 'r1', 'q1', 'a1');
  assert.deepEqual(loadSession(s, req({ seen: { count: 0 } })), []);
  assert.equal(s.chats['Sharp-Forever|7'].turns.length, 0, 'the unseen turns leave the log');
});

test('the log grows with answered turns and replays beyond the inline window', () => {
  const s = state();
  const turns = Array.from({ length: 8 }, (_, i) => ({ id: `r${i}`, q: `q${i}`, a: `a${i}` }));
  for (const { id, q, a } of turns) remember(s, id, q, a);
  const replay = loadSession(s, req({ seen: { count: 8, last: 'r7' }, history: turns.slice(-6) }));
  assert.equal(replay.length, 8);
  assert.deepEqual(replay.map((t) => t.q), turns.map((t) => t.q));
});

test('empty or missing answers are not recorded in the session log', () => {
  const s = state();
  remember(s, 'r1', 'q1', 'a1');
  remember(s, 'r2', 'q2', '');
  remember(s, 'r3', '', 'a3');
  assert.equal(s.chats['Sharp-Forever|7'].turns.length, 1);
  assert.deepEqual(loadSession(s, req({ seen: { count: 1, last: 'r1' } })), [{ id: 'r1', q: 'q1', a: 'a1' }]);
});

test('without a character key or signifier there is no session: inline history passes through', () => {
  assert.equal(loadSession(state(), { chat: { id: 1 }, history: [{ q: 'h', a: 'H' }] }), undefined);
  assert.equal(loadSession(state(), req({ history: [{ q: 'h', a: 'H' }] })), undefined);
  const messages = buildMessages({ chat: { id: 1 }, question: 'q', history: [{ q: 'h', a: 'H' }], context: {} });
  assert.equal(messages.length, 3, 'buildMessages falls back to the inline history');
});

test('compaction: caps turns per chat and evicts oldest chats beyond SESSION_CHATS', () => {
  const s = state();
  for (let i = 0; i < SESSION_TURNS + 5; i++) remember(s, `r${i}`, `q${i}`, `a${i}`);
  const replay = loadSession(s, req({ seen: { count: SESSION_TURNS + 5, last: `r${SESSION_TURNS + 4}` } }));
  assert.equal(replay.length, SESSION_TURNS);
  assert.equal(replay[0].q, 'q5');
  assert.equal(s.chats['Sharp-Forever|7'].turns.length, SESSION_TURNS);

  const lru = state();
  for (let i = 0; i < SESSION_CHATS + 3; i++) {
    remember(lru, `t${i}`, 'q', 'a', { chat: { id: i } });
    lru.chats[`Sharp-Forever|${i}`].at = i + 1;
  }
  assert.equal(Object.keys(lru.chats).length, SESSION_CHATS);
  assert.equal(lru.chats['Sharp-Forever|0'], undefined, 'oldest chats evicted');
  assert.ok(lru.chats[`Sharp-Forever|${SESSION_CHATS + 2}`], 'newest chat kept');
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

test('buildMessages: without a session, falls back to inline history and keeps proactive tips standalone', () => {
  const plain = req({ history: [{ q: 'h1', a: 'H1' }], context: { character: { name: 'S' } } });
  const messages = buildMessages(plain);
  assert.equal(messages.length, 3);
  assert.deepEqual(messages.slice(0, 2), [{ role: 'user', content: 'h1' }, { role: 'assistant', content: 'H1' }]);
  assert.equal(messages[2].role, 'user');
  assert.ok(messages[2].content.includes('"name":"S"') && messages[2].content.includes('q3'));

  const tip = buildMessages({ ...req({ session: [{ q: 'q1', a: 'a1' }] }), proactive: { kind: 'level' } });
  assert.equal(tip.length, 1);
});