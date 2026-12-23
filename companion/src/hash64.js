// The 64-bit name hash a CASC 2 manifest files its named records under.
//
// Ported exactly from CascLib (github.com/ladislav-zezula/CascLib):
//   src/common/Common.cpp  NormalizeFileName_UpperBkSlash + CalcNormNameHash: the path is
//                          upper-cased with slashes turned to backslashes (the 256-byte
//                          AsciiToUpperTable_BkSlash table: only 0x61-0x7A and 0x2F move), then
//                          hashed, then (pc << 32) | pb.
//   src/jenkins/lookup3.c  hashlittle2, with pc = pb = 0, over the little-endian words.
//
// So the hash is of the UPPER-CASED, BACKSLASHED path; `hashFileName` takes a path in any case
// with either slash and normalizes it the same way. Cross-checked against cascette-rs's published
// vectors (the empty name and Interface\Icons\INV_Misc_QuestionMark.blp) and against two other
// ports of the same CascLib function (zyaga/wow-forever-japanese, WiseOwl.Casc), all reading real
// manifests. A wrong hash here finds nothing and costs nothing: callers keep their pinned ids.
// The manifest files store this value little-endian; hex here is most-significant byte first.
const rot = (x, k) => ((x << k) | (x >>> (32 - k))) >>> 0;

// The 256-byte AsciiToUpperTable_BkSlash, as a function: a-z to A-Z, '/' to '\', everything
// else itself. Byte-wise, so it matches the C table exactly on any input.
function normalize(name) {
  const bytes = Buffer.from(String(name), 'utf8');
  for (let i = 0; i < bytes.length; i++) {
    const one = bytes[i];
    if (one >= 0x61 && one <= 0x7a) bytes[i] = one - 0x20;
    else if (one === 0x2f) bytes[i] = 0x5c;
  }
  return bytes;
}

// lookup3's hashlittle2(key, length, &pc, &pb) with pc = pb = 0, little-endian reads, returned
// as its { pc, pb } halves. The C's tail switch falls through a zero-padded last block, which is
// the same thing as hashing the remainder out of a 12-byte zero-filled copy of it.
function hashLittle2(data) {
  let a = (0xdeadbeef + data.length) >>> 0;
  let b = a;
  let c = a;
  let at = 0;
  let length = data.length;
  while (length > 12) {
    a = (a + data.readUInt32LE(at)) >>> 0;
    b = (b + data.readUInt32LE(at + 4)) >>> 0;
    c = (c + data.readUInt32LE(at + 8)) >>> 0;
    a = (a - c) >>> 0; a ^= rot(c, 4); c = (c + b) >>> 0;
    b = (b - a) >>> 0; b ^= rot(a, 6); a = (a + c) >>> 0;
    c = (c - b) >>> 0; c ^= rot(b, 8); b = (b + a) >>> 0;
    a = (a - c) >>> 0; a ^= rot(c, 16); c = (c + b) >>> 0;
    b = (b - a) >>> 0; b ^= rot(a, 19); a = (a + c) >>> 0;
    c = (c - b) >>> 0; c ^= rot(b, 4); b = (b + a) >>> 0;
    at += 12; length -= 12;
  }
  if (length === 0) return { pc: c, pb: b };
  const tail = Buffer.alloc(12);
  data.copy(tail, 0, at, at + length);
  a = (a + tail.readUInt32LE(0)) >>> 0;
  b = (b + tail.readUInt32LE(4)) >>> 0;
  c = (c + tail.readUInt32LE(8)) >>> 0;
  c ^= b; c = (c - rot(b, 14)) >>> 0;
  a ^= c; a = (a - rot(c, 11)) >>> 0;
  b ^= a; b = (b - rot(a, 25)) >>> 0;
  c ^= b; c = (c - rot(b, 16)) >>> 0;
  a ^= c; a = (a - rot(c, 4)) >>> 0;
  b ^= a; b = (b - rot(a, 14)) >>> 0;
  c ^= b; c = (c - rot(b, 24)) >>> 0;
  return { pc: c, pb: b };
}

// The manifest's name hash of a client path, as 16 lowercase hex bytes:
// (pc << 32) | pb, which is what CalcNormNameHash returns.
export function hashFileName(name) {
  const { pc, pb } = hashLittle2(normalize(name));
  return ((BigInt(pc) << 32n) | BigInt(pb)).toString(16).padStart(16, '0');
}
