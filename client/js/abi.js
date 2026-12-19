// abi.js - generic Solidity ABI encoder / decoder driven by ABI JSON. No per-function code.
// Supports uint/int (8..256), address, bool, bytes1..32, bytes, string, enums (as uint8), static and dynamic
// tuples, and fixed / dynamic arrays, nested arbitrarily. Decoding treats the input as hostile:
//   * every offset and length is bounds-checked before use and must fit in 32 bits;
//   * no allocation is ever sized from an untrusted length without comparing it to the bytes available;
//   * a work budget bounds total decoded values and copied bytes (defeats aliased-offset amplification);
//   * non-canonical words (dirty high bits, bool > 1, ...) are rejected.
// All failures throw AbiError with a stable `code`. Licence: MIT.

import { isHex, isHexN, hexToBytes, bytesToHex, utf8ToBytes, bytesToUtf8, concatBytes, bigintToBytes, bytesToBigint } from './bytes.js';
import { keccak256 } from './keccak.js';
import { sanitizeLine } from './format.js';

/** Typed ABI error. `code` is one of TYPE, ENCODE, TRUNCATED, OFFSET, LENGTH, DIRTY, BUDGET, DEPTH, SIZE. */
export class AbiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AbiError';
    this.code = code;
  }
}

const MAX_DEPTH = 16;
const MAX_VALUES = 50_000; // decoded values per decode() call
const MAX_FIXED_ARRAY = 1 << 16;
const WORD = 32;

/* ------------------------------------------------------------------ type model */

/** Parse an ABI parameter ({type, components?, name?}) into an internal type node. */
export function parseType(p, depth = 0) {
  if (!p || typeof p.type !== 'string') throw new AbiError('TYPE', 'bad ABI parameter');
  if (depth > MAX_DEPTH) throw new AbiError('DEPTH', 'type nesting too deep');
  const t = p.type;
  const arr = /^(.*)\[(\d*)\]$/.exec(t);
  if (arr) {
    const len = arr[2] === '' ? null : Number(arr[2]);
    if (len !== null && (!Number.isSafeInteger(len) || len < 1 || len > MAX_FIXED_ARRAY)) throw new AbiError('TYPE', 'bad array length');
    return { kind: 'array', elem: parseType({ ...p, type: arr[1] }, depth + 1), len };
  }
  if (t === 'tuple') {
    if (!Array.isArray(p.components) || p.components.length === 0) throw new AbiError('TYPE', 'tuple without components');
    const comps = p.components.map((c) => parseType(c, depth + 1));
    const names = p.components.map((c) => (typeof c.name === 'string' ? c.name : ''));
    if (names.some((n) => n === '__proto__' || n === 'constructor' || n === 'prototype')) {
      throw new AbiError('TYPE', 'forbidden tuple field name');
    }
    const named = names.every((n) => n !== '') && new Set(names).size === names.length;
    return { kind: 'tuple', comps, names, named };
  }
  let m = /^(u?int)(\d*)$/.exec(t);
  if (m) {
    const bits = m[2] === '' ? 256 : Number(m[2]);
    if (bits < 8 || bits > 256 || bits % 8 !== 0) throw new AbiError('TYPE', 'bad integer width: ' + t);
    return { kind: m[1], bits };
  }
  if (t === 'address' || t === 'bool' || t === 'string' || t === 'bytes') return { kind: t };
  m = /^bytes(\d+)$/.exec(t);
  if (m) {
    const n = Number(m[1]);
    if (n < 1 || n > 32) throw new AbiError('TYPE', 'bad bytesN: ' + t);
    return { kind: 'bytesN', n };
  }
  throw new AbiError('TYPE', 'unsupported type: ' + t);
}

export function isDynamic(t) {
  switch (t.kind) {
    case 'string':
    case 'bytes':
      return true;
    case 'array':
      return t.len === null || isDynamic(t.elem);
    case 'tuple':
      return t.comps.some(isDynamic);
    default:
      return false;
  }
}

/** Bytes this type occupies in the head of its enclosing frame (32 for dynamic types: the offset word). */
export function headSize(t) {
  if (isDynamic(t)) return WORD;
  if (t.kind === 'array') return t.len * headSize(t.elem);
  if (t.kind === 'tuple') return t.comps.reduce((a, c) => a + headSize(c), 0);
  return WORD;
}

/** Canonical type string used in signatures, e.g. "(address,uint256)[]". */
export function typeSignature(p) {
  if (typeof p.type === 'string' && p.type.startsWith('tuple')) {
    if (!Array.isArray(p.components)) throw new AbiError('TYPE', 'tuple without components');
    return '(' + p.components.map(typeSignature).join(',') + ')' + p.type.slice('tuple'.length);
  }
  return p.type;
}

/** "name(type,type)" for a function / event / error ABI item. */
export function signature(item) {
  return item.name + '(' + (item.inputs || []).map(typeSignature).join(',') + ')';
}

/** 4-byte selector as 0x hex. */
export function selector(item) {
  return bytesToHex(keccak256(utf8ToBytes(signature(item))).subarray(0, 4));
}

/** Event topic0 as 0x hex. */
export function topic0(item) {
  return bytesToHex(keccak256(utf8ToBytes(signature(item))));
}

/* ------------------------------------------------------------------ decoding */

function need(data, pos, n, code, what) {
  if (!Number.isSafeInteger(pos) || pos < 0 || pos + n > data.length) {
    throw new AbiError(code, what + ': out of range (pos ' + pos + ', need ' + n + ', have ' + data.length + ')');
  }
}

/** Read a word that must be a small non-negative integer (< 2^32): offsets and lengths. */
function readSmall(data, pos, code, what) {
  need(data, pos, WORD, 'TRUNCATED', what);
  for (let i = 0; i < 28; i++) {
    if (data[pos + i] !== 0) throw new AbiError(code, what + ' does not fit in 32 bits');
  }
  return ((data[pos + 28] << 24) | (data[pos + 29] << 16) | (data[pos + 30] << 8) | data[pos + 31]) >>> 0;
}

function tick(ctx) {
  if (++ctx.values > MAX_VALUES) throw new AbiError('BUDGET', 'decode work budget exceeded');
}

function takeBytes(ctx, n) {
  ctx.bytes += n;
  if (ctx.bytes > ctx.byteLimit) throw new AbiError('BUDGET', 'decode copy budget exceeded');
}

function decodeWordValue(t, data, pos) {
  need(data, pos, WORD, 'TRUNCATED', 'word');
  const w = data.subarray(pos, pos + WORD);
  switch (t.kind) {
    case 'uint': {
      const v = bytesToBigint(w);
      if (v >> BigInt(t.bits) !== 0n) throw new AbiError('DIRTY', 'uint' + t.bits + ' out of range');
      return v;
    }
    case 'int': {
      let v = bytesToBigint(w);
      if (v >= 1n << 255n) v -= 1n << 256n;
      const lim = 1n << BigInt(t.bits - 1);
      if (v < -lim || v >= lim) throw new AbiError('DIRTY', 'int' + t.bits + ' out of range');
      return v;
    }
    case 'address': {
      for (let i = 0; i < 12; i++) if (w[i] !== 0) throw new AbiError('DIRTY', 'address has dirty high bytes');
      return bytesToHex(w.subarray(12));
    }
    case 'bool': {
      for (let i = 0; i < 31; i++) if (w[i] !== 0) throw new AbiError('DIRTY', 'bool is not 0 or 1');
      if (w[31] > 1) throw new AbiError('DIRTY', 'bool is not 0 or 1');
      return w[31] === 1;
    }
    case 'bytesN': {
      for (let i = t.n; i < WORD; i++) if (w[i] !== 0) throw new AbiError('DIRTY', 'bytesN has dirty low bytes');
      return bytesToHex(w.subarray(0, t.n));
    }
    default:
      throw new AbiError('TYPE', 'not a word type');
  }
}

/** Decode a sequence of types laid out as a head/tail frame starting at `start`. */
function decodeFrame(types, data, start, ctx, depth) {
  if (depth > MAX_DEPTH) throw new AbiError('DEPTH', 'data nesting too deep');
  const out = new Array(types.length);
  let p = start;
  for (let i = 0; i < types.length; i++) {
    const t = types[i];
    if (isDynamic(t)) {
      const off = readSmall(data, p, 'OFFSET', 'offset');
      const target = start + off;
      need(data, target, 0, 'OFFSET', 'offset target');
      out[i] = decodeValue(t, data, target, ctx, depth + 1);
      p += WORD;
    } else {
      out[i] = decodeValue(t, data, p, ctx, depth + 1);
      p += headSize(t);
    }
  }
  return out;
}

function decodeValue(t, data, pos, ctx, depth) {
  tick(ctx);
  switch (t.kind) {
    case 'bytes':
    case 'string': {
      const len = readSmall(data, pos, 'LENGTH', 'length');
      need(data, pos + WORD, len, 'LENGTH', 'byte-string body');
      takeBytes(ctx, len);
      const body = data.subarray(pos + WORD, pos + WORD + len);
      return t.kind === 'bytes' ? bytesToHex(body) : bytesToUtf8(body);
    }
    case 'array': {
      let n = t.len;
      let frame = pos;
      if (n === null) {
        n = readSmall(data, pos, 'LENGTH', 'array length');
        frame = pos + WORD;
      }
      // Every element needs at least headSize bytes of head, so a length larger than the remaining bytes can
      // never be honest. This bounds both dynamic and fixed-size array allocations by the response size.
      const min = headSize(t.elem); // always >= 32: zero-size types are rejected by parseType
      const rem = data.length - frame;
      if (rem < 0 || n > Math.floor(rem / min)) throw new AbiError('LENGTH', 'array length exceeds data');
      const elemTypes = new Array(n).fill(t.elem);
      return decodeFrame(elemTypes, data, frame, ctx, depth);
    }
    case 'tuple': {
      const vals = decodeFrame(t.comps, data, pos, ctx, depth);
      if (!t.named) return vals;
      const obj = {};
      for (let i = 0; i < vals.length; i++) {
        Object.defineProperty(obj, t.names[i], { value: vals[i], enumerable: true, writable: true, configurable: true });
      }
      return obj;
    }
    default:
      return decodeWordValue(t, data, pos);
  }
}

/**
 * Decode ABI-encoded `data` as the given parameter list.
 * @param {Array<{type:string,name?:string,components?:any[]}>} params
 * @param {Uint8Array|string} data bytes or 0x hex
 * @returns {Array} decoded values (BigInt for integers, lower-case hex for address/bytes, objects for named tuples)
 */
export function decode(params, data) {
  const bytes = typeof data === 'string' ? hexToBytesChecked(data) : data;
  const types = params.map((p) => parseType(p));
  const ctx = { values: 0, bytes: 0, byteLimit: bytes.length + 1024 };
  return decodeFrame(types, bytes, 0, ctx, 0);
}

function hexToBytesChecked(hex) {
  if (!isHex(hex)) throw new AbiError('ENCODE', 'input is not 0x hex');
  return hexToBytes(hex, 1 << 24);
}

/** Decode the return data of a function ABI item. Always returns an array of outputs. */
export function decodeOutputs(fn, data) {
  return decode(fn.outputs || [], data);
}

/* ------------------------------------------------------------------ encoding */

function toBigInt(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^(0x[0-9a-fA-F]+|-?\d+)$/.test(v)) return BigInt(v);
  throw new AbiError('ENCODE', 'not an integer');
}

function encodeWord(t, v) {
  switch (t.kind) {
    case 'uint': {
      const x = toBigInt(v);
      if (x < 0n || x >> BigInt(t.bits) !== 0n) throw new AbiError('ENCODE', 'uint' + t.bits + ' out of range');
      return bigintToBytes(x, WORD);
    }
    case 'int': {
      const x = toBigInt(v);
      const lim = 1n << BigInt(t.bits - 1);
      if (x < -lim || x >= lim) throw new AbiError('ENCODE', 'int' + t.bits + ' out of range');
      return bigintToBytes(x < 0n ? x + (1n << 256n) : x, WORD);
    }
    case 'address': {
      if (!isHexN(v, 20)) throw new AbiError('ENCODE', 'bad address');
      const out = new Uint8Array(WORD);
      out.set(hexToBytes(v), 12);
      return out;
    }
    case 'bool': {
      if (typeof v !== 'boolean') throw new AbiError('ENCODE', 'bad bool');
      const out = new Uint8Array(WORD);
      out[31] = v ? 1 : 0;
      return out;
    }
    case 'bytesN': {
      const b = v instanceof Uint8Array ? v : isHexN(v, t.n) ? hexToBytes(v) : null;
      if (!b || b.length !== t.n) throw new AbiError('ENCODE', 'bad bytes' + t.n);
      const out = new Uint8Array(WORD);
      out.set(b);
      return out;
    }
    default:
      throw new AbiError('TYPE', 'not a word type');
  }
}

function padRight(bytes) {
  const padded = Math.ceil(bytes.length / WORD) * WORD;
  const out = new Uint8Array(padded);
  out.set(bytes);
  return out;
}

function encodeFrame(types, values) {
  const heads = [];
  const tails = [];
  let headLen = 0;
  for (const t of types) headLen += headSize(t);
  let tailLen = 0;
  for (let i = 0; i < types.length; i++) {
    const enc = encodeValue(types[i], values[i]);
    if (isDynamic(types[i])) {
      heads.push(bigintToBytes(BigInt(headLen + tailLen), WORD));
      tails.push(enc);
      tailLen += enc.length;
    } else {
      heads.push(enc);
    }
  }
  return concatBytes(...heads, ...tails);
}

function encodeValue(t, v) {
  switch (t.kind) {
    case 'bytes':
    case 'string': {
      let b;
      if (t.kind === 'string') {
        if (typeof v !== 'string') throw new AbiError('ENCODE', 'bad string');
        b = utf8ToBytes(v);
      } else {
        b = v instanceof Uint8Array ? v : isHex(v) ? hexToBytes(v, 1 << 24) : null;
        if (!b) throw new AbiError('ENCODE', 'bad bytes');
      }
      return concatBytes(bigintToBytes(BigInt(b.length), WORD), padRight(b));
    }
    case 'array': {
      if (!Array.isArray(v)) throw new AbiError('ENCODE', 'expected array');
      if (t.len !== null && v.length !== t.len) throw new AbiError('ENCODE', 'wrong fixed array length');
      const body = encodeFrame(new Array(v.length).fill(t.elem), v);
      return t.len === null ? concatBytes(bigintToBytes(BigInt(v.length), WORD), body) : body;
    }
    case 'tuple': {
      let vals;
      if (Array.isArray(v)) vals = v;
      else if (v && typeof v === 'object' && t.named) vals = t.names.map((n) => v[n]);
      else throw new AbiError('ENCODE', 'expected tuple value');
      if (vals.length !== t.comps.length) throw new AbiError('ENCODE', 'wrong tuple arity');
      return encodeFrame(t.comps, vals);
    }
    default:
      return encodeWord(t, v);
  }
}

/** ABI-encode `values` as the given parameter list. Returns bytes. */
export function encode(params, values) {
  if (!Array.isArray(values) || values.length !== params.length) throw new AbiError('ENCODE', 'wrong argument count');
  return encodeFrame(params.map((p) => parseType(p)), values);
}

/** selector + encoded args, as 0x hex calldata. */
export function encodeCall(fn, args) {
  return bytesToHex(concatBytes(hexToBytes(selector(fn)), encode(fn.inputs || [], args)));
}

/* ------------------------------------------------------------------ reverts */

const ERROR_STRING = '0x08c379a0';
const PANIC = '0x4e487b71';

/**
 * Describe revert data from an eth_call. Understands Error(string), Panic(uint256), and custom errors present in
 * `abi` (array of ABI items). Never throws; falls back to the raw selector. The result is ATTACKER-INFLUENCED text
 * (a hostile contract or RPC chooses the revert reason), so every return path goes through sanitizeLine: at most
 * 120 characters, one line (line breaks collapse to spaces, so no forged "Error:" lines), no bidi / zero-width /
 * combining characters, non-ASCII shown as visible escapes. The reason string is also quoted, so it cannot pass for
 * client-authored text.
 */
export function describeRevert(data, abi = []) {
  return sanitizeLine(describeRevertRaw(data, abi), 120);
}

function describeRevertRaw(data, abi) {
  try {
    if (!isHex(data) || data.length < 10) return 'reverted without reason';
    const sel = data.slice(0, 10).toLowerCase();
    const body = '0x' + data.slice(10);
    if (sel === ERROR_STRING) return 'Error: "' + decode([{ type: 'string' }], body)[0] + '"';
    if (sel === PANIC) return 'Panic 0x' + decode([{ type: 'uint256' }], body)[0].toString(16);
    for (const item of abi) {
      if (item.type === 'error' && selector(item) === sel) return String(item.name);
    }
    return 'reverted with unknown error ' + sel;
  } catch (_) {
    return 'reverted (undecodable data)';
  }
}
