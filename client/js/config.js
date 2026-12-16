// config.js - RPC URL / registry / chain settings: parse, validate, read from URL (?rpc=&registry=&chain= in the
// query string or after "?" in the hash), persist to localStorage. Settings that arrive via a URL are USED but
// never silently saved (a crafted link must not poison saved settings). Licence: MIT.

import { isAddress } from './address.js';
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
 * `value` = {rpc: string, registry: lower-case address, chainId: bigint}
 */
export function validateSettings(raw) {
  const errors = [];
  let rpc = null;
  try {
    rpc = validateRpcUrl(raw.rpc || '').toString();
  } catch (e) {
    errors.push('RPC URL: ' + e.message);
  }
  const registry = typeof raw.registry === 'string' && isAddress(raw.registry.trim()) ? raw.registry.trim().toLowerCase() : null;
  if (!registry) errors.push('Registry: must be a 0x address (40 hex characters)');
  const chainId = parseChainId(String(raw.chain ?? ''));
  if (chainId === null) errors.push('Chain ID: must be a positive integer (decimal or 0x hex)');
  return errors.length ? { value: null, errors } : { value: { rpc, registry, chainId }, errors };
}

/** Extract rpc/registry/chain from a location-like {search, hash}. Hash params live after "?" in the hash. */
export function paramsFromLocation(loc) {
  const out = {};
  const take = (qs) => {
    const p = new URLSearchParams(qs);
    for (const k of ['rpc', 'registry', 'chain', 'bond']) if (p.has(k) && out[k] === undefined) out[k] = p.get(k);
  };
  take(loc.search || '');
  const h = loc.hash || '';
  const q = h.indexOf('?');
  if (q >= 0) take(h.slice(q + 1));
  return out;
}

export function loadSaved(storage = globalThis.localStorage) {
  try {
    const raw = JSON.parse(storage.getItem(KEY) || 'null');
    if (!raw || typeof raw !== 'object') return null;
    const v = validateSettings({ rpc: raw.rpc, registry: raw.registry, chain: raw.chain });
    return v.value;
  } catch (_) {
    return null;
  }
}

export function save(value, storage = globalThis.localStorage) {
  storage.setItem(KEY, JSON.stringify({ rpc: value.rpc, registry: value.registry, chain: value.chainId.toString() }));
}

export function clearSaved(storage = globalThis.localStorage) {
  storage.removeItem(KEY);
}
