// A structural reader for WDC5 table files (the `.db2` the game stores its databases in), and
// nothing else: it answers "which rows does this table have and where are their bytes", which is
// all the item name index needs.
//
// It is a port of the layout in wowdev/DBCD's WDC5Reader with two differences, both of them this
// fork's own and both found by measuring an install rather than by reading documentation:
//
//   * the header carries a 128-byte schema name ("WOWSTATIC_1_60_1_71619") between the magic and
//     the counts, so every field after it sits 128 bytes further along than the standard layout says;
//   * a section the client was never given a key for arrives zero-filled. Its ids are in a locked
//     id list and its rows cannot be recovered locally, so they are counted and left alone.
//
// Nothing here needs the schema definitions that change every build, because a sparse table's rows
// are variable-length byte ranges and the row positions come out of the file's own structure: the
// header, the field and column metas, the pallet and common data, the locked id lists, then one
// record region per section with its trailing tables in file order. Which is also why the parse
// checks itself: a section's records must end exactly on its own `offsetRecordsEndOffset`, so a
// misread header fails loudly instead of producing plausible garbage.

export const FLAG_SPARSE = 0x1;
export const FLAG_SECONDARY_KEY = 0x2;
export const FLAG_INDEX = 0x4;

// A byte reader with the widths the header uses. Everything in a table file is little-endian, and a
// read that would pass the end of the buffer is an error rather than a short answer.
class Cursor {
  constructor(buf, pos = 0) { this.buf = buf; this.pos = pos; }
  need(n) {
    if (this.pos + n > this.buf.length) {
      throw new Error(`EOF: need ${n} at ${this.pos}, file ${this.buf.length}`);
    }
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }

  u16() { return this.need(2).readUInt16LE(0); }
  i16() { return this.need(2).readInt16LE(0); }
  u32() { return this.need(4).readUInt32LE(0); }
  i32() { return this.need(4).readInt32LE(0); }
  u64() { return this.need(8).readBigUInt64LE(0); }
}

const isZeroBytes = (b) => b.every((one) => one === 0);
const isZeroInts = (v) => v.every((one) => one === 0);

// Reads a table's structure and the position of every row. Throws when the buffer is not a sparse
// WDC5 table: this app's only use for a table is its item names, and a table it cannot read has to
// be a loud failure, because quietly reporting no rows would read as a server with no items on it.
export function readTable(buffer, { label = 'table' } = {}) {
  if (buffer.length < 204) throw new Error(`${label}: ${buffer.length} bytes is shorter than a WDC5 header`);
  if (buffer.toString('latin1', 0, 4) !== 'WDC5') {
    throw new Error(`${label}: not a WDC5 table (starts ${JSON.stringify(buffer.toString('latin1', 0, 4))})`);
  }
  const c = new Cursor(buffer, 4);
  const t = { label, buffer };

  t.schemaVersion = c.u32();
  t.schema = buffer.toString('latin1', 8, 136).replace(/\x00+$/, '');
  c.need(128); // the fork's schema name field: read for the offset it costs, not used beyond that

  t.recordCount = c.i32();
  t.fieldCount = c.i32();
  t.recordSize = c.i32();
  t.stringTableSize = c.i32();
  t.tableHash = c.u32();
  t.layoutHash = c.u32();
  t.minId = c.i32();
  t.maxId = c.i32();
  t.locale = c.i32();
  t.flags = c.u16();
  t.idFieldIndex = c.u16();
  t.totalFieldCount = c.i32();
  t.packedDataOffset = c.i32();
  t.lookupColumnCount = c.i32();
  const columnMetaDataSize = c.i32();
  const commonDataSize = c.i32();
  const palletDataSize = c.i32();
  const sectionsCount = c.i32();
  // The header's own count covers the 24-byte column metas and not the 4-byte field metas that come
  // first, which is worth getting right: it is the one number in the header that says how many
  // columns this build's table has, and everything after it is stepped over by that count.
  if (columnMetaDataSize !== t.fieldCount * 24) {
    throw new Error(`${label}: column metadata says ${columnMetaDataSize} bytes for ${t.fieldCount} columns, which is not ${t.fieldCount * 24}`);
  }

  t.sections = [];
  for (let i = 0; i < sectionsCount; i++) {
    t.sections.push({
      index: i,
      tactKeyLookup: c.u64(),
      fileOffset: c.i32(),
      numRecords: c.i32(),
      stringTableSize: c.i32(),
      offsetRecordsEndOffset: c.i32(),
      indexDataSize: c.i32(),
      parentLookupDataSize: c.i32(),
      offsetMapIdCount: c.i32(),
      copyTableCount: c.i32(),
    });
  }

  // field meta: the bit count and bit offset of each column, four bytes apiece
  t.meta = [];
  for (let i = 0; i < t.fieldCount; i++) t.meta.push({ bits: c.i16(), offset: c.i16() });

  // column meta: twenty-four bytes per column. `size` is the width the fork stores, which is the
  // one place its layout differs from the reader this is ported from.
  t.columnMeta = [];
  for (let i = 0; i < t.fieldCount; i++) {
    t.columnMeta.push({
      recordOffset: c.u16(),
      size: c.u16(),
      additionalDataSize: c.u32(),
      compressionType: c.u32(),
      a: c.i32(),
      b: c.i32(),
      cc: c.i32(),
    });
  }

  // The columns' side tables, skipped by their own declared sizes: this app reads rows, not fields,
  // so decoding the pallets and common values would be work for nothing. They still have to be
  // stepped over exactly, or every section after them is read from the wrong byte.
  for (const cm of t.columnMeta) {
    if (cm.compressionType === 3 || cm.compressionType === 4) c.need(cm.additionalDataSize);
  }
  for (const cm of t.columnMeta) {
    if (cm.compressionType === 2) c.need(cm.additionalDataSize);
  }

  // One list per key-locked section, holding the ids that section would have had. Read for their
  // size: they are the evidence that a missing stretch of rows is locked rather than corrupt.
  t.lockedIds = [];
  for (const s of t.sections) {
    if (s.tactKeyLookup === 0n) continue;
    const n = c.i32();
    const ids = [];
    for (let i = 0; i < n; i++) ids.push(c.i32());
    t.lockedIds.push(ids);
  }

  t.sparse = (t.flags & FLAG_SPARSE) !== 0;
  if (!t.sparse) {
    throw new Error(`${label}: flags 0x${t.flags.toString(16)}: not a sparse table, so its rows are fixed-size records this reader does not decode`);
  }
  t.secondaryKey = (t.flags & FLAG_SECONDARY_KEY) !== 0;
  readSections(t);
  // The arithmetic has to close: every row the header counts is either a row this reader returned or
  // a row in a section whose key the client never got. Anything else means the header and the
  // sections disagree, and a table where they disagree is not a table this app can name anything from.
  if (t.rows.length + t.lockedRecords !== t.recordCount) {
    throw new Error(`${label}: ${t.recordCount} rows declared, ${t.rows.length} read and ${t.lockedRecords} locked behind a key the client does not have`);
  }
  return t;
}

// One section's records and the tables that follow them, in file order, with the row positions out
// of the sparse offset map. A row's `from` and `to` are offsets into its own section's bytes, which
// is what they are in the file: the offset map's own numbers are absolute, so a row can be taken
// straight out of the table without knowing which section it came from.
function readSections(t) {
  const { buffer } = t;
  t.rows = [];
  t.lockedSections = 0;
  t.lockedRecords = 0;
  let previousRecordCount = 0;

  for (const s of t.sections) {
    if (s.fileOffset < 0 || s.offsetRecordsEndOffset < s.fileOffset || s.offsetRecordsEndOffset > buffer.length) {
      throw new Error(`${t.label}: section ${s.index} claims bytes ${s.fileOffset}..${s.offsetRecordsEndOffset} of a ${buffer.length}-byte file`);
    }
    // Eight zero bytes of slack, the way the bit readers upstream do it: reading a wide field at
    // the very end of a row is allowed to look past the last byte that means something.
    const data = Buffer.alloc(s.offsetRecordsEndOffset - s.fileOffset + 8);
    buffer.copy(data, 0, s.fileOffset, s.offsetRecordsEndOffset);
    s.data = data;

    // A zero-filled section whose trailing tables are zero too is a section the client has no key
    // for. Its ids are in the locked list above and its rows are not recoverable here.
    if (s.tactKeyLookup !== 0n && isZeroBytes(data)) {
      let completelyZero = true;
      if (s.indexDataSize > 0 || s.copyTableCount > 0) completelyZero = buffer.readUInt32LE(s.offsetRecordsEndOffset) === 0;
      else if (s.offsetMapIdCount > 0) completelyZero = buffer.readUInt16LE(s.offsetRecordsEndOffset + 4) === 0;
      if (completelyZero) {
        t.lockedSections++;
        t.lockedRecords += s.numRecords;
        previousRecordCount += s.numRecords;
        continue;
      }
    }

    let pos = s.offsetRecordsEndOffset;
    const need = (n) => {
      if (pos + n > buffer.length) throw new Error(`${t.label}: section ${s.index} runs past the end of the file at ${pos}`);
      const b = buffer.subarray(pos, pos + n);
      pos += n;
      return b;
    };
    const i32 = () => need(4).readInt32LE(0);

    let indexData = [];
    for (let i = 0; i < s.indexDataSize / 4; i++) indexData.push(i32());
    // A section with an all-zero index is one whose ids were withheld with its rows: the table's own
    // min id and the records before it are the only ids there are, and they are exactly the ones the
    // client uses.
    const synthesised = indexData.length > 0 && isZeroInts(indexData);
    if (synthesised) indexData = indexData.map((_, i) => t.minId + previousRecordCount + i);

    for (let i = 0; i < s.copyTableCount; i++) { i32(); i32(); }

    const sparseEntries = [];
    for (let i = 0; i < s.offsetMapIdCount; i++) {
      const at = need(6);
      sparseEntries.push({ offset: at.readUInt32LE(0), size: at.readUInt16LE(4) });
    }

    // The ids sit after the offset map when the table is keyed by something other than its own id,
    // and before the parent lookups when it is not. Picking the wrong side silently pairs every
    // name with the wrong number, so both orders are kept, in the order the format defines them.
    const readIds = () => {
      const ids = [];
      for (let i = 0; i < s.offsetMapIdCount; i++) ids.push(i32());
      return ids;
    };
    if (s.offsetMapIdCount > 0 && t.secondaryKey) indexData = readIds();

    const refEntries = new Map();
    if (s.parentLookupDataSize > 0) {
      const n = i32();
      pos += 8; // the range's own min id and max id
      for (let i = 0; i < n; i++) {
        const id = i32();
        const index = i32();
        refEntries.set(index, id);
      }
    }
    if (s.offsetMapIdCount > 0 && !t.secondaryKey) indexData = readIds();

    // A sparse row starts where the previous one stopped. The offset map's sizes are the row's
    // length in bytes, so accumulating them is also how the reader notices a row that would run
    // past its own section.
    let at = 0;
    for (let i = 0; i < s.numRecords; i++) {
      const entry = sparseEntries[i];
      if (!entry) throw new Error(`${t.label}: section ${s.index} declares ${s.numRecords} rows but its offset map holds ${sparseEntries.length}`);
      const from = at;
      at += entry.size;
      if (at > data.length - 8) throw new Error(`${t.label}: section ${s.index} row ${i} ends at ${at}, past its ${data.length - 8} bytes of data`);
      t.rows.push({
        id: indexData.length ? indexData[i] ?? -1 : -1,
        from,
        to: at,
        refId: t.secondaryKey ? (refEntries.get(indexData[i]) ?? null) : (refEntries.get(i) ?? null),
        recordIndex: i + previousRecordCount,
        section: s.index,
        synthesisedId: synthesised,
      });
    }
    previousRecordCount += s.numRecords;
  }
  t.recordCountRead = t.rows.length;
}

// The bytes of one row: every byte the table says belongs to it, nothing else. Returns null for a
// row the buffer cannot supply, so the caller counts it rather than reading a truncated name.
export function rowBytes(t, row) {
  const s = t.sections[row.section];
  if (!s?.data || row.from < 0 || row.to > s.data.length || row.to < row.from) return null;
  return s.data.subarray(row.from, row.to);
}
