// sources.js - one or two independent RPC endpoints behind the RegistryReader interface (design 10, ZA-9).
//
// A single RPC can fabricate a perfectly clean-looking view (right bytecode, invented bond state). With TWO endpoints
// the client (a) learns each head block, rejects them if they are further apart than MAX_BLOCK_SKEW, (b) pins BOTH to the
// same block (the lower of the two heads), (c) compares the block hash, the registry code hash and the global values,
// and (d) for every page of bonds compares a keccak256 "bond-state hash" of everything it decoded. Any disagreement is
// RED and nothing from the disagreeing source is shown. With one endpoint the result is "single source": amber, never
// green. Two URLs on the same host count as one source. Licence: MIT.

import { describeFailure } from './registry.js';
import { keccak256 } from './keccak.js';
import { bytesToHex, utf8ToBytes } from './bytes.js';
import { formatDuration, sanitizeText } from './format.js';

/** Maximum distance in blocks between the heads of two endpoints before they are considered inconsistent. */
export const MAX_BLOCK_SKEW = 12n;
/** Data older than this (seconds, chain block time vs your clock) is shown amber. */
export const STALE_SECONDS = 300n;
/** A block timestamped further than this in the future of your clock is also suspicious (your clock or the chain). */
export const FUTURE_SECONDS = 120n;

/** Thrown when two endpoints return different answers for the same block. Message is safe, one line. */
export class SourceDisagreement extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'SourceDisagreement';
    this.detail = detail;
  }
}

/* ------------------------------------------------------------------ canonical state hash */

/** Deterministic string of a decoded value: sorted keys, BigInt as "n:<dec>". */
function canon(x) {
  if (typeof x === 'bigint') return 'n:' + x.toString();
  if (x === null || x === undefined) return 'null';
  if (Array.isArray(x)) return '[' + x.map(canon).join(',') + ']';
  if (typeof x === 'object') return '{' + Object.keys(x).sort().map((k) => JSON.stringify(k) + ':' + canon(x[k])).join(',') + '}';
  return JSON.stringify(x);
}

/**
 * keccak256 over everything a view decoded from the chain (bond struct, derived reads, local code hashes, token data,
 * claim validation). Error TEXT is excluded on purpose: two honest clients word reverts differently; only the
 * presence of an error is compared.
 */
export function viewDigest(v) {
  const c = (x) => (x ? { hash: x.hash, size: x.size } : null);
  const o = {
    id: v.id,
    bond: v.bond,
    scs: v.scs,
    slashable: v.slashable,
    challenged: v.challenged,
    errors: v.errors.length,
    verifierCode: c(v.verifierCode),
    vaultCode: c(v.vaultCode),
    token: v.token ? { asset: v.token.asset, vaultAsset: v.token.vaultAsset, decimals: v.token.decimals, symbolRaw: v.token.symbolRaw, ok: v.token.problem === null } : null,
    claim: v.claim ? { kind: v.claim.kind, validated: v.claim.validated, targetCodeMatches: v.claim.targetCodeMatches } : null,
  };
  return bytesToHex(keccak256(utf8ToBytes(canon(o))));
}

/** keccak256 of the connection-level values two endpoints must agree on. */
export function infoDigest(info) {
  const o = {
    chainId: info.chainId,
    block: info.block.number,
    blockHash: info.block.hash,
    registryCode: info.registryCode ? { hash: info.registryCode.hash, size: info.registryCode.size } : null,
    bondCount: info.bondCount,
    commitMaturity: info.commitMaturity,
    revealWindow: info.revealWindow,
    feeSink: info.feeSink,
  };
  return bytesToHex(keccak256(utf8ToBytes(canon(o))));
}

function differing(a, b, keys) {
  return keys.filter((k) => canon(a[k]) !== canon(b[k]));
}

/* ------------------------------------------------------------------ the multi-source reader */

export class Sources {
  /**
   * @param {RegistryReader[]} readers one (single source) or two (cross-checked) readers; the first is the primary
   * @param {{maxSkew?: bigint}} opts
   */
  constructor(readers, opts = {}) {
    if (!Array.isArray(readers) || readers.length < 1 || readers.length > 2) throw new TypeError('one or two readers');
    this.configured = readers;
    this.active = readers; // narrowed to the primary alone if the second endpoint cannot be used
    this.maxSkew = opts.maxSkew ?? MAX_BLOCK_SKEW;
    this.registry = readers[0].registry;
    this.agreement = { level: readers.length > 1 ? 'pending' : 'single', code: 'SINGLE_SOURCE', text: '' };
    this.stateHash = null;
  }

  get primary() {
    return this.configured[0];
  }
  get tag() {
    return this.primary.tag;
  }
  get block() {
    return this.primary.block;
  }

  _red(code, text, detail = {}) {
    this.agreement = { level: 'red', code, text, ...detail };
    return this.agreement;
  }

  /** Connect all endpoints at one common block. Returns the primary's info plus `sources` and `agreement`. */
  async connect() {
    const [p, s] = this.configured;
    this.active = this.configured;
    if (!s) {
      const info = await p.connect();
      this.agreement = { level: 'single', code: 'SINGLE_SOURCE', text: 'only one RPC endpoint is configured' };
      this.stateHash = infoDigest(info);
      return { ...info, sources: 1, agreement: this.agreement, stateHash: this.stateHash };
    }

    const heads = await Promise.allSettled([p.probe(), s.probe()]);
    if (heads[0].status === 'rejected') throw heads[0].reason;
    if (heads[1].status === 'rejected') return this._degrade(`second RPC endpoint unusable (${describeFailure(heads[1].reason)})`);
    const [a, b] = [heads[0].value, heads[1].value];
    if (a.chainId !== b.chainId) {
      const info = await p.connect();
      return this._reject(info, 'CHAIN_DISAGREE', `The two RPC endpoints report different chains (${a.chainId} vs ${b.chainId}).`);
    }
    const hi = a.block.number > b.block.number ? a.block.number : b.block.number;
    const lo = a.block.number > b.block.number ? b.block.number : a.block.number;
    if (hi - lo > this.maxSkew) {
      const info = await p.connect();
      return this._reject(info, 'HEAD_SKEW', `The two RPC endpoints disagree about the chain head by ${hi - lo} blocks (limit ${this.maxSkew}): one is stale or lying.`);
    }

    const common = lo;
    const pinned = await Promise.allSettled([p.connect({ atBlock: common }), s.connect({ atBlock: common })]);
    if (pinned[0].status === 'rejected') throw pinned[0].reason;
    if (pinned[1].status === 'rejected') return this._degrade(`second RPC endpoint could not serve block ${common} (${describeFailure(pinned[1].reason)})`, pinned[0].value);
    const [ia, ib] = [pinned[0].value, pinned[1].value];

    const keys = ['chainId', 'registryCode', 'bondCount', 'commitMaturity', 'revealWindow', 'feeSink'];
    const bad = differing(ia, ib, keys);
    if (ia.block.hash && ib.block.hash && ia.block.hash !== ib.block.hash) bad.unshift('block hash');
    if (ia.block.timestamp !== ib.block.timestamp) bad.unshift('block timestamp');
    if (bad.length) {
      return this._reject(ia, 'STATE_DISAGREE', `The two RPC endpoints return different data for block ${common}: ${bad.join(', ')}. One of them is wrong or lying; nothing is shown.`);
    }
    this.stateHash = infoDigest(ia);
    this.agreement = { level: 'ok', code: 'AGREE', text: `2 RPC endpoints agree on block ${common}` };
    return { ...ia, sources: 2, agreement: this.agreement, stateHash: this.stateHash };
  }

  async _degrade(why, infoIn = null) {
    this.active = [this.configured[0]];
    const info = infoIn || (await this.configured[0].connect());
    this.agreement = { level: 'amber', code: 'SECOND_RPC_FAILED', text: `${why}; continuing with a single source` };
    this.stateHash = infoDigest(info);
    return { ...info, sources: 1, agreement: this.agreement, stateHash: this.stateHash };
  }

  _reject(info, code, text) {
    this._red(code, text);
    return { ...info, sources: 2, agreement: this.agreement, stateHash: null };
  }

  /**
   * Load bonds from every active endpoint and require identical state. Throws SourceDisagreement on any difference.
   * Returns the primary's views, each tagged with `stateHash` (the agreed bond-state hash) and `sources`.
   */
  async loadBonds(ids, opts = {}) {
    if (this.agreement.level === 'red') throw new SourceDisagreement(this.agreement.text, this.agreement);
    const results = await Promise.all(this.active.map((r) => r.loadBonds(ids, opts)));
    const primary = results[0];
    const n = this.active.length;
    for (let i = 0; i < primary.length; i++) {
      primary[i].stateHash = viewDigest(primary[i]);
      primary[i].sources = n;
      for (let k = 1; k < n; k++) {
        const other = viewDigest(results[k][i]);
        if (other !== primary[i].stateHash) {
          const text = `The two RPC endpoints return different data for bond #${primary[i].id} at block ${this.block.number}: state hash ${shortHash(primary[i].stateHash)} vs ${shortHash(other)}. One of them is wrong or lying; nothing is shown.`;
          this._red('BOND_DISAGREE', text, { bondId: primary[i].id });
          throw new SourceDisagreement(text, this.agreement);
        }
      }
    }
    return primary;
  }

  /** registry.commitHashOf from every active endpoint; they must agree. */
  async commitHashOnChain(...args) {
    const all = await Promise.all(this.active.map((r) => r.commitHashOnChain(...args)));
    if (all.some((h) => h !== all[0])) {
      const text = 'The two RPC endpoints returned different commit hashes.';
      this._red('COMMIT_DISAGREE', text);
      throw new SourceDisagreement(text, this.agreement);
    }
    return all[0];
  }
}

function shortHash(h) {
  return h.slice(0, 10) + '...' + h.slice(-4);
}

/* ------------------------------------------------------------------ data age */

/**
 * Age of the pinned block relative to the wall clock.
 * @returns {{text: string, level: 'ok'|'amber', seconds: bigint}}
 */
export function describeAge(blockTimestamp, nowSeconds) {
  const age = nowSeconds - blockTimestamp;
  if (age < -FUTURE_SECONDS) {
    return { level: 'amber', seconds: age, text: `block time is ${formatDuration(-age)} AHEAD of your clock (your clock is wrong, or this chain's time is not real time; time figures use chain time)` };
  }
  if (age > STALE_SECONDS) return { level: 'amber', seconds: age, text: `${formatDuration(age)} old: STALE DATA (older than ${formatDuration(STALE_SECONDS)}); refresh before relying on it` };
  return { level: 'ok', seconds: age < 0n ? 0n : age, text: `${formatDuration(age < 0n ? 0n : age)} old` };
}

/* ------------------------------------------------------------------ overall connection verdict */

/**
 * Pure verdict for the status panel and the badge.
 * @param {{info: object, settings: {rpc: string, rpc2: string|null, chainId: bigint}, regAssess: {known: boolean},
 *          rpcClass: Array<{url: string, restricted: boolean, listed: boolean}>, nowSeconds: bigint, tiersProblem?: boolean,
 *          sameHost?: boolean}} p
 * @returns {{level: 'green'|'amber'|'red', reasons: Array<{level: 'red'|'amber', text: string}>}}
 */
export function assessConnection(p) {
  const reasons = [];
  const { info, settings, regAssess } = p;
  if (info.chainId !== settings.chainId) reasons.push({ level: 'red', text: `CHAIN MISMATCH: the RPC reports chain ${info.chainId}, you expected ${settings.chainId}` });
  if (!regAssess || !regAssess.known) reasons.push({ level: 'red', text: 'registry not recognised: its bytecode, chain and address do not match a pinned entry in tiers.json' });
  const ag = info.agreement;
  if (ag.level === 'red') reasons.push({ level: 'red', text: 'RPC SOURCES DISAGREE: ' + ag.text });
  else if (ag.level === 'amber') reasons.push({ level: 'amber', text: 'SINGLE SOURCE: ' + ag.text });
  else if (ag.level === 'single') reasons.push({ level: 'amber', text: 'SINGLE SOURCE: only one RPC endpoint; a hostile RPC can fabricate a clean-looking view. Add a second, independent endpoint.' });
  if (p.sameHost) reasons.push({ level: 'amber', text: 'both RPC URLs are on the same host: that is one source, not two' });
  for (const c of p.rpcClass || []) if (c.restricted && !c.listed) reasons.push({ level: 'amber', text: `RPC ${c.url} is not in the tiers.json rpcs[] allow-list` });
  if (info.pinned === false) reasons.push({ level: 'amber', text: 'NOT PINNED TO A BLOCK: the RPC could not serve block-pinned reads, so values may come from different blocks' });
  const age = describeAge(info.block.timestamp, p.nowSeconds);
  if (age.level !== 'ok') reasons.push({ level: 'amber', text: 'DATA AGE: ' + age.text });
  if (p.tiersProblem) reasons.push({ level: 'amber', text: 'trust list (tiers.json) problem: see warnings' });
  const level = reasons.some((r) => r.level === 'red') ? 'red' : reasons.length ? 'amber' : 'green';
  return { level, reasons, age };
}

/** Host (and port) of an RPC URL, for "same host" and short display. */
export function hostKey(url) {
  try {
    return new URL(url).host.toLowerCase();
  } catch (_) {
    return sanitizeText(String(url), 40);
  }
}
