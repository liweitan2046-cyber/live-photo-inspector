// Writer: build/insert the Apple MakerNote (AssetIdentifier, tag 0x0011) in a JPEG.
const enc = new TextEncoder();
const ascii = (s) => enc.encode(s);

function concat(...parts) {
  const arrays = parts.map((p) => (p instanceof Uint8Array ? p : ascii(p)));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let i = 0;
  for (const a of arrays) {
    out.set(a, i);
    i += a.length;
  }
  return out;
}

/**
 * Apple MakerNote used by real iPhone JPEGs and by makelive's documented
 * injector: "Apple iOS\0" + 0x0001 + "MM" + IFD (no TIFF magic 42).
 * ExifTool reads the IFD at offset 14 with offsets relative to byte 0
 * (MakerNotes.pm, MakerNoteApple). A real iPhone 7 JPEG from ExifTool's
 * test suite starts Apple iOS\0 00 01 4d 4d 00 0e …
 */
export function buildAppleMakerNote(uuid, {includeVersion = true} = {}) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid)) throw Error('Invalid UUID');
  const value = concat(uuid, new Uint8Array(1));
  const entries = [];
  if (includeVersion) entries.push({tag: 0x0001, type: 9, count: 1, inline: 4});
  entries.push({tag: 0x0011, type: 2, count: value.length, data: value});
  const valueStart = 14 + 2 + 12 * entries.length + 4;
  const extra = entries.reduce((n, e) => n + (e.data ? e.data.length : 0), 0);
  const note = new Uint8Array(valueStart + extra);
  const v = new DataView(note.buffer);
  note.set(ascii('Apple iOS\0'));
  v.setUint16(10, 1);
  note.set([0x4d, 0x4d], 12);
  v.setUint16(14, entries.length);
  let pos = 16;
  let dataOff = valueStart;
  for (const entry of entries) {
    v.setUint16(pos, entry.tag);
    v.setUint16(pos + 2, entry.type);
    v.setUint32(pos + 4, entry.count);
    if (entry.data) {
      v.setUint32(pos + 8, dataOff);
      note.set(entry.data, dataOff);
      dataOff += entry.data.length;
    } else {
      v.setUint32(pos + 8, entry.inline);
    }
    pos += 12;
  }
  v.setUint32(pos, 0);
  return note;
}

function buildExifWithCameraTags(note, {make = 'Apple', model = 'iPhone'} = {}) {
  const makeB = concat(make, new Uint8Array(1));
  const modelB = concat(model, new Uint8Array(1));
  const ifd0Start = 8;
  const ifd0Size = 2 + 3 * 12 + 4;
  const makeOff = ifd0Start + ifd0Size;
  const modelOff = makeOff + makeB.length;
  let exifOff = modelOff + modelB.length;
  if (exifOff & 1) exifOff += 1;
  const exifSize = 2 + 12 + 4;
  const noteOff = exifOff + exifSize;
  const tiff = new Uint8Array(noteOff + note.length);
  const v = new DataView(tiff.buffer);
  tiff.set([0x4d, 0x4d]);
  v.setUint16(2, 42);
  v.setUint32(4, 8);
  v.setUint16(ifd0Start, 3);
  let p = ifd0Start + 2;
  v.setUint16(p, 0x010f); v.setUint16(p + 2, 2); v.setUint32(p + 4, makeB.length); v.setUint32(p + 8, makeOff);
  p += 12;
  v.setUint16(p, 0x0110); v.setUint16(p + 2, 2); v.setUint32(p + 4, modelB.length); v.setUint32(p + 8, modelOff);
  p += 12;
  v.setUint16(p, 0x8769); v.setUint16(p + 2, 4); v.setUint32(p + 4, 1); v.setUint32(p + 8, exifOff);
  p += 12;
  v.setUint32(p, 0);
  tiff.set(makeB, makeOff);
  tiff.set(modelB, modelOff);
  v.setUint16(exifOff, 1);
  p = exifOff + 2;
  v.setUint16(p, 0x927c); v.setUint16(p + 2, 7); v.setUint32(p + 4, note.length); v.setUint32(p + 8, noteOff);
  v.setUint32(p + 12, 0);
  tiff.set(note, noteOff);
  return tiff;
}

function buildMinimalExif(note) {
  const tiff = new Uint8Array(44 + note.length);
  const v = new DataView(tiff.buffer);
  tiff.set([0x4d, 0x4d]);
  v.setUint16(2, 42);
  v.setUint32(4, 8);
  v.setUint16(8, 1);
  v.setUint16(10, 0x8769);
  v.setUint16(12, 4);
  v.setUint32(14, 1);
  v.setUint32(18, 26);
  v.setUint16(26, 1);
  v.setUint16(28, 0x927c);
  v.setUint16(30, 7);
  v.setUint32(32, note.length);
  v.setUint32(36, 44);
  tiff.set(note, 44);
  return tiff;
}

function replaceMakerNoteInExif(old, note) {
  const d = new DataView(old.buffer, old.byteOffset, old.byteLength);
  const le = old[0] === 73 && old[1] === 73;
  if (!(le || (old[0] === 77 && old[1] === 77)) || d.getUint16(2, le) !== 42) throw Error('Unsupported EXIF');
  const g16 = (p) => d.getUint16(p, le);
  const g32 = (p) => d.getUint32(p, le);
  const ifd = g32(4);
  const count = g16(ifd);
  let ptr = -1;
  for (let i = 0; i < count; i++) {
    const p = ifd + 2 + i * 12;
    if (g16(p) === 0x8769) ptr = p;
  }
  if (ptr < 0) throw Error('Existing EXIF without Exif IFD is not supported');
  const ex = g32(ptr + 8);
  const cnt = g16(ex);
  const entries = [];
  for (let i = 0; i < cnt; i++) {
    const p = ex + 2 + i * 12;
    if (g16(p) !== 0x927c) entries.push(old.slice(p, p + 12));
  }
  const offset = old.length;
  const ifdLen = 2 + (entries.length + 1) * 12 + 4;
  const tiff = new Uint8Array(offset + ifdLen + note.length);
  tiff.set(old);
  const v = new DataView(tiff.buffer);
  v.setUint32(ptr + 8, offset, le);
  v.setUint16(offset, entries.length + 1, le);
  entries.forEach((e, i) => tiff.set(e, offset + 2 + i * 12));
  const p = offset + 2 + entries.length * 12;
  v.setUint16(p, 0x927c, le);
  v.setUint16(p + 2, 7, le);
  v.setUint32(p + 4, note.length, le);
  v.setUint32(p + 8, offset + ifdLen, le);
  v.setUint32(p + 12, g32(ex + 2 + cnt * 12), le);
  tiff.set(note, offset + ifdLen);
  return tiff;
}

export function insertAppleMakerNote(input, uuid, options = {}) {
  const src = input instanceof Uint8Array ? Uint8Array.from(input) : new Uint8Array(input);
  if (src[0] !== 255 || src[1] !== 216) throw Error('Invalid JPEG');
  const legacy = options.legacy === true;
  const note = buildAppleMakerNote(uuid, {includeVersion: !legacy});
  let pos = 2;
  let exif = null;
  let insert = 2;
  while (pos + 4 <= src.length && src[pos] === 255) {
    const marker = src[pos + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const len = (src[pos + 2] << 8) | src[pos + 3];
    if (len < 2 || pos + 2 + len > src.length) throw Error('Invalid JPEG segment');
    if (marker === 0xe0 && pos === 2) insert = pos + 2 + len;
    if (marker === 0xe1 && String.fromCharCode(...src.slice(pos + 4, pos + 10)) === 'Exif\0\0') {
      exif = {start: pos, end: pos + 2 + len};
      break;
    }
    pos += 2 + len;
  }
  const tiff = exif
    ? replaceMakerNoteInExif(src.slice(exif.start + 10, exif.end), note)
    : legacy
      ? buildMinimalExif(note)
      : buildExifWithCameraTags(note);
  const len = 2 + 6 + tiff.length;
  if (len > 65535) throw Error('EXIF segment too large');
  const segment = new Uint8Array(len + 2);
  segment.set([255, 225, len >> 8, len & 255]);
  segment.set(ascii('Exif\0\0'), 4);
  segment.set(tiff, 10);
  const start = exif?.start ?? insert;
  const end = exif?.end ?? insert;
  const out = new Uint8Array(src.length - (end - start) + segment.length);
  out.set(src.subarray(0, start));
  out.set(segment, start);
  out.set(src.subarray(end), start + segment.length);
  return out;
}
