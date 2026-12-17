// config.js - RPC URLs / registry / chain settings: parse, validate, read from URL (?rpc=&rpc2=&registry=&chain= in the
// query string or after "?" in the hash), persist to localStorage when it is usable. Settings that arrive via a URL are
// USED but never silently saved (a crafted link must not poison saved settings) and the UI marks them "from link, not
// yet saved". Storage is resolved defensively: browsers can throw a SecurityError merely for touching
// `window.localStorage` (blocked cookies / site data, sandboxed frames), so every access is inside try/catch and the
// client falls back to in-memory storage. Licence: MIT.

import { parseAddress } from './address.js';
import { validateRpcUrl } from './rpc.js';

const KEY = 'popper-client/v1/settings';

/** Parse "31337" or "0x7a69" into BigInt (1 .. 2^64-1) or null. */
export function parseChainId(s) {
  if (typeof s !== 'string' || !/^(0x[0-9a-fA-F]{1,16}|[1-9][0-9]{0,19})$/.test(s.trim())) return null;
  const v = BigInt(s.trim());
  return v > 0n && v < 1n << 64n ? v : null;
}

/**
 * Validate raw form values. Returns {value, errors}; value is null when any field is invalid.
 * `value` = {rpc: string, rpc2: string | null, registry: lower-case address, chainId: bigint}. `rpc2` is the optional
 * second, independent endpoint; without it the client is "single source" and can never show green.
 * A mixed-case registry address must carry a valid EIP-55 checksum.
 */
export function validateSettings(raw) {
  const errors = [];
  let rpc = null;
  try {
    rpc = validateRpcUrl(raw.rpc || '').toString();
  } catch (e) {
    errors.push('RPC URL: ' + e.message);
  }
  let rpc2 = null;
  const raw2 = typeof raw.rpc2 === 'string' ? raw.rpc2.trim() : '';
  if (raw2 !== '') {
    try {
      rpc2 = validateRpcUrl(raw2).toString();
      if (rpc !== null && rpc2 === rpc) {
        errors.push('Second RPC URL: must be a different endpoint from the first (two copies of one endpoint are still one source)');
        rpc2 = null;
      }
    } catch (e) {
      errors.push('Second RPC URL: ' + e.message);
    }
  }
  const pa = parseAddress(typeof raw.registry === 'string' ? raw.registry : '');
  const registry = pa.ok ? pa.address : null;
  if (!pa.ok) errors.push('Registry: ' + pa.error);
  const chainId = parseChainId(String(raw.chain ?? ''));
  if (chainId === null) errors.push('Chain ID: must be a positive integer (decimal or 0x hex)');
  return errors.length ? { value: null, errors } : { value: { rpc, rpc2, registry, chainId }, errors };
}

/** Extract rpc/rpc2/registry/chain/bond from a location-like {search, hash}. Hash params live after "?" in the hash. */
export function paramsFromLocation(loc) {
  const out = {};
  const take = (qs) => {
    const p = new URLSearchParams(qs);
    for (const k of ['rpc', 'rpc2', 'registry', 'chain', 'bond']) if (p.has(k) && out[k] === undefined) out[k] = p.get(k);
  };
  take(loc.search || '');
  const h = loc.hash || '';
  const q = h.indexOf('?');
  if (q >= 0) take(h.slice(q + 1));
  return out;
}

/**
 * True when this page is embedded in another page (a frame), or when that cannot be told. `window.top` is readable from a
 * cross-origin frame for exactly this comparison; anything that throws, and a null top (a detached or sandboxed frame), counts
 * as framed: fail closed. Outside a browser (no window: unit tests) it is false.
 */
export function isFramed(win = globalThis.window) {
  if (!win) return false;
  try {
    return win.top !== win.self;
  } catch (_) {
    return true;
  }
}

/* ------------------------------------------------------------------ storage */

/** Minimal in-memory stand-in with the three Storage methods this module uses. */
export function memoryStorage() {
  const m = new Map();
  return {
    kind: 'memory',
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
  };
}

let fallback = null;

/**
 * The browser's localStorage if it can actually be used, else a process-wide in-memory store. Never throws: merely
 * reading `globalThis.localStorage` can raise SecurityError, as can the probe read below.
 */
export function resolveStorage() {
  try {
    const s = globalThis.localStorage;
    if (s && typeof s.getItem === 'function' && typeof s.setItem === 'function') {
      s.getItem(KEY); // some browsers only throw on first real use
      return s;
    }
  } catch (_) {
    /* blocked: fall through */
  }
  if (!fallback) fallback = memoryStorage();
  return fallback;
}

/** True when settings would survive a reload (real storage, not the in-memory fallback). */
export function storagePersistent() {
  return resolveStorage().kind !== 'memory';
}

export function loadSaved(storage = resolveStorage()) {
  try {
    const raw = JSON.parse(storage.getItem(KEY) || 'null');
    if (!raw || typeof raw !== 'object') return null;
    const v = validateSettings({ rpc: raw.rpc, rpc2: raw.rpc2, registry: raw.registry, chain: raw.chain });
    return v.value;
  } catch (_) {
    return null;
  }
}

/**
 * Save settings. Returns {persisted}: false when only the in-memory fallback took them (storage blocked or full). Inside a
 * frame nothing is written anywhere (`{persisted: false, framed: true}`): see isFramed and app.js.
 */
export function save(value, storage = resolveStorage(), framed = isFramed()) {
  if (framed) return { persisted: false, framed: true };
  const text = JSON.stringify({ rpc: value.rpc, rpc2: value.rpc2 || '', registry: value.registry, chain: value.chainId.toString() });
  try {
    storage.setItem(KEY, text);
    return { persisted: storage.kind !== 'memory' };
  } catch (_) {
    if (!fallback) fallback = memoryStorage();
    fallback.setItem(KEY, text);
    return { persisted: false };
  }
}

export function clearSaved(storage = resolveStorage()) {
  try {
    storage.removeItem(KEY);
  } catch (_) {
    /* nothing to remove from an unusable store */
  }
  if (fallback) fallback.removeItem(KEY);
}
