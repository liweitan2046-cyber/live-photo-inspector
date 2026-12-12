// Minimal synchronous ZIP reader for Node: store + deflate, via the central
// directory (with a local-header fallback). Used for .pvt.zip / .livp Live
// Photo packages. Deflate uses node:zlib, so this module is Node-only;
// the rest of the package is environment-agnostic Uint8Array code.
import { inflateRawSync } from 'node:zlib';

function asBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data);
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOC = 0x07064b50;
const SIG_DESCRIPTOR = 0x08074b50;

function findEocd(view, bytes) {
  const minPos = Math.max(0, bytes.length - 22 - 0xffff);
  for (let pos = bytes.length - 22; pos >= minPos; pos--) {
    if (view.getUint32(pos, true) === SIG_EOCD) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === bytes.length) return pos;
    }
  }
  return -1;
}

function zip64Extra(view, extraStart, extraLen, fields) {
  // fields: {uncomp, comp, offset} with 0xffffffff sentinels to fill in order.
  let pos = extraStart;
  const end = extraStart + extraLen;
  while (pos + 4 <= end) {
    const id = view.getUint16(pos, true);
    const size = view.getUint16(pos + 2, true);
    if (id === 0x0001) {
      let p = pos + 4;
      for (const key of ['uncomp', 'comp', 'offset']) {
        if (fields[key] === 0xffffffff) {
          fields[key] = Number(view.getBigUint64(p, true));
          p += 8;
        }
      }
    }
    pos += 4 + size;
  }
  return fields;
}

function extractEntry(bytes, view, entry) {
  const { localOffset, compSize, method } = entry;
  if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== SIG_LOCAL) {
    throw new Error('ZIP local header not found for entry ' + entry.name);
  }
  const nameLen = view.getUint16(localOffset + 26, true);
  const extraLen = view.getUint16(localOffset + 28, true);
  const dataStart = localOffset + 30 + nameLen + extraLen;
  const compressed = bytes.subarray(dataStart, dataStart + compSize);
  if (compressed.length < compSize) throw new Error('ZIP entry is truncated: ' + entry.name);
  if (method === 0) return Uint8Array.from(compressed);
  if (method === 8) return new Uint8Array(inflateRawSync(compressed));
  throw new Error('Unsupported ZIP compression method ' + method + ' for ' + entry.name);
}

function readViaCentralDirectory(bytes, view) {
  const eocd = findEocd(view, bytes);
  if (eocd < 0) return null;
  let count = view.getUint16(eocd + 10, true);
  let cdOffset = view.getUint32(eocd + 16, true);
  // ZIP64 locator sits right before the EOCD when present.
  if ((count === 0xffff || cdOffset === 0xffffffff) && eocd >= 20 &&
      view.getUint32(eocd - 20, true) === SIG_EOCD64_LOC) {
    const recPos = Number(view.getBigUint64(eocd - 20 + 8, true));
    if (view.getUint32(recPos, true) === SIG_EOCD64) {
      count = Number(view.getBigUint64(recPos + 32, true));
      cdOffset = Number(view.getBigUint64(recPos + 48, true));
    }
  }
  const decoder = new TextDecoder('utf-8');
  const entries = [];
  let pos = cdOffset;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== SIG_CENTRAL) {
      throw new Error('ZIP central directory is damaged.');
    }
    const method = view.getUint16(pos + 10, true);
    const fields = {
      comp: view.getUint32(pos + 20, true),
      uncomp: view.getUint32(pos + 24, true),
      offset: view.getUint32(pos + 42, true),
    };
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    zip64Extra(view, pos + 46 + nameLen, extraLen, fields);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    entries.push({ name, method, compSize: fields.comp, localOffset: fields.offset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  const out = [];
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    out.push({ name: entry.name, data: extractEntry(bytes, view, entry) });
  }
  return out;
}

function readViaLocalHeaders(bytes, view) {
  const decoder = new TextDecoder('utf-8');
  const out = [];
  let pos = 0;
  while (pos + 30 <= bytes.length && view.getUint32(pos, true) === SIG_LOCAL) {
    const flags = view.getUint16(pos + 6, true);
    const method = view.getUint16(pos + 8, true);
    let compSize = view.getUint32(pos + 18, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const name = decoder.decode(bytes.subarray(pos + 30, pos + 30 + nameLen));
    const dataStart = pos + 30 + nameLen + extraLen;
    if (compSize === 0 && (flags & 0x08)) {
      // Data descriptor: sizes live after the data. Find the next signature.
      let scan = dataStart;
      compSize = -1;
      while (scan + 4 <= bytes.length) {
        const sig = view.getUint32(scan, true);
        if (sig === SIG_LOCAL || sig === SIG_CENTRAL || sig === SIG_EOCD || sig === SIG_DESCRIPTOR) {
          compSize = scan - dataStart;
          break;
        }
        scan++;
      }
      if (compSize < 0) throw new Error('ZIP entry data descriptor not found: ' + name);
    }
    if (!name.endsWith('/')) {
      const compressed = bytes.subarray(dataStart, dataStart + compSize);
      let data;
      if (method === 0) data = Uint8Array.from(compressed);
      else if (method === 8) data = new Uint8Array(inflateRawSync(compressed));
      else throw new Error('Unsupported ZIP compression method ' + method + ' for ' + name);
      out.push({ name, data });
    }
    pos = dataStart + compSize;
    if (flags & 0x08) {
      // Skip optional data descriptor (with or without signature).
      if (pos + 4 <= bytes.length && view.getUint32(pos, true) === SIG_DESCRIPTOR) pos += 16;
      else pos += 12;
    }
  }
  if (!out.length) throw new Error('Not a ZIP file.');
  return out;
}

/**
 * Read all file entries of a ZIP archive.
 * @param {Uint8Array|Buffer|ArrayBuffer} input
 * @returns {{name: string, data: Uint8Array}[]}
 */
export function readZipEntries(input) {
  const bytes = asBytes(input);
  if (bytes.length < 22) throw new Error('Not a ZIP file.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let viaCd = null;
  try {
    viaCd = readViaCentralDirectory(bytes, view);
  } catch {
    viaCd = null;
  }
  if (viaCd && viaCd.length) return viaCd;
  return readViaLocalHeaders(bytes, view);
}
