// Salsa20/20 with a 128-bit key, the way CASC stores it, and nothing else: this is only ever used
// to open the encrypted frames of one game's data files, on this computer, from bytes the player
// already owns.
//
// Two things are easy to get wrong and both were, once: the sigma constants differ between the
// 128- and 256-bit keys ("expand 16-byte k" against "expand 32-byte k"), and the second half of
// each double round steps through the state by one, not by four. The published vectors in
// selfTest() below are the same ones the CASC readers' own suite uses, so neither can be wrong
// without the tests saying so.

const SIGMA128 = [0x61707865, 0x3120646e, 0x79622d36, 0x6b206574]; // "expa" "nd 1" "6-by" "te k"

function quarterRound(s, a, b, c, d) {
  let t = (s[a] + s[d]) >>> 0; s[b] ^= ((t << 7) | (t >>> 25)) >>> 0;
  t = (s[b] + s[a]) >>> 0; s[c] ^= ((t << 9) | (t >>> 23)) >>> 0;
  t = (s[c] + s[b]) >>> 0; s[d] ^= ((t << 13) | (t >>> 19)) >>> 0;
  t = (s[d] + s[c]) >>> 0; s[a] ^= ((t << 18) | (t >>> 14)) >>> 0;
}

function block(out32, base, counterLo, counterHi) {
  // The counter belongs to the state that is added back at the end, not merely to the rounds:
  // leaving it out of the addend corrupts output word 8.
  const init = new Uint32Array(base);
  init[8] = counterLo >>> 0;
  init[9] = counterHi >>> 0;
  const s = new Uint32Array(init);
  for (let i = 0; i < 10; i++) {
    quarterRound(s, 0, 4, 8, 12); quarterRound(s, 5, 9, 13, 1); quarterRound(s, 10, 14, 2, 6); quarterRound(s, 15, 3, 7, 11);
    quarterRound(s, 0, 1, 2, 3); quarterRound(s, 5, 6, 7, 4); quarterRound(s, 10, 11, 8, 9); quarterRound(s, 15, 12, 13, 14);
  }
  for (let i = 0; i < 16; i++) out32[i] = (s[i] + init[i]) >>> 0;
}

// XORs `data` with the keystream for a 16-byte key and an 8-byte nonce from block `counter`.
// Returns a new buffer; the input is never modified.
export function salsa20(key, nonce, counter, data) {
  if (key.length !== 16) throw new RangeError(`salsa20: key must be 16 bytes, got ${key.length}`);
  if (nonce.length !== 8) throw new RangeError(`salsa20: nonce must be 8 bytes, got ${nonce.length}`);
  const k = [key.readUInt32LE(0), key.readUInt32LE(4), key.readUInt32LE(8), key.readUInt32LE(12)];
  const base = new Uint32Array([
    SIGMA128[0], k[0], k[1], k[2],
    k[3], SIGMA128[1], nonce.readUInt32LE(0), nonce.readUInt32LE(4),
    0, 0, SIGMA128[2], k[0],
    k[1], k[2], k[3], SIGMA128[3],
  ]);
  const out = Buffer.alloc(data.length);
  const words = new Uint32Array(16);
  let lo = counter >>> 0, hi = 0, off = 0;
  while (off < data.length) {
    block(words, base, lo, hi);
    const n = Math.min(64, data.length - off);
    for (let i = 0; i < n; i++) out[off + i] = data[off + i] ^ ((words[i >> 2] >>> ((i & 3) * 8)) & 0xff);
    off += n;
    lo = (lo + 1) >>> 0;
    if (lo === 0) hi = (hi + 1) >>> 0;
  }
  return out;
}

// How CASC turns a frame's IV into a nonce: the IV zero-padded to eight bytes, with the frame's
// index XORed into the bytes that were present. The index matters: the same key and IV decrypt
// differently in frame 3 than in frame 4.
export function cascNonce(iv, frameIndex) {
  const n = Buffer.alloc(8);
  for (let i = 0; i < n.length && i < iv.length; i++) n[i] = iv[i] ^ ((frameIndex >>> (8 * i)) & 0xff);
  return n;
}

// An 'E' frame's payload, after its mode byte: u8 keyNameSize, name, u8 ivSize, iv, u8 cipher,
// ciphertext. Anything else is a shape this app has not seen and will not guess at.
export function parseEncryptedChunk(payload) {
  const keyNameLen = payload[0];
  if (keyNameLen !== 0 && keyNameLen !== 8) throw new RangeError(`unsupported key name size ${keyNameLen}`);
  const keyName = payload.subarray(1, 1 + keyNameLen).toString('hex');
  let p = 1 + keyNameLen;
  const ivLen = payload[p++];
  if (ivLen !== 4 && ivLen !== 8) throw new RangeError(`unsupported iv size ${ivLen}`);
  const iv = payload.subarray(p, p + ivLen); p += ivLen;
  const cipher = String.fromCharCode(payload[p++]);
  return { keyName, iv, cipher, data: payload.subarray(p) };
}

const VECTORS = [
  { key: '80000000000000000000000000000000', iv: '0000000000000000', at: 0, want: '4dfa5e481da23ea09a31022050859936da52fcee218005164f267cb65f5cfd7f2b4f97e0ff16924a52df269515110a07f9e460bc65ef95da58f740b7d1dbb0aa' },
  { key: '80000000000000000000000000000000', iv: '0000000000000000', at: 3, want: 'da9c1581f429e0a00f7d67e23b730676783b262e8eb43a25f55fb90b3e753aef8c6713ec66c51881111593ccb3e8cb8f8de124080501eeeb389c4bcb6977cf95' },
  { key: '80000000000000000000000000000000', iv: '0000000000000000', at: 4, want: '7d5789631eb4554400e1e025935dfa7b3e9039d61bdc58a8697d36815bf1985cefdf7ae112e5bb81e37ecf0616ce7147fc08a93a367e08631f23c03b00a8da2f' },
  { key: '80000000000000000000000000000000', iv: '0000000000000000', at: 7, want: 'b375703739daced4dd4059fd71c3c47fc2f9939670fad4a46066adcc6a5645783308b90ffb72be04a6b147cbe38cc0c3b9267c296a92a7c69873f9f263be9703' },
  { key: '00000000000000000000000000000000', iv: '0000000000000000', at: 0, want: '6513adaecfeb124c1cbe6bdaef690b4ffb00b0fcace33ce806792bb41480199834bfb1cfdd095802c6e95e251002989ac22ae588d32ae79320d9bd7732e00338' },
];

// The keystream at a given block index, for the published vectors.
export function selfTest() {
  return VECTORS.map((one, i) => ({
    vector: `set${i === VECTORS.length - 1 ? 2 : 1} block ${one.at}`,
    ok: salsa20(Buffer.from(one.key, 'hex'), Buffer.from(one.iv, 'hex'), one.at, Buffer.alloc(64)).toString('hex') === one.want,
  }));
}
