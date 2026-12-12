// Minimal ISO-BMFF (MP4/MOV) box helpers: build boxes and walk box headers.
// Zero dependencies; works on Uint8Array / Buffer in Node and browsers.

/** Concatenate Uint8Arrays (strings are UTF-8 encoded). */
export function bytes(...parts) {
  const arrays = parts.map((p) => (typeof p === 'string' ? new TextEncoder().encode(p) : p));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let i = 0;
  for (const a of arrays) {
    out.set(a, i);
    i += a.length;
  }
  return out;
}

/** Big-endian unsigned 32-bit integer as 4 bytes. */
export function u32(n) {
  const a = new Uint8Array(4);
  new DataView(a.buffer).setUint32(0, Number(n) >>> 0);
  return a;
}

/** Big-endian unsigned 16-bit integer as 2 bytes. */
export function u16(n) {
  const a = new Uint8Array(2);
  new DataView(a.buffer).setUint16(0, n);
  return a;
}

/**
 * Build one box: size + type + payload.
 * `type` is a 4-character string, or a number for indexed boxes (e.g. ilst items).
 */
export function box(type, ...parts) {
  const payload = bytes(...parts);
  return bytes(u32(payload.length + 8), typeof type === 'number' ? u32(type) : type, payload);
}

/**
 * Parse the box headers in [start, end) of `input`.
 * Returns [{ type, start, size, header, end }] where `header` is 8, or 16
 * for 64-bit ("largesize") boxes. A size of 0 means "extends to end".
 * Throws on truncated/invalid headers; callers that probe untrusted files
 * should catch.
 */
export function parseBoxes(input, start = 0, end = input.byteLength) {
  const a = input instanceof Uint8Array ? input : new Uint8Array(input);
  const v = new DataView(a.buffer, a.byteOffset, a.byteLength);
  const out = [];
  for (let pos = start; pos < end;) {
    if (pos + 8 > end) throw Error('Truncated box header');
    let size = v.getUint32(pos);
    let header = 8;
    const type = String.fromCharCode(...a.slice(pos + 4, pos + 8));
    if (size === 1) {
      if (pos + 16 > end) throw Error('Truncated large box');
      const big = v.getBigUint64(pos + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('Box too large');
      size = Number(big);
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) throw Error('Invalid box ' + type);
    out.push({ type, start: pos, size, header, end: pos + size });
    pos += size;
  }
  return out;
}
