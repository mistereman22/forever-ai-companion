// A decode-only CBOR reader (RFC 8949): integers, byte and text strings,
// arrays, maps, tags and floats. Written by hand like the other formats here
// (grid.js draws and reads its own frames) so the app keeps one runtime
// dependency.
//
// It only ever reads a file another addon wrote, so every length, count and
// depth is bounded and every step is checked for progress: a truncated, edited
// or newer-format file must fail with an error in milliseconds instead of
// allocating or recursing for minutes.
const DEFAULTS = { maxNodes: 4_000_000, maxDepth: 32, maxEntries: 300_000 };

// CBOR map keys are JS strings here: byte strings decoded as latin1 (they hold
// item ids and day numbers), numbers and booleans as their text.
function keyString(key) {
  if (Buffer.isBuffer(key)) return key.toString('latin1');
  return typeof key === 'string' ? key : String(key);
}

export function cborReader(buf, opts = {}) {
  const { maxNodes, maxDepth, maxEntries } = { ...DEFAULTS, ...opts };
  let at = 0;
  let nodes = 0;

  const need = (n, where = at) => {
    if (at + n > buf.length) throw new Error(`CBOR ends inside a value at ${where} of ${buf.length}`);
  };

  // The argument that follows a major-type byte: up to 23 inline, then in 1,
  // 2, 4 or 8 more bytes. -1 is the indefinite length (additional info 31),
  // which only strings and containers may use.
  function arg(major) {
    const ai = buf[at - 1] & 31;
    if (ai < 24) return ai;
    if (ai === 31) {
      if (major < 2 || major === 7) throw new Error(`indefinite length is not valid for major ${major} at ${at - 1}`);
      return -1;
    }
    const bytes = ai === 24 ? 1 : ai === 25 ? 2 : ai === 26 ? 4 : 8;
    need(bytes, at - 1);
    let n;
    if (bytes === 1) n = buf[at];
    else if (bytes === 2) n = buf.readUInt16BE(at);
    else if (bytes === 4) n = buf.readUInt32BE(at);
    else {
      const big = buf.readBigUInt64BE(at);
      if (big > 9007199254740991n) throw new Error(`integer past 2^53 at ${at}`);
      n = Number(big);
    }
    at += bytes;
    return n;
  }

  // Byte strings come back as bytes: their keys are ASCII, but a value may also
  // be a document of its own for the caller to decode. An indefinite one is a
  // run of chunks of the same major type, each with its own header, closed by a
  // break: the header is read here, because arg() expects to be called just
  // after one.
  function string(major) {
    const n = arg(major);
    if (n !== -1) {
      need(n, at - 1);
      const slice = buf.subarray(at, at + n);
      at += n;
      return major === 3 ? slice.toString('utf8') : Buffer.from(slice);
    }
    const parts = [];
    for (;;) {
      need(1);
      if (buf[at] === 0xff) { at++; break; }
      const was = at;
      const head = buf[at];
      if (head >> 5 !== major) throw new Error(`major ${head >> 5} chunk inside a major ${major} string at ${at}`);
      at += 1;
      const size = arg(major);
      if (size === -1) throw new Error(`nested indefinite string at ${was}`);
      need(size, was);
      parts.push(Buffer.from(buf.subarray(at, at + size)));
      at += size;
      if (at === was) throw new Error(`CBOR made no progress at ${at}`);
    }
    const joined = Buffer.concat(parts);
    return major === 3 ? joined.toString('utf8') : joined;
  }

  // An array holds n items, a map n pairs: one iteration reads one item or one
  // pair, never two of each.
  function container(major, depth) {
    const n = arg(major);
    if (n !== -1 && n > maxEntries) throw new Error(`container of ${n} over the ${maxEntries} limit at ${at}`);
    const out = major === 4 ? [] : {};
    let count = 0;
    for (;;) {
      if (n === -1) {
        need(1);
        if (buf[at] === 0xff) { at++; break; }
      } else if (count >= n) break;
      const was = at;
      const item = value(depth + 1);
      if (major === 4) out.push(item);
      else out[keyString(item)] = value(depth + 1);
      if (at === was) throw new Error(`CBOR made no progress at ${at}`);
      if (++count > maxEntries) throw new Error(`container over the ${maxEntries} limit at ${at}`);
    }
    return out;
  }

  // A tag wraps one value. Only the bignum tags mean anything here: prices fit
  // in a number, and anything larger is not a price. The rest pass through with
  // their content, which is what a reader of plain data wants.
  function tagged(depth) {
    const tag = arg(6);
    const inner = value(depth + 1);
    if (tag === 2 || tag === 3) return bignum(inner, tag === 3);
    return inner;
  }

  function bignum(bytes, negative) {
    if (!Buffer.isBuffer(bytes) || bytes.length > 6) throw new Error('bignum too large to be a price');
    let n = 0;
    for (const byte of bytes) n = n * 256 + byte;
    return negative ? -1 - n : n;
  }

  function simple() {
    const ai = buf[at - 1] & 31;
    if (ai < 24) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22 || ai === 23) return null;
      return undefined; // 0..19 and 23 are assigned; the rest are unassigned simple values
    }
    if (ai === 25) {
      need(2, at - 1);
      const h = buf.readUInt16BE(at);
      at += 2;
      const exp = (h >> 10) & 31;
      const frac = h & 0x3ff;
      if (exp === 31) return frac ? NaN : (h & 0x8000 ? -Infinity : Infinity);
      // Subnormals are frac × 2⁻²⁴, everything else (1 + frac/1024) × 2^(exp-15).
      const half = exp === 0 ? frac * 2 ** -24 : (frac + 1024) * 2 ** (exp - 25);
      return h & 0x8000 ? -half : half;
    }
    if (ai === 26) { need(4, at - 1); const f = buf.readFloatBE(at); at += 4; return f; }
    if (ai === 27) { need(8, at - 1); const f = buf.readDoubleBE(at); at += 8; return f; }
    if (ai === 24) { need(1, at - 1); const s = buf[at]; at += 1; return s; }
    throw new Error(`CBOR simple value ${ai} at ${at - 1}`);
  }

  function value(depth = 0) {
    if (depth > maxDepth) throw new Error(`CBOR nested past ${maxDepth} levels at ${at}`);
    if (++nodes > maxNodes) throw new Error(`CBOR node budget exhausted at ${at}`);
    need(1);
    const major = buf[at] >> 5;
    at += 1;
    switch (major) {
      case 0: return arg(0);
      case 1: return -1 - arg(1);
      case 2: case 3: return string(major);
      case 4: case 5: return container(major, depth);
      case 6: return tagged(depth);
      default: return simple();
    }
  }

  return {
    value: () => value(0),
    tell: () => at,
    seek: (n) => { at = n; },
  };
}

// Decodes the value starting at `at`. Returns { value, at } with the offset
// after it, so a caller that dislikes one record can go on from there.
export function decodeCbor(buf, at = 0, opts = {}) {
  const reader = cborReader(buf, opts);
  reader.seek(at);
  const value = reader.value();
  return { value, at: reader.tell() };
}

// The header of the array or map at `at`, without reading what is inside: how
// many entries it claims and where the first one starts. A reader that walks a
// large map one entry at a time, so that one unreadable entry cannot cost the
// rest, still has to know how many entries it is walking and must not stop at
// the first key it does not recognise. Indefinite containers report Infinity,
// which is where the caller's progress guard takes over.
export function containerInfo(buf, at = 0) {
  const first = buf[at];
  if (first === undefined) throw new Error('CBOR ends before a container header');
  const major = first >> 5;
  if (major !== 4 && major !== 5) throw new Error(`not a container at ${at}`);
  const ai = first & 31;
  if (ai === 31) return { entries: Infinity, at: at + 1, indefinite: true };
  if (ai < 24) return { entries: ai, at: at + 1 };
  const bytes = ai === 24 ? 1 : ai === 25 ? 2 : ai === 26 ? 4 : 8;
  if (at + 1 + bytes > buf.length) throw new Error(`CBOR ends inside a container header at ${at}`);
  if (bytes === 8) {
    const big = buf.readBigUInt64BE(at + 1);
    if (big > 9007199254740991n) throw new Error(`entry count past 2^53 at ${at}`);
    return { entries: Number(big), at: at + 9 };
  }
  const n = bytes === 1 ? buf[at + 1] : bytes === 2 ? buf.readUInt16BE(at + 1) : buf.readUInt32BE(at + 1);
  return { entries: n, at: at + 1 + bytes };
}
