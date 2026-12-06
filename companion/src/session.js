// The app remembers each chat's conversation and, with the character data
// tools on, replays it with every question. The addon signs how far the
// player has seen with req.seen = { count, last }: the id of the last answer
// that reached the game. The replay is the log up to that turn, so an answer
// still traveling — or one the player retried away — never becomes context.
// The inline turns (req.history, with ids) are the fallback for apps without
// a log and for adoption after drift; legacy addons send no ids or req.seen
// and are aligned by content.
export const SESSION_TURNS = 40;
export const SESSION_CHATS = 24;

// The addon truncates inline answers at 600 bytes (Core.lua
// HISTORY_ANSWER_CHARS), cutting mid-character where JS counts code units, so
// tail comparison forgives the cut: questions match exactly, answers as a
// prefix. This many leading code units stay inside the untruncated 600 bytes
// even for 3-byte UTF-8 (WoW text is BMP).
const SAFE_PREFIX_CHARS = 150;

export const sessionKey = (req) => {
  if (!req?.charKey) return null;
  const chat = req.chat?.id ?? req.chat?.title ?? 'chat';
  return `${req.charKey}|${chat}`;
};

// Inline turns: legacy addons send { q, a }; current ones add `id`, so an
// adopted history can re-align with later signifiers.
const sentTurns = (history) => (history || [])
  .filter((t) => t && t.q && t.a)
  .map((t) => {
    const turn = { q: String(t.q), a: String(t.a) };
    if (t.id) turn.id = String(t.id);
    return turn;
  });

function matches(mine, t) {
  return Boolean(mine)
    && mine.q === t.q
    && (mine.a.startsWith(t.a) || (mine.a.slice(0, SAFE_PREFIX_CHARS) === t.a.slice(0, SAFE_PREFIX_CHARS)));
}

function aligns(log, history) {
  const s = sentTurns(history);
  if (!s.length) return log.length === 0; // a chat with no earlier turns is new
  if (s.length > log.length) return false;
  // Normally the inline turns are the log's tail. A shorter history that
  // matches the log's head instead means the newest answers were still on
  // their way to the game when the player asked again: also fine.
  for (const offset of [log.length - s.length, 0]) {
    if (s.every((t, i) => matches(log[offset + i], t))) return true;
  }
  return false;
}

// Mutates state.chats (resetting on drift); persistence stays with saveState.
export function loadSession(state, req) {
  const key = sessionKey(req);
  if (!key) return undefined;
  const chats = (state.chats ||= {});
  const log = Array.isArray(chats[key]?.turns) ? chats[key].turns : [];
  const seen = req.seen && typeof req.seen === 'object' ? req.seen : null;
  if (seen) {
    if (!seen.last) {
      // No answer has reached the game for this chat: nothing to replay. The
      // addon's view wins when the log disagrees (failed or removed turns).
      if (log.length) chats[key] = { at: Date.now(), turns: [] };
      return [];
    }
    const at = log.findIndex((t) => t.id === seen.last);
    if (at >= 0) return log.slice(0, at + 1);
    // The app does not know that turn. A log from before the signifier
    // existed has no ids to match: keep it, the next answered turn carries
    // an id and re-aligns it. Otherwise the inline turns are the freshest
    // view of the conversation: adopt them.
    if (log.length && log.every((t) => !t.id)) return log.slice(-SESSION_TURNS);
    const adopted = sentTurns(req.history);
    chats[key] = { at: Date.now(), turns: adopted };
    return adopted.slice(-SESSION_TURNS);
  }
  // Legacy addon: align by the inline turns themselves.
  const sent = sentTurns(req.history);
  // No inline turns for a chat the log knows: the answers were still traveling.
  if (!sent.length && log.length) return log.slice(-SESSION_TURNS);
  if (!aligns(log, req.history)) {
    // The addon's view wins: brand-new chat, another PC or restored variables.
    chats[key] = { at: Date.now(), turns: sent };
  }
  return (chats[key]?.turns || []).slice(-SESSION_TURNS);
}

// Call only for answered, non-proactive questions: the log must hold exactly
// what the player saw in the chat. A retried question (req.retryOf) replaces
// the attempt it retries: that answer never reached the game.
// (The addon excludes failed turns from its own history too.)
export function rememberTurn(state, req, question, answer) {
  const key = sessionKey(req);
  if (!key || !question || !answer) return;
  const chats = (state.chats ||= {});
  const entry = (chats[key] ||= { at: 0, turns: [] });
  entry.at = Date.now();
  const kept = req.retryOf ? entry.turns.filter((t) => t.id !== req.retryOf) : entry.turns;
  const turn = { q: String(question), a: String(answer) };
  if (req.id) turn.id = String(req.id);
  entry.turns = [...kept, turn].slice(-SESSION_TURNS);
  const keys = Object.keys(chats);
  if (keys.length > SESSION_CHATS) {
    const drop = keys.sort((a, b) => (chats[a]?.at || 0) - (chats[b]?.at || 0))
      .slice(0, keys.length - SESSION_CHATS);
    for (const k of drop) delete chats[k];
  }
}