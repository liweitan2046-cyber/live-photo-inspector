// Writer: patch a MOV/MP4 into a Live Photo video (content.identifier +
// still-image-time metadata track). Box surgery only; media data untouched.
import {bytes, u16, u32, box, parseBoxes} from './iso-bmff.js';

const z = (n) => new Uint8Array(n);
const full = (type, ...p) => box(type, u32(0), ...p);
const str = (s) => new TextEncoder().encode(s);
const matrix = bytes(u32(0x10000), z(12), u32(0x10000), z(12), u32(0x40000000));

function pstring(s) {
  const encoded = str(s);
  if (encoded.length > 255) throw Error('Handler name too long');
  return bytes(new Uint8Array([encoded.length]), encoded);
}

function qtHdlr(handlerType, manufacturer, name) {
  return full('hdlr', u32(0), str(handlerType), str(manufacturer), z(8), pstring(name));
}

function identityTransform() {
  const values = new Uint8Array(72);
  const view = new DataView(values.buffer);
  view.setFloat64(0, 1);
  view.setFloat64(32, 1);
  view.setFloat64(64, 1);
  return values;
}

export function stillImageTimeSample(legacy = false) {
  if (legacy) return bytes(u32(9), u32(1), new Uint8Array([255]));
  return bytes(u32(9), u32(1), new Uint8Array([255]), u32(80), u32(2), identityTransform());
}

export function movieMetadataBox(uuid, {legacy = false} = {}) {
  const names = [
    'com.apple.quicktime.content.identifier',
    'com.apple.quicktime.live-photo.auto',
    'com.apple.quicktime.full-frame-rate-playback-intent',
  ];
  const vals = [
    box('data', u32(1), u32(0), str(uuid)),
    box('data', u32(22), u32(0), new Uint8Array([1])),
    box('data', u32(21), u32(0), z(7), new Uint8Array([1])),
  ];
  if (!legacy) {
    names.push('com.apple.quicktime.make', 'com.apple.quicktime.model');
    vals.push(box('data', u32(1), u32(0), str('Apple')), box('data', u32(1), u32(0), str('iPhone')));
  }
  const keys = full('keys', u32(names.length), ...names.map((name) => bytes(u32(8 + name.length), str('mdta'), str(name))));
  return box('meta', full('hdlr', u32(0), str('mdta'), z(12), z(2)), keys, box('ilst', ...vals.map((value, i) => box(i + 1, value))));
}

function stillImageTrack(id, videoId, movieScale, duration, still, sampleOffset, legacy) {
  const delay = Math.round(still * movieScale);
  const one = Math.max(1, Math.round(movieScale / 600));
  const tkhd = box('tkhd', u32(legacy ? 1 : 0x0f), u32(0), u32(0), u32(id), u32(0), u32(duration), z(8), z(8), matrix, z(8));
  const edits = delay
    ? bytes(u32(2), u32(delay), u32(0xffffffff), u32(0x10000), u32(one), u32(0), u32(0x10000))
    : bytes(u32(1), u32(one), u32(0), u32(0x10000));
  let mebx;
  let sampleSize;
  if (legacy) {
    const key = box(1, box('keyd', str('mdta'), str('com.apple.quicktime.still-image-time')), box('dtyp', u32(1), str('com.apple.metadata.datatype.int8')));
    mebx = box('mebx', z(6), u16(1), box('keys', key));
    sampleSize = 9;
  } else {
    const keyStill = box(1, box('keyd', str('mdta'), str('com.apple.quicktime.still-image-time')), box('dtyp', u32(0), u32(0x41)));
    const keyXform = box(2, box('keyd', str('mdta'), str('com.apple.quicktime.live-photo-still-image-transform')), box('dtyp', u32(0), u32(0x53)));
    mebx = box('mebx', z(6), u16(1), box('keys', keyStill, keyXform));
    sampleSize = 89;
  }
  const stbl = box('stbl',
    full('stsd', u32(1), mebx),
    full('stts', u32(1), u32(1), u32(1)),
    full('stsc', u32(1), u32(1), u32(1), u32(1)),
    full('stsz', u32(sampleSize), u32(1)),
    full('stco', u32(1), u32(sampleOffset)),
  );
  const gmin = full('gmin', u16(0x40), u16(0x8000), u16(0x8000), u16(0x8000), u16(0), u16(0));
  const minfParts = [box('gmhd', gmin)];
  if (!legacy) minfParts.push(qtHdlr('alis', 'appl', 'Core Media Data Handler'));
  minfParts.push(box('dinf', full('dref', u32(1), box('url ', u32(1)))), stbl);
  const mediaHdlr = legacy
    ? full('hdlr', u32(0), str('meta'), z(12), str('Core Media Metadata\0'))
    : qtHdlr('meta', 'appl', 'Core Media Metadata');
  return box('trak', tkhd, box('edts', full('elst', edits)), box('tref', box('cdsc', u32(videoId))), box('mdia', full('mdhd', u32(0), u32(0), u32(600), u32(1), u16(0x55c4), u16(0)), mediaHdlr, box('minf', ...minfParts)));
}

export function shiftChunkOffsets(boxBytes, moovEnd, delta) {
  const walk = (start, end) => {
    for (const child of parseBoxes(boxBytes, start, end)) {
      if (child.type === 'stco' || child.type === 'co64') {
        const view = new DataView(boxBytes.buffer, boxBytes.byteOffset, boxBytes.byteLength);
        const count = view.getUint32(child.start + child.header + 4);
        const width = child.type === 'stco' ? 4 : 8;
        for (let i = 0; i < count; i++) {
          const pos = child.start + child.header + 8 + i * width;
          let offset = width === 4 ? BigInt(view.getUint32(pos)) : view.getBigUint64(pos);
          if (offset >= BigInt(moovEnd)) {
            offset += BigInt(delta);
            if (width === 4) {
              if (offset > 0xffffffffn) throw Error('Chunk offset overflow');
              view.setUint32(pos, Number(offset));
            } else {
              view.setBigUint64(pos, offset);
            }
          }
        }
      } else if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(child.type)) {
        walk(child.start + child.header, child.end);
      }
    }
  };
  walk(0, boxBytes.length);
}

export function readMovieHeader(src, moov) {
  const children = parseBoxes(src, moov.start + moov.header, moov.end);
  const mvhd = children.find((child) => child.type === 'mvhd');
  if (!mvhd) throw Error('Missing mvhd');
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const version = src[mvhd.start + mvhd.header];
  const scale = view.getUint32(mvhd.start + mvhd.header + (version ? 20 : 12));
  const duration = version
    ? Number(view.getBigUint64(mvhd.start + mvhd.header + 24))
    : view.getUint32(mvhd.start + mvhd.header + 16);
  let maxId = 0;
  let videoId = 0;
  for (const track of children.filter((child) => child.type === 'trak')) {
    const trackChildren = parseBoxes(src, track.start + track.header, track.end);
    const tkhd = trackChildren.find((child) => child.type === 'tkhd');
    if (!tkhd) continue;
    const trackVersion = src[tkhd.start + tkhd.header];
    const id = view.getUint32(tkhd.start + tkhd.header + (trackVersion ? 20 : 12));
    maxId = Math.max(maxId, id);
    const mdia = trackChildren.find((child) => child.type === 'mdia');
    if (!mdia) continue;
    const hdlr = parseBoxes(src, mdia.start + mdia.header, mdia.end).find((child) => child.type === 'hdlr');
    if (hdlr && String.fromCharCode(...src.slice(hdlr.start + hdlr.header + 8, hdlr.start + hdlr.header + 12)) === 'vide') {
      videoId = id;
    }
  }
  return {children, scale, duration, maxId, videoId};
}

export function patchLivePhoto(input, uuid, stillTime, options = {}) {
  const src = input instanceof Uint8Array ? Uint8Array.from(input) : new Uint8Array(input);
  const legacy = !!options.legacy;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid) || !Number.isFinite(stillTime) || stillTime < 0) {
    throw Error('Invalid identifier or still time');
  }
  const top = parseBoxes(src);
  const moov = top.find((child) => child.type === 'moov');
  if (!moov) throw Error('Missing moov');
  const {children, scale, duration, maxId, videoId} = readMovieHeader(src, moov);
  if (!videoId) throw Error('Missing video track');
  if (stillTime > duration / scale + 0.01) throw Error('Still time exceeds movie duration');
  const meta = movieMetadataBox(uuid, {legacy});
  let newTrack = stillImageTrack(maxId + 1, videoId, scale, duration, stillTime, 0, legacy);
  const retained = children.filter((child) => child.type !== 'meta');
  const newSize = 8 + retained.reduce((sum, child) => sum + child.size, 0) + meta.length + newTrack.length;
  const delta = newSize - moov.size;
  const sampleOffset = src.length + delta + 8;
  if (sampleOffset > 0xffffffff) throw Error('File too large for metadata track');
  newTrack = stillImageTrack(maxId + 1, videoId, scale, duration, stillTime, sampleOffset, legacy);
  const copied = retained.map((child) => {
    const clone = src.slice(child.start, child.end);
    if (child.type === 'mvhd') new DataView(clone.buffer).setUint32(clone.length - 4, maxId + 2);
    if (child.type === 'trak') shiftChunkOffsets(clone, moov.end, delta);
    return clone;
  });
  return bytes(src.slice(0, moov.start), box('moov', ...copied, meta, newTrack), src.slice(moov.end), box('mdat', stillImageTimeSample(legacy)));
}
