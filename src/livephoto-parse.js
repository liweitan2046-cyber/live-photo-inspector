// Pure parsers for Live Photo / Motion Photo files. No DOM: runs in Node and browsers.
import { parseBoxes } from './iso-bmff.js';

const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function asBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data);
}

function isFtyp(bytes, offset) {
  return offset + 8 <= bytes.length &&
    bytes[offset + 4] === 0x66 && bytes[offset + 5] === 0x74 &&
    bytes[offset + 6] === 0x79 && bytes[offset + 7] === 0x70;
}

function isJpeg(bytes) {
  return bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

// Walk JPEG header segments (up to SOS). Yields {marker, start, end, payloadStart}.
function jpegSegments(bytes) {
  const segments = [];
  if (!isJpeg(bytes)) return segments;
  let pos = 2;
  while (pos + 4 <= bytes.length && bytes[pos] === 0xff) {
    const marker = bytes[pos + 1];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0xff) { pos++; continue; }
    if (marker >= 0xd0 && marker <= 0xd7) { pos += 2; continue; }
    const len = (bytes[pos + 2] << 8) | bytes[pos + 3];
    if (len < 2 || pos + 2 + len > bytes.length) break;
    segments.push({ marker, start: pos, end: pos + 2 + len, payloadStart: pos + 4 });
    pos += 2 + len;
  }
  return segments;
}

export function extractJpegXmp(input) {
  const bytes = asBytes(input);
  if (!isJpeg(bytes)) return null;
  const header = new TextEncoder().encode(XMP_HEADER + '\0');
  for (const seg of jpegSegments(bytes)) {
    if (seg.marker !== 0xe1) continue;
    const payload = bytes.subarray(seg.payloadStart, seg.end);
    if (payload.length < header.length) continue;
    let match = true;
    for (let i = 0; i < header.length; i++) {
      if (payload[i] !== header[i]) { match = false; break; }
    }
    if (match) return new TextDecoder('utf-8').decode(payload.subarray(header.length));
  }
  return null;
}

// Remove XMP APP1 segments (used before re-injecting MakerNote into a Motion Photo still).
export function stripXmp(input) {
  const bytes = asBytes(input);
  if (!isJpeg(bytes)) return Uint8Array.from(bytes);
  const header = new TextEncoder().encode(XMP_HEADER + '\0');
  const drop = new Set();
  for (const seg of jpegSegments(bytes)) {
    if (seg.marker !== 0xe1) continue;
    const payload = bytes.subarray(seg.payloadStart, seg.end);
    if (payload.length >= header.length && header.every((b, i) => payload[i] === b)) {
      drop.add(seg.start);
    }
  }
  if (!drop.size) return Uint8Array.from(bytes);
  const parts = [];
  let cursor = 0;
  for (const seg of jpegSegments(bytes)) {
    if (!drop.has(seg.start)) continue;
    parts.push(bytes.subarray(cursor, seg.start));
    cursor = seg.end;
  }
  parts.push(bytes.subarray(cursor));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

function xmpAttr(xmp, names) {
  for (const name of names) {
    const attr = new RegExp(name.replace(/[:]/g, '\\:') + '\\s*=\\s*"([^"]*)"').exec(xmp);
    if (attr) return attr[1];
    const elem = new RegExp('<' + name.replace(/[:]/g, '\\:') + '>([^<]*)</').exec(xmp);
    if (elem) return elem[1].trim();
  }
  return null;
}

function parseXmpItems(xmp) {
  const items = [];
  if (!xmp) return items;
  const attrOf = (tag, names) => {
    for (const name of names) {
      const m = new RegExp(name.replace(/[:]/g, '\\:') + '\\s*=\\s*"([^"]*)"').exec(tag);
      if (m) return m[1];
    }
    return null;
  };
  const itemTags = xmp.match(/<Container:Item\b[^>]*>/g) || [];
  for (const tag of itemTags) {
    items.push({
      semantic: attrOf(tag, ['Item:Semantic', 'Semantic']),
      mime: attrOf(tag, ['Item:Mime', 'Mime']),
      length: Number(attrOf(tag, ['Item:Length', 'Length']) ?? 0) || 0,
      padding: Number(attrOf(tag, ['Item:Padding', 'Padding']) ?? 0) || 0,
    });
  }
  if (!items.length) {
    // Element form: <rdf:li><Container:Item><Item:Semantic>Primary</Item:Semantic>...
    const blocks = xmp.match(/<Container:Item>[\s\S]*?<\/Container:Item>/g) || [];
    for (const block of blocks) {
      const child = (name) => {
        const m = new RegExp('<Item:' + name + '>([^<]*)</Item:' + name + '>').exec(block);
        return m ? m[1].trim() : null;
      };
      items.push({
        semantic: child('Semantic'),
        mime: child('Mime'),
        length: Number(child('Length') ?? 0) || 0,
        padding: Number(child('Padding') ?? 0) || 0,
      });
    }
  }
  return items;
}

export function parseMotionPhoto(input) {
  const bytes = asBytes(input);
  if (!isJpeg(bytes)) throw new Error('Not a Motion Photo JPEG.');
  const xmpText = extractJpegXmp(bytes);
  const motionRaw = xmpText ? xmpAttr(xmpText, ['GCamera:MotionPhoto', 'MotionPhoto']) : null;
  const tsRaw = xmpText ? xmpAttr(xmpText, [
    'GCamera:MotionPhotoPresentationTimestampUs',
    'GCamera:MicroVideoPresentationTimestampUs',
    'MotionPhotoPresentationTimestampUs',
  ]) : null;
  const offsetRaw = xmpText ? xmpAttr(xmpText, ['GCamera:MicroVideoOffset', 'MicroVideoOffset']) : null;
  const microVideoOffset = offsetRaw == null ? null : Number(offsetRaw);
  const items = parseXmpItems(xmpText);

  let jpegEnd = -1;
  if (Number.isInteger(microVideoOffset) && microVideoOffset > 0) {
    const candidate = bytes.length - microVideoOffset;
    if (candidate >= 4 && bytes[candidate - 2] === 0xff && bytes[candidate - 1] === 0xd9 &&
        isFtyp(bytes, candidate)) {
      jpegEnd = candidate;
    }
  }
  if (jpegEnd < 0) {
    for (let i = 2; i < bytes.length - 1; i++) {
      if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
        const next = i + 2;
        if (next === bytes.length || isFtyp(bytes, next)) { jpegEnd = next; break; }
      }
    }
  }
  if (jpegEnd < 0) throw new Error('Could not find the JPEG end marker.');
  const video = bytes.slice(jpegEnd);
  const videoLength = video.length;
  const motionItem = items.find((item) => item.semantic === 'MotionPhoto');
  const offsetsValid = videoLength > 0 && isFtyp(bytes, jpegEnd) &&
    jpegEnd + videoLength === bytes.length &&
    (!motionItem || motionItem.length === videoLength) &&
    (microVideoOffset == null || microVideoOffset === videoLength);
  return {
    jpeg: bytes.slice(0, jpegEnd),
    video,
    videoLength,
    jpegEnd,
    xmp: {
      motionPhoto: motionRaw === '1' || motionRaw === 'true',
      presentationTimestampUs: tsRaw == null ? null : Number(tsRaw),
      microVideoOffset: Number.isFinite(microVideoOffset) ? microVideoOffset : null,
      items,
    },
    offsetsValid,
  };
}

// ---- Apple AssetIdentifier (EXIF MakerNote tag 0x0011) ----

function parseAppleMakerNote(note) {
  // "Apple iOS\0" + u16 version + byte order ("MM"/"II") + IFD; offsets relative to note start.
  if (note.length < 16) return null;
  const magic = String.fromCharCode(...note.subarray(0, 9));
  if (magic !== 'Apple iOS') return null;
  const little = note[12] === 0x49 && note[13] === 0x49;
  const view = new DataView(note.buffer, note.byteOffset, note.byteLength);
  const count = view.getUint16(14, little);
  for (let i = 0; i < count; i++) {
    const pos = 16 + i * 12;
    if (pos + 12 > note.length) break;
    if (view.getUint16(pos, little) !== 0x0011) continue;
    const type = view.getUint16(pos + 2, little);
    const num = view.getUint32(pos + 4, little);
    if (type !== 2 || num === 0) continue;
    const start = num <= 4 ? pos + 8 : view.getUint32(pos + 8, little);
    if (start + num > note.length) continue;
    const text = new TextDecoder('utf-8').decode(note.subarray(start, start + num)).replace(/\0.*$/, '').trim();
    const m = UUID_RE.exec(text);
    if (m) return m[0].toUpperCase();
  }
  return null;
}

function readExifMakerNote(bytes) {
  for (const seg of jpegSegments(bytes)) {
    if (seg.marker !== 0xe1) continue;
    const head = String.fromCharCode(...bytes.subarray(seg.payloadStart, seg.payloadStart + 6));
    if (head !== 'Exif\0\0') continue;
    const tiff = bytes.subarray(seg.payloadStart + 6, seg.end);
    if (tiff.length < 8) return null;
    const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
    const little = tiff[0] === 0x49 && tiff[1] === 0x49;
    if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return null;
    if (view.getUint16(2, little) !== 42) return null;
    const readIfd = (offset) => {
      const entries = [];
      if (offset + 2 > tiff.length) return entries;
      const count = view.getUint16(offset, little);
      for (let i = 0; i < count; i++) {
        const pos = offset + 2 + i * 12;
        if (pos + 12 > tiff.length) break;
        entries.push({
          tag: view.getUint16(pos, little),
          type: view.getUint16(pos + 2, little),
          count: view.getUint32(pos + 4, little),
          valuePos: pos + 8,
          value: view.getUint32(pos + 8, little),
        });
      }
      return entries;
    };
    const ifd0 = readIfd(view.getUint32(4, little));
    const exifPtr = ifd0.find((e) => e.tag === 0x8769);
    if (!exifPtr) return null;
    const exif = readIfd(exifPtr.value);
    const noteEntry = exif.find((e) => e.tag === 0x927c);
    if (!noteEntry) return null;
    const start = noteEntry.count <= 4 ? noteEntry.valuePos : noteEntry.value;
    if (start + noteEntry.count > tiff.length) return null;
    return tiff.subarray(start, start + noteEntry.count);
  }
  return null;
}

export function readAssetIdentifier(input) {
  const bytes = asBytes(input);
  if (!isJpeg(bytes)) return null;
  try {
    const note = readExifMakerNote(bytes);
    if (note) {
      const uuid = parseAppleMakerNote(note);
      if (uuid) return uuid;
    }
  } catch { /* fall through to the scan fallback */ }
  // Fallback: UUID appearing shortly after an "Apple iOS" MakerNote header.
  const text = new TextDecoder('latin1').decode(bytes);
  const at = text.indexOf('Apple iOS');
  if (at >= 0) {
    const m = UUID_RE.exec(text.slice(at, at + 512));
    if (m) return m[0].toUpperCase();
  }
  return null;
}

// ---- MOV / MP4 inspection ----

function boxChildren(bytes, box, skip = 0) {
  try {
    return parseBoxes(bytes, box.start + box.header + skip, box.end);
  } catch {
    return [];
  }
}

function parseMetaKeys(bytes, meta) {
  // QuickTime meta has no version/flags; ISO meta has 4. Try both.
  for (const skip of [0, 4]) {
    const children = boxChildren(bytes, meta, skip);
    const keys = children.find((c) => c.type === 'keys');
    if (!keys) continue;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const names = [];
    let pos = keys.start + keys.header + 4; // version/flags
    if (pos + 4 > keys.end) continue;
    const count = view.getUint32(pos);
    pos += 4;
    for (let i = 0; i < count && pos + 8 <= keys.end; i++) {
      const size = view.getUint32(pos);
      if (size < 8 || pos + size > keys.end) break;
      names.push(new TextDecoder('utf-8').decode(bytes.subarray(pos + 8, pos + size)));
      pos += size;
    }
    const ilst = children.find((c) => c.type === 'ilst');
    const values = {};
    if (ilst) {
      for (const item of boxChildren(bytes, ilst)) {
        const index = view.getUint32(item.start + 4);
        const data = boxChildren(bytes, item).find((c) => c.type === 'data');
        if (!data) continue;
        const valueStart = data.start + data.header + 8; // type + locale
        values[index] = new TextDecoder('utf-8').decode(bytes.subarray(valueStart, data.end)).replace(/\0.*$/, '');
      }
    }
    return { names, values };
  }
  return { names: [], values: {} };
}

function mebxHasStillImageTime(bytes, mebx) {
  // mebx payload: 6 reserved bytes + u16 key count, then a keys box.
  for (const skip of [8, 0]) {
    const children = boxChildren(bytes, mebx, skip);
    const keys = children.find((c) => c.type === 'keys');
    if (!keys) continue;
    for (const entry of boxChildren(bytes, keys)) {
      const keyd = boxChildren(bytes, entry).find((c) => c.type === 'keyd');
      if (!keyd) continue;
      const name = new TextDecoder('utf-8').decode(
        bytes.subarray(keyd.start + keyd.header + 4, keyd.end));
      if (name === 'com.apple.quicktime.still-image-time') return true;
    }
  }
  return false;
}

export function inspectMov(input) {
  const bytes = asBytes(input);
  const result = {
    hasContentIdentifier: false,
    contentIdentifier: null,
    hasStillImageTime: false,
    durationSeconds: 0,
    timescale: 0,
  };
  let top = [];
  try { top = parseBoxes(bytes); } catch { return result; }
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) return result;
  const moovChildren = boxChildren(bytes, moov);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mvhd = moovChildren.find((b) => b.type === 'mvhd');
  if (mvhd) {
    const version = bytes[mvhd.start + mvhd.header];
    const scale = view.getUint32(mvhd.start + mvhd.header + (version ? 20 : 12));
    const duration = version
      ? Number(view.getBigUint64(mvhd.start + mvhd.header + 24))
      : view.getUint32(mvhd.start + mvhd.header + 16);
    result.timescale = scale;
    result.durationSeconds = scale > 0 ? duration / scale : 0;
  }
  const visit = (box, depth) => {
    if (depth > 8) return;
    if (box.type === 'meta') {
      const { names, values } = parseMetaKeys(bytes, box);
      const idx = names.indexOf('com.apple.quicktime.content.identifier');
      if (idx >= 0) {
        result.hasContentIdentifier = true;
        const value = values[idx + 1];
        if (value) result.contentIdentifier = value.trim();
      }
    }
    if (box.type === 'mebx' && mebxHasStillImageTime(bytes, box)) {
      result.hasStillImageTime = true;
    }
    const containers = ['moov', 'trak', 'mdia', 'minf', 'stbl', 'udta', 'edts', 'tref'];
    if (containers.includes(box.type)) {
      for (const child of boxChildren(bytes, box)) visit(child, depth + 1);
    } else if (box.type === 'meta') {
      for (const child of boxChildren(bytes, box)) visit(child, depth + 1);
      for (const child of boxChildren(bytes, box, 4)) visit(child, depth + 1);
    } else if (box.type === 'stsd') {
      // Full box + entry_count, then sample entries such as mebx.
      for (const child of boxChildren(bytes, box, 8)) visit(child, depth + 1);
    }
  };
  visit(moov, 0);
  if (!result.hasStillImageTime) {
    // Byte-scan fallback for containers our walker could not descend into.
    const text = new TextDecoder('latin1').decode(bytes);
    if (text.includes('com.apple.quicktime.still-image-time')) result.hasStillImageTime = true;
    if (!result.hasContentIdentifier && text.includes('com.apple.quicktime.content.identifier')) {
      result.hasContentIdentifier = true;
      const at = text.indexOf('com.apple.quicktime.content.identifier');
      const m = UUID_RE.exec(text.slice(at, at + 1024));
      if (m) result.contentIdentifier = m[0].toUpperCase();
    }
  }
  if (result.contentIdentifier) {
    const m = UUID_RE.exec(result.contentIdentifier);
    if (m) result.contentIdentifier = m[0].toUpperCase();
  }
  return result;
}

// ---- Packages, kinds, GIF, health ----

export function parseLivePhotoPackage(entries) {
  const usable = (entries || []).filter((e) => {
    const name = String(e.name || '');
    return !name.startsWith('__MACOSX/') && !/(^|\/)\._/.test(name);
  });
  const byExt = (exts) => usable.find((e) => exts.some((ext) => e.name.toLowerCase().endsWith(ext)));
  const stillEntry = byExt(['.jpg', '.jpeg', '.heic', '.heif', '.png']);
  const videoEntry = byExt(['.mov', '.mp4', '.m4v']);
  const metaEntry = usable.find((e) => e.name.toLowerCase().endsWith('.plist'));
  return {
    still: stillEntry ? { name: stillEntry.name, data: asBytes(stillEntry.data) } : null,
    video: videoEntry ? { name: videoEntry.name, data: asBytes(videoEntry.data) } : null,
    metadata: metaEntry ? new TextDecoder('utf-8').decode(asBytes(metaEntry.data)) : null,
  };
}

export function detectKind(name, input) {
  const bytes = input ? asBytes(input) : new Uint8Array(0);
  const lower = String(name || '').toLowerCase();
  const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b &&
    bytes[2] === 0x03 && bytes[3] === 0x04;
  if (isZip) return lower.endsWith('.livp') ? 'livp' : 'pvt-zip';
  if (bytes.length >= 6 && String.fromCharCode(...bytes.subarray(0, 4)) === 'GIF8') return 'gif';
  if (isJpeg(bytes)) {
    const xmp = extractJpegXmp(bytes);
    if (xmp && (/MotionPhoto\s*=\s*"1"/.test(xmp) || /MicroVideoOffset/.test(xmp))) return 'motion-photo';
    try {
      const parsed = parseMotionPhoto(bytes);
      if (parsed.videoLength > 0) return 'motion-photo';
    } catch { /* plain JPEG */ }
    return 'jpeg';
  }
  if (isFtyp(bytes, 0)) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    if (brand.startsWith('qt') || lower.endsWith('.mov')) return 'mov';
    return 'mp4';
  }
  if (lower.endsWith('.livp')) return 'livp';
  if (lower.endsWith('.pvt.zip') || lower.endsWith('.pvt') || lower.endsWith('.zip')) return 'pvt-zip';
  if (/\.mp\.(jpg|jpeg)$/.test(lower)) return 'motion-photo';
  if (lower.endsWith('.gif')) return 'gif';
  if (lower.endsWith('.mov')) return 'mov';
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'mp4';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'jpeg';
  return 'unknown';
}

export function gifDurationSeconds(input) {
  const bytes = asBytes(input);
  if (bytes.length < 13 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'GIF8') return 0;
  let pos = 6;
  const packed = bytes[pos + 4];
  pos += 7;
  if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1));
  const skipSubBlocks = () => {
    while (pos < bytes.length) {
      const size = bytes[pos++];
      if (size === 0) break;
      pos += size;
    }
  };
  let delayCs = 0;
  let totalCs = 0;
  let frames = 0;
  while (pos < bytes.length) {
    const marker = bytes[pos++];
    if (marker === 0x3b) break;
    if (marker === 0x21) {
      const label = bytes[pos++];
      if (label === 0xf9) {
        const size = bytes[pos++];
        delayCs = size >= 3 ? bytes[pos + 1] | (bytes[pos + 2] << 8) : 0;
        pos += size;
        if (pos < bytes.length && bytes[pos] === 0) pos++;
      } else {
        skipSubBlocks();
      }
    } else if (marker === 0x2c) {
      if (pos + 9 > bytes.length) break;
      const imgPacked = bytes[pos + 8];
      pos += 9;
      if (imgPacked & 0x80) pos += 3 * (1 << ((imgPacked & 0x07) + 1));
      pos++; // LZW minimum code size
      skipSubBlocks();
      frames++;
      // Browsers clamp 0-1cs delays to 100ms; mirror that for duration estimates.
      totalCs += delayCs <= 1 ? 10 : delayCs;
      delayCs = 0;
    } else {
      break;
    }
  }
  return frames ? totalCs / 100 : 0;
}

export function healthCheck({ still = null, video = null, motion = null } = {}) {
  const checks = [];
  let motionParsed = null;
  if (motion) {
    try { motionParsed = parseMotionPhoto(asBytes(motion)); } catch { motionParsed = null; }
  }
  const stillBytes = still ? asBytes(still) : (motionParsed ? motionParsed.jpeg : null);
  const videoBytes = video ? asBytes(video) : (motionParsed ? motionParsed.video : null);
  const uuid = stillBytes ? readAssetIdentifier(stillBytes) : null;
  const movInfo = videoBytes && videoBytes.length ? inspectMov(videoBytes) : null;

  let assetOk = Boolean(uuid);
  let assetDetail = uuid
    ? 'AssetIdentifier ' + uuid + ' found in the still image MakerNote.'
    : 'No Apple AssetIdentifier found in the still image MakerNote.';
  if (uuid && movInfo?.contentIdentifier && movInfo.contentIdentifier !== uuid) {
    assetOk = false;
    assetDetail = 'AssetIdentifier ' + uuid + ' does not match the video content identifier ' +
      movInfo.contentIdentifier + '.';
  } else if (uuid && movInfo?.contentIdentifier) {
    assetDetail += ' It matches the video content identifier.';
  }
  checks.push({ id: 'asset-identifier', ok: assetOk, detail: assetDetail });

  checks.push({
    id: 'still-image-time',
    ok: Boolean(movInfo?.hasStillImageTime),
    detail: movInfo?.hasStillImageTime
      ? 'The video carries a still-image-time metadata track.'
      : 'No still-image-time metadata track found in the video.',
  });

  const xmpText = stillBytes ? extractJpegXmp(stillBytes) : null;
  const motionOk = Boolean(motionParsed?.xmp.motionPhoto) ||
    Boolean(xmpText && /MotionPhoto\s*=\s*"1"/.test(xmpText));
  const ts = motionParsed?.xmp.presentationTimestampUs;
  checks.push({
    id: 'motion-xmp',
    ok: motionOk,
    detail: motionOk
      ? 'Motion Photo XMP present (GCamera:MotionPhoto=1' +
        (ts != null && ts >= 0 ? ', presentationTimestampUs=' + ts : '') + ').'
      : 'No Motion Photo XMP (GCamera:MotionPhoto) found in the still image.',
  });

  if (motionParsed) {
    checks.push({
      id: 'container-offsets',
      ok: motionParsed.offsetsValid,
      detail: 'JPEG ends at byte ' + motionParsed.jpegEnd + '; appended video is ' +
        motionParsed.videoLength + ' bytes; file is ' + asBytes(motion).length + ' bytes' +
        (motionParsed.offsetsValid ? ' — offsets line up.' : ' — offsets do not line up.'),
    });
  } else if (stillBytes && videoBytes) {
    checks.push({
      id: 'container-offsets',
      ok: true,
      detail: 'Still and video are separate package files; Motion Photo container offsets do not apply.',
    });
  } else {
    checks.push({
      id: 'container-offsets',
      ok: false,
      detail: 'No Motion Photo container to check.',
    });
  }
  return checks;
}
