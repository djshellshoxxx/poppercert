// rlp.js - strict, canonical RLP (Recursive Length Prefix) encoder / decoder. Items are Uint8Array (byte strings) or
// arrays of items (lists). The input is treated as hostile and exactly one encoding per value is accepted:
//   * a single byte < 0x80 must be encoded as itself, a payload < 56 bytes must use the short form;
//   * long-form lengths must be minimal (no leading zero byte) and fit in 32 bits;
//   * no truncated and no trailing bytes, no list whose items do not fill it exactly;
//   * input size, nesting depth and number of items are capped before anything is allocated from them.
// So encodeRlp(decodeRlp(x)) equals x for every accepted x, and a hash over the bytes is a hash over the value.
// All failures throw RlpError with a stable `code`. Pure, no I/O. Licence: MIT.

import { bigintToBytes, bytesToBigint, concatBytes } from './bytes.js';

/** Typed RLP error. `code` is one of INPUT, SIZE, DEPTH, ITEMS, TRUNCATED, TRAILING, NONCANONICAL, INTEGER. */
export class RlpError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RlpError';
    this.code = code;
  }
}

/** Default limits: generous for block headers and trie nodes (the only things decoded here), tiny for an attacker. */
export const RLP_LIMITS = Object.freeze({ maxBytes: 1 << 16, maxDepth: 16, maxItems: 4096 });

/** Parse the prefix at `pos`: {list, start, end} of the payload, checked against `limit` (end of the enclosing item). */
function readPrefix(data, pos, limit) {
  const b = data[pos];
  if (b < 0x80) return { list: false, start: pos, end: pos + 1 };
  const list = b >= 0xc0;
  const short = b - (list ? 0xc0 : 0x80);
  let start = pos + 1;
  let len = short;
  if (short > 55) {
    const n = short - 55; // bytes of length
    if (n > 4) throw new RlpError('SIZE', 'length does not fit in 32 bits');
    if (n > limit - start) throw new RlpError('TRUNCATED', 'length bytes run past the end');
    if (data[start] === 0) throw new RlpError('NONCANONICAL', 'length has a leading zero byte');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + data[start + i];
    if (len < 56) throw new RlpError('NONCANONICAL', 'long form used for a short payload');
    start += n;
  }
  if (len > limit - start) throw new RlpError('TRUNCATED', 'payload runs past the end');
  if (!list && len === 1 && data[start] < 0x80) throw new RlpError('NONCANONICAL', 'single byte below 0x80 must encode itself');
  return { list, start, end: start + len };
}

function decodeAt(data, pos, limit, depth, ctx) {
  if (++ctx.items > ctx.maxItems) throw new RlpError('ITEMS', 'too many RLP items');
  const p = readPrefix(data, pos, limit);
  if (!p.list) return { item: data.slice(p.start, p.end), end: p.end };
  if (depth >= ctx.maxDepth) throw new RlpError('DEPTH', 'RLP nesting too deep');
  const item = [];
  let at = p.start;
  while (at < p.end) {
    const r = decodeAt(data, at, p.end, depth + 1, ctx);
    item.push(r.item);
    at = r.end;
  }
  return { item, end: p.end };
}

/**
 * Decode exactly one RLP item that fills `data` completely.
 * @param {Uint8Array} data
 * @param {{maxBytes?: number, maxDepth?: number, maxItems?: number}} [limits]
 * @returns {Uint8Array | Array} byte string (a copy) or list
 */
export function decodeRlp(data, limits = {}) {
  if (!(data instanceof Uint8Array)) throw new RlpError('INPUT', 'decodeRlp expects a Uint8Array');
  const lim = { ...RLP_LIMITS, ...limits };
  if (data.length === 0) throw new RlpError('TRUNCATED', 'empty input is not an RLP item');
  if (data.length > lim.maxBytes) throw new RlpError('SIZE', 'RLP input too large');
  const r = decodeAt(data, 0, data.length, 0, { items: 0, maxItems: lim.maxItems, maxDepth: lim.maxDepth });
  if (r.end !== data.length) throw new RlpError('TRAILING', 'trailing bytes after the RLP item');
  return r.item;
}

function withPrefix(base, payload) {
  const n = payload.length;
  if (n < 56) return concatBytes(Uint8Array.of(base + n), payload);
  let size = 1;
  while (n >= 256 ** size) size++;
  return concatBytes(Uint8Array.of(base + 55 + size), bigintToBytes(BigInt(n), size), payload);
}

/** Encode a Uint8Array or a (nested) array of them. The output is the unique canonical encoding. */
export function encodeRlp(item, depth = 0) {
  if (item instanceof Uint8Array) return item.length === 1 && item[0] < 0x80 ? item.slice() : withPrefix(0x80, item);
  if (!Array.isArray(item)) throw new RlpError('INPUT', 'encodeRlp expects a Uint8Array or an array');
  if (depth >= RLP_LIMITS.maxDepth) throw new RlpError('DEPTH', 'RLP nesting too deep');
  return withPrefix(0xc0, concatBytes(...item.map((x) => encodeRlp(x, depth + 1))));
}

/** Minimal big-endian bytes of a non-negative BigInt (zero is the empty string), the RLP form of an integer. */
export function uintToRlpBytes(v) {
  if (typeof v !== 'bigint' || v < 0n) throw new RlpError('INTEGER', 'expected a non-negative bigint');
  const hex = v.toString(16);
  return v === 0n ? new Uint8Array(0) : bigintToBytes(v, Math.ceil(hex.length / 2));
}

/** The integer held by a decoded byte string of at most `maxBytes`. Rejects lists and leading zero bytes. */
export function rlpBytesToUint(item, maxBytes = 32) {
  if (!(item instanceof Uint8Array)) throw new RlpError('INTEGER', 'expected an integer, found a list');
  if (item.length > maxBytes) throw new RlpError('INTEGER', 'integer is wider than ' + maxBytes + ' bytes');
  if (item.length > 0 && item[0] === 0) throw new RlpError('INTEGER', 'integer has a leading zero byte');
  return bytesToBigint(item);
}
