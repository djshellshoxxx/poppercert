// bytes.js - hex / byte helpers shared by every module. No dependencies.
// Licence: MIT.

/** Error thrown for malformed hex or byte input. */
export class BytesError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BytesError';
  }
}

const HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const HEXCHARS = '0123456789abcdef';

/** True if `s` is a 0x-prefixed, even-length hex string. */
export function isHex(s) {
  return typeof s === 'string' && HEX_RE.test(s);
}

/** True if `s` is a 0x-prefixed hex string of exactly `n` bytes. */
export function isHexN(s, n) {
  return isHex(s) && s.length === 2 + 2 * n;
}

/** Decode a 0x hex string. `maxBytes` bounds allocation for untrusted input. */
export function hexToBytes(hex, maxBytes = 1 << 20) {
  if (!isHex(hex)) throw new BytesError('invalid hex string');
  const n = (hex.length - 2) / 2;
  if (n > maxBytes) throw new BytesError('hex input too large');
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = parseInt(hex.slice(2 + 2 * i, 4 + 2 * i), 16);
  }
  return out;
}

/** Encode bytes as lower-case 0x hex. */
export function bytesToHex(bytes) {
  let s = '0x';
  for (let i = 0; i < bytes.length; i++) {
    s += HEXCHARS[bytes[i] >> 4] + HEXCHARS[bytes[i] & 15];
  }
  return s;
}

/** UTF-8 encode a string. */
export function utf8ToBytes(str) {
  return new TextEncoder().encode(str);
}

/** Lenient UTF-8 decode (invalid sequences become U+FFFD). */
export function bytesToUtf8(bytes) {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/** Concatenate byte arrays. */
export function concatBytes(...parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Big-endian bytes of a non-negative BigInt, left-padded to `size` bytes. */
export function bigintToBytes(v, size) {
  if (typeof v !== 'bigint' || v < 0n) throw new BytesError('expected non-negative bigint');
  const out = new Uint8Array(size);
  let x = v;
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  if (x !== 0n) throw new BytesError('value does not fit in ' + size + ' bytes');
  return out;
}

/** Big-endian bytes to BigInt. */
export function bytesToBigint(bytes) {
  let x = 0n;
  for (let i = 0; i < bytes.length; i++) x = (x << 8n) | BigInt(bytes[i]);
  return x;
}

/** Lower-case a hex string (no validation). */
export function lower(hex) {
  return String(hex).toLowerCase();
}
