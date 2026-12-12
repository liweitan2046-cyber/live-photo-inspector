// Writer: build Android Motion Photo XMP and assemble a .MP.jpg
// (JPEG still + appended MP4), plus a minimal splitter.
const XMP_NAMESPACE = 'http://ns.adobe.com/xap/1.0/';
export const CAMERA_NS = 'http://ns.google.com/photos/1.0/camera/';
export const CONTAINER_NS = 'http://ns.google.com/photos/1.0/container/';
export const ITEM_NS = 'http://ns.google.com/photos/1.0/container/item/';
export const MOTION_PHOTO_FILENAME = /^([^\s/\\][^/\\]*MP)\.(JPG|jpg|JPEG|jpeg|HEIC|heic|AVIF|avif)$/;

function asBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data);
}

function encodeUtf8(text) {
  return new TextEncoder().encode(text);
}

export function presentationTimestampUs(coverOffsetSeconds) {
  const value = Number(coverOffsetSeconds);
  if (!Number.isFinite(value) || value < 0) return -1;
  return Math.round(value * 1_000_000);
}

export function motionPhotoFilename(date = new Date()) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const stamp = [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '_',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
    pad(date.getMilliseconds(), 3),
  ].join('');
  return `PXL_${stamp}.MP.jpg`;
}

export function buildMotionPhotoXmp({videoLength, presentationTimestampUs: timestamp = -1} = {}) {
  const length = Number(videoLength);
  if (!Number.isInteger(length) || length <= 0) throw new Error('Motion Photo video length must be a positive integer.');
  const ts = Number.isFinite(Number(timestamp)) ? Math.trunc(Number(timestamp)) : -1;
  return `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>\n` +
    `<x:xmpmeta xmlns:x="adobe:ns:meta/">\n` +
    ` <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n` +
    `  <rdf:Description rdf:about=""\n` +
    `    xmlns:GCamera="${CAMERA_NS}"\n` +
    `    xmlns:Container="${CONTAINER_NS}"\n` +
    `    xmlns:Item="${ITEM_NS}"\n` +
    `    GCamera:MotionPhoto="1"\n` +
    `    GCamera:MotionPhotoVersion="1"\n` +
    `    GCamera:MotionPhotoPresentationTimestampUs="${ts}"\n` +
    `    GCamera:MicroVideo="1"\n` +
    `    GCamera:MicroVideoVersion="1"\n` +
    `    GCamera:MicroVideoOffset="${length}"\n` +
    `    GCamera:MicroVideoPresentationTimestampUs="${ts}">\n` +
    `   <Container:Directory>\n` +
    `    <rdf:Seq>\n` +
    `     <rdf:li rdf:parseType="Resource">\n` +
    `      <Container:Item Item:Semantic="Primary" Item:Mime="image/jpeg" Item:Length="0" Item:Padding="0"/>\n` +
    `     </rdf:li>\n` +
    `     <rdf:li rdf:parseType="Resource">\n` +
    `      <Container:Item Item:Semantic="MotionPhoto" Item:Mime="video/mp4" Item:Length="${length}" Item:Padding="0"/>\n` +
    `     </rdf:li>\n` +
    `    </rdf:Seq>\n` +
    `   </Container:Directory>\n` +
    `  </rdf:Description>\n` +
    ` </rdf:RDF>\n` +
    `</x:xmpmeta>\n` +
    `<?xpacket end="w"?>`;
}

export function jpegApp1InsertOffset(jpeg) {
  const bytes = asBytes(jpeg);
  if (bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) throw new Error('Not a JPEG file.');
  let offset = 2;
  while (offset + 3 < bytes.length && bytes[offset] === 0xFF) {
    const marker = bytes[offset + 1];
    if (marker === 0xDA || marker === 0xD9) break;
    if (marker === 0xFF) {
      offset++;
      continue;
    }
    if ((marker >= 0xE0 && marker <= 0xEF) || marker === 0xFE) {
      const size = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (size < 2 || offset + 2 + size > bytes.length) throw new Error('Truncated JPEG segment.');
      offset += 2 + size;
      continue;
    }
    break;
  }
  return offset;
}

export function insertXmpApp1(jpeg, xmpXml) {
  const bytes = asBytes(jpeg);
  const header = encodeUtf8(`${XMP_NAMESPACE}\0`);
  const xmp = encodeUtf8(xmpXml);
  const payload = header.length + xmp.length;
  if (payload + 2 > 65535) throw new Error('XMP packet is too large for a JPEG APP1 segment.');
  const segment = new Uint8Array(4 + payload);
  segment[0] = 0xFF;
  segment[1] = 0xE1;
  const length = payload + 2;
  segment[2] = (length >> 8) & 0xFF;
  segment[3] = length & 0xFF;
  segment.set(header, 4);
  segment.set(xmp, 4 + header.length);
  const insertAt = jpegApp1InsertOffset(bytes);
  const out = new Uint8Array(bytes.length + segment.length);
  out.set(bytes.subarray(0, insertAt), 0);
  out.set(segment, insertAt);
  out.set(bytes.subarray(insertAt), insertAt + segment.length);
  return out;
}

export function createMotionPhotoJpeg(jpeg, mp4, options = {}) {
  const photo = asBytes(jpeg);
  const video = asBytes(mp4);
  if (photo.length < 4 || photo[0] !== 0xFF || photo[1] !== 0xD8) throw new Error('Cover image must be a JPEG.');
  if (photo[photo.length - 2] !== 0xFF || photo[photo.length - 1] !== 0xD9) throw new Error('JPEG cover must end with an EOI marker.');
  if (video.length < 8) throw new Error('Motion Photo video is too short.');
  const timestamp = options.presentationTimestampUs ?? -1;
  const withXmp = insertXmpApp1(photo, buildMotionPhotoXmp({
    videoLength: video.length,
    presentationTimestampUs: timestamp,
  }));
  if (withXmp[withXmp.length - 2] !== 0xFF || withXmp[withXmp.length - 1] !== 0xD9) {
    throw new Error('XMP insertion must leave the JPEG EOI at the end of the still image.');
  }
  const out = new Uint8Array(withXmp.length + video.length);
  out.set(withXmp, 0);
  out.set(video, withXmp.length);
  return out;
}

export function inspectMotionPhoto(file) {
  const bytes = asBytes(file);
  const eoi = bytes.lastIndexOf(0xFF);
  // Find the JPEG EOI that sits immediately before the appended MP4: scan from the start
  // for SOI, then find the last FFD9 that is followed by an ftyp box or end.
  if (bytes[0] !== 0xFF || bytes[1] !== 0xD8) throw new Error('Not a Motion Photo JPEG.');
  let jpegEnd = -1;
  for (let i = 2; i < bytes.length - 1; i++) {
    if (bytes[i] === 0xFF && bytes[i + 1] === 0xD9) {
      const next = i + 2;
      if (next === bytes.length || isFtyp(bytes, next)) {
        jpegEnd = next;
        break;
      }
    }
    // Skip stuffed FF in entropy? We only look for FFD9 followed by ftyp or EOF.
    // After SOS, FFD9 in scan data is possible but rare; require following ftyp.
  }
  if (jpegEnd < 0) throw new Error('Could not find the JPEG EOI before the appended video.');
  const video = bytes.subarray(jpegEnd);
  return {jpeg: bytes.subarray(0, jpegEnd), video, videoLength: video.length, jpegEnd};
}

function isFtyp(bytes, offset) {
  return offset + 8 <= bytes.length &&
    String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]) === 'ftyp';
}
