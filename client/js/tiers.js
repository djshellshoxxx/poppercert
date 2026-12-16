// tiers.js - the client-side trust lists (SPEC 5.3) and the matching logic. Pure functions, no I/O except the
// optional loader. A hash is only ever compared after the client has computed it from raw bytecode itself.
// Licence: MIT.

import { isHexN } from './bytes.js';
import { isAddress } from './address.js';

/** Thrown when tiers.json is malformed. Callers fail closed (treat everything as unknown). */
export class TiersError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TiersError';
  }
}

export const EMPTY_TIERS = Object.freeze({ version: 1, registries: [], verifiers: [], vaults: [] });

export const MSG = Object.freeze({
  UNKNOWN_REGISTRY: 'UNKNOWN REGISTRY BYTECODE - NOT THE CANONICAL IMMUTABLE DEPLOYMENT',
  UNAUDITED_VERIFIER: 'UNAUDITED VERIFIER - MAY BE UNFALSIFIABLE',
  UNVETTED_VAULT: 'UNVETTED VAULT',
  NO_VERIFIER_CODE: 'NO CODE AT VERIFIER ADDRESS - THIS BOND CAN NEVER BE FALSIFIED',
  NO_VAULT_CODE: 'NO CODE AT VAULT ADDRESS - COLLATERAL IS NOT HELD BY A CONTRACT',
  NO_REGISTRY_CODE: 'NO CODE AT REGISTRY ADDRESS - WRONG ADDRESS OR WRONG CHAIN',
  VERIFIER_CHANGED: 'VERIFIER CODE CHANGED SINCE BOND CREATION',
});

function str(o, k, max = 200) {
  const v = o[k];
  if (typeof v !== 'string' || v.length === 0 || v.length > max) throw new TiersError(`field "${k}" must be a non-empty string`);
  return v;
}

function hash32(o, k) {
  const v = str(o, k, 66).toLowerCase();
  if (!isHexN(v, 32)) throw new TiersError(`field "${k}" must be a 32-byte 0x hex hash`);
  return v;
}

function optBool(o, k) {
  if (typeof o[k] !== 'boolean') throw new TiersError(`field "${k}" must be a boolean`);
  return o[k];
}

function chain(o, k, required) {
  if (o[k] === undefined) {
    if (required) throw new TiersError(`field "${k}" is required`);
    return null;
  }
  if (!Number.isSafeInteger(o[k]) || o[k] <= 0) throw new TiersError(`field "${k}" must be a positive integer`);
  return BigInt(o[k]);
}

function addr(o, k, required) {
  if (o[k] === undefined) {
    if (required) throw new TiersError(`field "${k}" is required`);
    return null;
  }
  if (!isAddress(o[k])) throw new TiersError(`field "${k}" must be an address`);
  return o[k].toLowerCase();
}

function list(obj, key) {
  const v = obj[key];
  if (!Array.isArray(v) || v.length > 1000) throw new TiersError(`"${key}" must be an array (max 1000)`);
  return v.map((e) => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw new TiersError(`"${key}" entries must be objects`);
    return e;
  });
}

/** Validate and normalise a parsed tiers.json. Throws TiersError. */
export function parseTiers(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new TiersError('tiers must be an object');
  if (obj.version !== 1) throw new TiersError('unsupported tiers version');
  const base = (e) => ({ name: str(e, 'name', 80), source: str(e, 'source'), audited: optBool(e, 'audited') });
  return {
    version: 1,
    registries: list(obj, 'registries').map((e) => ({
      ...base(e),
      codehash: hash32(e, 'codehash'),
      chainId: chain(e, 'chainId', false),
      address: addr(e, 'address', false),
    })),
    verifiers: list(obj, 'verifiers').map((e) => ({ ...base(e), codehash: hash32(e, 'codehash') })),
    vaults: list(obj, 'vaults').map((e) => ({ ...base(e), chainId: chain(e, 'chainId', true), address: addr(e, 'address', true) })),
  };
}

/** Fetch + validate tiers.json from the same origin. Never throws: returns {tiers, error}. */
export async function loadTiers(url = 'tiers.json', fetchImpl = globalThis.fetch) {
  try {
    const res = await fetchImpl(url, { cache: 'no-store', credentials: 'omit' });
    if (!res.ok) throw new TiersError('HTTP ' + res.status);
    const text = await res.text();
    if (text.length > 1_000_000) throw new TiersError('tiers.json too large');
    return { tiers: parseTiers(JSON.parse(text)), error: null };
  } catch (e) {
    return { tiers: EMPTY_TIERS, error: 'Could not load tiers.json (' + (e && e.message ? e.message : e) + '); everything will be shown as UNKNOWN.' };
  }
}

const big = (v) => (typeof v === 'bigint' ? v : BigInt(v));

/** Registry match: codehash must equal; chainId / address must also equal when the entry pins them. */
export function classifyRegistry(tiers, { chainId, address, codehash }) {
  const h = String(codehash).toLowerCase();
  const entry = tiers.registries.find(
    (e) =>
      e.codehash === h &&
      (e.chainId === null || (chainId !== null && chainId !== undefined && e.chainId === big(chainId))) &&
      (e.address === null || e.address === String(address).toLowerCase()),
  );
  return { known: !!entry, entry: entry || null };
}

/** Verifier match by locally computed codehash. */
export function classifyVerifier(tiers, codehash) {
  const h = String(codehash).toLowerCase();
  const entry = tiers.verifiers.find((e) => e.codehash === h);
  return { known: !!entry, entry: entry || null };
}

/** Vault match by (chainId, address). */
export function classifyVault(tiers, chainId, address) {
  const a = String(address).toLowerCase();
  const entry = tiers.vaults.find((e) => e.address === a && chainId !== null && chainId !== undefined && e.chainId === big(chainId));
  return { known: !!entry, entry: entry || null };
}
