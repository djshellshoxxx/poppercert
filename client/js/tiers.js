// tiers.js - the client-side trust lists (SPEC 5.3) and the matching logic. Pure functions, no I/O except the
// optional loader. A hash is only ever compared after the client has computed it from raw bytecode itself.
// Licence: MIT.

import { isHexN } from './bytes.js';
import { parseAddress } from './address.js';
import { PHASE1_BY_CODEHASH } from './phase1.js';

/** Thrown when tiers.json is malformed. Callers fail closed (treat everything as unknown). */
export class TiersError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TiersError';
  }
}

export const EMPTY_TIERS = Object.freeze({ version: 1, registries: [], verifiers: [], vaults: [], rpcs: [], warnings: [] });

/** How the client decodes claimParams for a verifier (js/claims.js). tiers.json is NON-AUTHORITATIVE: this only picks a decoder. */
export const CLAIM_KINDS = Object.freeze(['canary', 'keyCompromise', 'signedRelease', 'onChainInvariant', 'registrySolvency']);

/** Claim classes A..D (research amendment A12). */
export const CLAIM_CLASSES = Object.freeze(['A', 'B', 'C', 'D']);
export const CLAIM_CLASS_LABELS = Object.freeze({
  A: 'Class A (digital deterministic, self-contained)',
  B: 'Class B (digital, off-chain attested: notary / prover trust anchor)',
  C: 'Class C (attested physical: custody-dependent, procedural evidence)',
  D: 'Class D (subjective / negative / victim-only: not machine-verifiable)',
});

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/**
 * The hardcoded record of a Phase-1 verifier (js/phase1.js, generated from the forge build and re-checked by
 * `tools/verifier-codehashes.mjs --check`) for a runtime codehash, or null. This is the AUTHORITATIVE source of a Phase-1
 * verifier's risk class and claim decoder: it is keyed by the codehash the client computed itself, never by anything the
 * (host-controlled, non-authoritative) tiers.json says about the entry.
 * @returns {{name: string, claimKind: string, claimClass: string, needsPublicData: boolean, insiderProvable: boolean, flipContestable: boolean}|null}
 */
export function phase1Verifier(codehash) {
  if (typeof codehash !== 'string') return null;
  const h = codehash.toLowerCase();
  return hasOwn(PHASE1_BY_CODEHASH, h) ? PHASE1_BY_CODEHASH[h] : null;
}

/**
 * Risk class per claim kind, for verifiers that are NOT one of the four hardcoded Phase-1 codehashes (a redeployed or
 * forked verifier an operator lists in tiers.json with a `claimKind`): a convenience default that, like everything from
 * tiers.json, can only ADD a flag. For the four Phase-1 verifiers themselves the table in phase1.js decides and the
 * entry's `claimKind` is not consulted at all (a missing or lying `claimKind` cannot change anything). Canary / key
 * compromise / signed release can be falsified by whoever holds the secret or key (including the claimant through a
 * burner address); the on-chain invariant is a current-block spot predicate.
 */
export const RISK_DEFAULTS = Object.freeze({
  canary: Object.freeze({ insiderProvable: true, flipContestable: false }),
  keyCompromise: Object.freeze({ insiderProvable: true, flipContestable: false }),
  signedRelease: Object.freeze({ insiderProvable: true, flipContestable: false }),
  onChainInvariant: Object.freeze({ insiderProvable: false, flipContestable: true }),
  registrySolvency: Object.freeze({ insiderProvable: false, flipContestable: false }),
});

/**
 * Effective risk flags of a verifier entry: the hardcoded class of its CODEHASH if it is one of the four Phase-1 verifiers
 * (else the per-`claimKind` defaults) OR what the (non-authoritative) tiers.json entry says. Never fewer flags than the
 * hardcoded ones, whatever the entry's flags or `claimKind` say. Safe on entries that did not go through parseTiers.
 * @param {{codehash?: string, claimKind?: string|null, insiderProvable?: boolean, flipContestable?: boolean}|null} entry
 * @returns {{insiderProvable: boolean, flipContestable: boolean}}
 */
export function effectiveRisk(entry) {
  const none = { insiderProvable: false, flipContestable: false };
  const fixed = entry ? phase1Verifier(entry.codehash) : null;
  const d = fixed || (entry && hasOwn(RISK_DEFAULTS, entry.claimKind) && RISK_DEFAULTS[entry.claimKind]) || none;
  return { insiderProvable: !!(entry && entry.insiderProvable) || d.insiderProvable, flipContestable: !!(entry && entry.flipContestable) || d.flipContestable };
}

/**
 * Effective A12 claim metadata (`claimClass`, `needsPublicData`): hardcoded Phase-1 codehashes supply their baseline
 * class and `needsPublicData` (additive only, so tiers.json cannot clear `needsPublicData` on SignedReleaseFalsifier);
 * custom verifiers use their tiers.json fields.
 * @param {{codehash?: string, claimClass?: string|null, needsPublicData?: boolean}|null} entry
 * @returns {{claimClass: string|null, needsPublicData: boolean}}
 */
export function effectiveClaimMeta(entry) {
  const fixed = entry ? phase1Verifier(entry.codehash) : null;
  const kindNeedsPublicData = !fixed && !!(entry && entry.claimKind === 'signedRelease');
  return {
    claimClass: (fixed && fixed.claimClass) || (entry && entry.claimClass) || null,
    needsPublicData: !!(fixed && fixed.needsPublicData) || kindNeedsPublicData || !!(entry && entry.needsPublicData),
  };
}

/**
 * Which claimParams decoder / validateClaim check applies to a verifier with this codehash: the hardcoded kind for the four
 * Phase-1 verifiers (even when tiers.json omits or mislabels the entry, or does not list it at all), else the tiers.json
 * entry's `claimKind`, else null. A decoder picked by tiers.json alone could otherwise switch off the claim flags
 * (CLAIM_INVALID, CLAIM_TARGET_CHANGED, ...) by leaving the kind out.
 */
export function claimKindForCodehash(tiers, codehash) {
  const fixed = phase1Verifier(codehash);
  if (fixed) return fixed.claimKind;
  const h = String(codehash).toLowerCase();
  const e = tiers.verifiers.find((x) => x.codehash === h);
  return e ? e.claimKind : null;
}

/**
 * The `loadBonds` options every caller (the full client and the badge) must pass so that a bond whose verifier has a claim kind
 * gets its claimParams decoded and sent to the verifier's own validateClaim: the kind comes from claimKindForCodehash, i.e. the
 * hardcoded Phase-1 table first, tiers.json second. A caller that omits these gets no claim flags at all (no CLAIM_INVALID,
 * CLAIM_TARGET_CHANGED, ...), so there is exactly one place that builds them.
 */
export function claimLoadOpts(tiers) {
  return { claimKindOf: (codehash) => claimKindForCodehash(tiers, codehash) };
}

export const MSG = Object.freeze({
  UNKNOWN_REGISTRY: 'UNKNOWN REGISTRY BYTECODE - NOT THE CANONICAL IMMUTABLE DEPLOYMENT',
  UNAUDITED_VERIFIER: 'UNAUDITED VERIFIER - MAY BE UNFALSIFIABLE',
  UNVETTED_VAULT: 'UNVETTED VAULT',
  NO_VERIFIER_CODE: 'NO CODE AT VERIFIER ADDRESS - THIS BOND CAN NEVER BE FALSIFIED',
  NO_VAULT_CODE: 'NO CODE AT VAULT ADDRESS - COLLATERAL IS NOT HELD BY A CONTRACT',
  NO_REGISTRY_CODE: 'NO CODE AT REGISTRY ADDRESS - WRONG ADDRESS OR WRONG CHAIN',
  VERIFIER_CHANGED: 'VERIFIER CODE CHANGED SINCE BOND CREATION',
  CODE_UNAVAILABLE: 'CODE UNAVAILABLE - the RPC did not return the code (network or RPC error); retry. Nothing is trusted until it loads.',
  VERIFIER_CODE_UNAVAILABLE: 'VERIFIER CODE UNAVAILABLE - the RPC did not return the verifier code (network or RPC error); retry',
  VAULT_CODE_UNAVAILABLE: 'VAULT CODE UNAVAILABLE - the RPC did not return the vault code (network or RPC error); retry',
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
  const pa = parseAddress(o[k]);
  if (!pa.ok) throw new TiersError(`field "${k}": ${pa.error}`);
  return pa.address;
}

function list(obj, key) {
  const v = obj[key];
  if (!Array.isArray(v) || v.length > 1000) throw new TiersError(`"${key}" must be an array (max 1000)`);
  return v.map((e) => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw new TiersError(`"${key}" entries must be objects`);
    return e;
  });
}

function optString(o, k, max) {
  if (o[k] === undefined) return null;
  if (typeof o[k] !== 'string' || o[k].length === 0 || o[k].length > max) throw new TiersError(`field "${k}" must be a non-empty string of at most ${max} characters`);
  return o[k];
}

function optFlag(o, k) {
  if (o[k] === undefined) return false;
  if (typeof o[k] !== 'boolean') throw new TiersError(`field "${k}" must be a boolean`);
  return o[k];
}

function origin(o, k) {
  let u;
  try {
    u = new URL(str(o, k, 200));
  } catch (_) {
    throw new TiersError(`field "${k}" must be a URL origin`);
  }
  const loop = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loop)) throw new TiersError(`field "${k}" must be https (http only for localhost)`);
  if (u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) throw new TiersError(`field "${k}" must be an origin only (scheme, host, port; no path, query or credentials)`);
  return u.origin;
}

/**
 * Validate and normalise a parsed tiers.json. Throws TiersError on malformed entries (fail closed).
 * Registry entries MUST pin both `chainId` and `address` (a codehash alone also matches an attacker's copy of the same
 * bytecode deployed elsewhere, because the runtime code embeds only constructor immutables). An entry missing either
 * pin is IGNORED and reported in `warnings`, which the UI shows (and logs to the console).
 * Verifier entries may carry `insiderProvable`, `flipContestable`, `claimKind` and a `tier` label; `rpcs[]` is an
 * optional allow-list of RPC origins.
 */
export function parseTiers(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new TiersError('tiers must be an object');
  if (obj.version !== 1) throw new TiersError('unsupported tiers version');
  const warnings = [];
  const base = (e) => ({ name: str(e, 'name', 80), source: str(e, 'source'), audited: optBool(e, 'audited') });
  const registries = [];
  for (const e of list(obj, 'registries')) {
    const entry = {
      ...base(e),
      codehash: hash32(e, 'codehash'),
      chainId: chain(e, 'chainId', false),
      address: addr(e, 'address', false),
      forcedInclusionSeconds: chain(e, 'forcedInclusionSeconds', false),
    };
    if (entry.chainId === null || entry.address === null) {
      const missing = [entry.chainId === null ? 'chainId' : null, entry.address === null ? 'address' : null].filter(Boolean).join(' and ');
      warnings.push(`tiers.json: registry entry "${e.name}" ignored: ${missing} not pinned. Registry entries must pin chainId and address, otherwise any deployment of the same bytecode would match.`);
      continue;
    }
    registries.push(entry);
  }
  const verifiers = list(obj, 'verifiers').map((e) => {
    const claimKind = optString(e, 'claimKind', 40);
    if (claimKind !== null && !CLAIM_KINDS.includes(claimKind)) throw new TiersError(`field "claimKind" must be one of ${CLAIM_KINDS.join(', ')}`);
    const claimClass = optString(e, 'claimClass', 40);
    if (claimClass !== null && !CLAIM_CLASSES.includes(claimClass)) throw new TiersError(`field "claimClass" must be one of ${CLAIM_CLASSES.join(', ')}`);
    const entry = {
      ...base(e),
      codehash: hash32(e, 'codehash'),
      tier: optString(e, 'tier', 120),
      insiderProvable: optFlag(e, 'insiderProvable'),
      flipContestable: optFlag(e, 'flipContestable'),
      claimKind,
      claimClass,
      needsPublicData: optFlag(e, 'needsPublicData'),
    };
    return { ...entry, ...effectiveRisk(entry), ...effectiveClaimMeta(entry) }; // the file may add flags, never remove the hardcoded ones
  });
  const vaults = list(obj, 'vaults').map((e) => ({ ...base(e), chainId: chain(e, 'chainId', true), address: addr(e, 'address', true) }));
  const rpcs = obj.rpcs === undefined ? [] : list(obj, 'rpcs').map((e) => ({ name: str(e, 'name', 80), origin: origin(e, 'origin'), chainId: chain(e, 'chainId', false) }));
  return { version: 1, registries, verifiers, vaults, rpcs, warnings };
}

const MAX_TIERS_BYTES = 1_000_000;
const TIERS_TIMEOUT_MS = 10_000;

async function readBoundedText(res, ctl, maxBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const parts = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        ctl.abort();
        try {
          await reader.cancel();
        } catch (_) {
          /* ignore */
        }
        throw new TiersError('tiers.json too large');
      }
      parts.push(value);
    }
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      buf.set(p, offset);
      offset += p.length;
    }
    return new TextDecoder('utf-8').decode(buf);
  }
  const text = await res.text();
  if (new TextEncoder().encode(text).length > maxBytes) throw new TiersError('tiers.json too large');
  return text;
}

/** Fetch + validate tiers.json from the same origin. Never throws: returns {tiers, error}. */
export async function loadTiers(url = 'tiers.json', fetchImpl = globalThis.fetch, timeoutMs = TIERS_TIMEOUT_MS) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { cache: 'no-store', credentials: 'omit', signal: ctl.signal });
    if (!res.ok) throw new TiersError('HTTP ' + res.status);
    const declared = Number(res.headers && res.headers.get ? res.headers.get('content-length') : NaN);
    if (Number.isFinite(declared) && declared > MAX_TIERS_BYTES) throw new TiersError('tiers.json too large');
    const text = await readBoundedText(res, ctl, MAX_TIERS_BYTES);
    const tiers = parseTiers(JSON.parse(text));
    for (const w of tiers.warnings) if (typeof console !== 'undefined' && console.warn) console.warn(w);
    return { tiers, error: null };
  } catch (e) {
    const msg = ctl.signal.aborted && !(e instanceof TiersError) ? `timeout after ${timeoutMs} ms` : (e && e.message ? e.message : e);
    return { tiers: EMPTY_TIERS, error: 'Could not load tiers.json (' + msg + '); everything will be shown as UNKNOWN.' };
  } finally {
    clearTimeout(timer);
  }
}

const big = (v) => (typeof v === 'bigint' ? v : BigInt(v));

/** Registry match: codehash, chainId AND address must all equal (entries are always pinned; see parseTiers). */
export function classifyRegistry(tiers, { chainId, address, codehash }) {
  const h = String(codehash).toLowerCase();
  const entry = tiers.registries.find(
    (e) =>
      e.codehash === h &&
      e.chainId !== null &&
      e.address !== null &&
      chainId !== null &&
      chainId !== undefined &&
      e.chainId === big(chainId) &&
      e.address === String(address).toLowerCase(),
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

/**
 * RPC allow-list match. `restricted` is false when tiers.json lists no RPCs (the feature is opt-in): nothing is flagged.
 * With a non-empty list, any other RPC origin is "not listed" and the UI marks it amber.
 */
export function classifyRpc(tiers, url, chainId) {
  const list = tiers.rpcs || [];
  if (list.length === 0) return { restricted: false, listed: false, entry: null };
  let o;
  try {
    o = new URL(url).origin;
  } catch (_) {
    return { restricted: true, listed: false, entry: null };
  }
  const entry = list.find((e) => e.origin === o && (e.chainId === null || (chainId !== null && chainId !== undefined && e.chainId === big(chainId))));
  return { restricted: true, listed: !!entry, entry: entry || null };
}

/**
 * Where does this RPC endpoint come from, and may a GREEN verdict rely on it? An endpoint is `trusted` when the user
 * SAVED it locally (it is one of `savedUrls`, compared as a whole normalised URL) or when the tiers.json `rpcs[]`
 * allow-list names its origin (`listed`). An RPC that merely arrived in a link is neither: two attacker-run endpoints that
 * return identical fabricated data would otherwise look like "2 independent RPC endpoints agree".
 * @param {object} tiers parsed tiers
 * @param {string} url the RPC URL in use
 * @param {bigint} chainId
 * @param {string[]} savedUrls RPC URLs the user saved in this browser (never filled from a link)
 * @returns {{restricted: boolean, listed: boolean, entry: object|null, saved: boolean, trusted: boolean}}
 */
export function classifyRpcTrust(tiers, url, chainId, savedUrls = []) {
  const c = classifyRpc(tiers, url, chainId);
  const norm = (u) => {
    try {
      return new URL(String(u)).toString();
    } catch (_) {
      return null;
    }
  };
  const mine = norm(url);
  const saved = mine !== null && (savedUrls || []).some((u) => typeof u === 'string' && norm(u) === mine);
  return { ...c, saved, trusted: c.listed || saved };
}
