import fs from 'node:fs';
import path from 'node:path';
import { env } from './config.js';
import { writeAtomic } from './inbox.js';

const stateFile = () => path.join(env.dataDir, 'state.json');

export function loadState(file = stateFile()) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { nextSig: 1, answers: [], processed: [], chats: {} };
  }
  try {
    const s = JSON.parse(raw);
    return { nextSig: s.nextSig || 1, answers: s.answers || [], processed: s.processed || [], chats: s.chats || {} };
  } catch {
    // A corrupt file must not vanish with the reset: keep the bytes recoverable.
    try {
      fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    } catch {}
    return { nextSig: 1, answers: [], processed: [], chats: {} };
  }
}

export function saveState(state, file = stateFile()) {
  state.processed = state.processed.slice(-200);
  state.answers = state.answers.slice(-100);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(state, null, 2));
}
