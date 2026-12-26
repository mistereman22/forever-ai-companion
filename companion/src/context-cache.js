// The addon only sends the sections of the character data that changed.
// Unchanged ones arrive as `same: { section: hash }` and are filled in here
// from the last full copy we received for that character.
import fs from 'node:fs';
import path from 'node:path';
import { env } from './config.js';
import { writeAtomic } from './inbox.js';

const cacheFile = () => path.join(env.dataDir, 'context-cache.json');

export function loadContextCache(file = cacheFile()) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

export function saveContextCache(cache, file = cacheFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(cache));
}

// Completes req.context in place and stores the new sections.
// `stale` names sections the addon had but could not fit: we keep our copy,
// serve it as if it had arrived (marked) and record `staleAt`, so the AI can
// be told it may be out of date; the addon retries those sections with every
// next question. A section that arrives in full, or whose hash matches what
// we hold, clears the mark. The names served this way end up in
// `req.staleResolved` (a name we never received is simply absent).
// Returns the names of sections the addon skipped but we don't have.
export function resolveContext(req, cache) {
  if (!req.charKey) return [];
  const store = (cache[req.charKey] ||= {});
  const ctx = (req.context ||= {});
  const same = req.same || {};
  const missing = [];
  for (const [name, hash] of Object.entries(same)) {
    const hit = store[name];
    if (hit && hit.hash === hash) {
      ctx[name] = hit.value;
      delete hit.staleAt;
    } else missing.push(name);
  }
  for (const [name, hash] of Object.entries(req.hashes || {})) {
    if (ctx[name] !== undefined && !(name in same)) store[name] = { hash, value: ctx[name] };
  }
  const at = Date.now();
  const resolved = [];
  for (const name of Array.isArray(req.stale) ? req.stale : []) {
    if (typeof name !== 'string' || name in ctx) continue;
    const hit = store[name];
    if (!hit) continue;
    hit.staleAt = at;
    ctx[name] = hit.value;
    resolved.push(name);
  }
  if (resolved.length) req.staleResolved = resolved;
  return missing;
}
