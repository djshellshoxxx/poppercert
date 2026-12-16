// sources.js - one or two independent RPC endpoints behind the RegistryReader interface (design 10, ZA-9).
//
// A single RPC can fabricate a perfectly clean-looking view (right bytecode, invented bond state). With TWO endpoints
// the client (a) learns each head block, rejects them if they are further apart than MAX_BLOCK_SKEW, (b) pins BOTH to the
// same block (the lower of the two heads), (c) compares the block hash, the registry code hash and the global values,
// and (d) for every page of bonds compares a keccak256 "bond-state hash" of everything it decoded. Any disagreement is
// RED and nothing from the disagreeing source is shown. With one endpoint the result is "single source": amber, never
// green. Two URLs on the same host count as one source.
//
// Even two agreeing endpoints are only as independent as their origin: RPC URLs that merely arrived in a LINK are chosen by
// whoever wrote the link, so the connection verdict is capped at AMBER unless every endpoint is saved by the user locally or
// allow-listed in tiers.json rpcs[] (see assessConnection). Licence: MIT.

import { describeFailure, BlockMismatchError } from './registry.js';
import { MSG } from './tiers.js';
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
    minCommitDeposit: info.minCommitDeposit,
    maxCommitDeposit: info.maxCommitDeposit,
    lastBond: info.lastBond ? { id: info.lastBond.id, stateHash: info.lastBond.stateHash } : null,
  };
  return bytesToHex(keccak256(utf8ToBytes(canon(o))));
}

/** The registry-level values every pair of endpoints must agree on at the pinned block (code is handled separately). */
const CONSTANT_KEYS = ['chainId', 'bondCount', 'commitMaturity', 'revealWindow', 'feeSink', 'minCommitDeposit', 'maxCommitDeposit'];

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
    // An endpoint that answers a request for block N with another block is lying about what it serves: red, not "unusable".
    const mismatch = pinned.map((r) => r.status === 'rejected' && r.reason instanceof BlockMismatchError);
    if (mismatch.some(Boolean)) {
      const i = mismatch[0] ? 0 : 1;
      const other = pinned[1 - i];
      const who = i === 0 ? 'first' : 'second';
      const err = pinned[i].reason;
      const text = `The ${who} RPC endpoint answered a request for block ${common} with block ${err.returned}: it does not serve the block it claims to. One of the endpoints is wrong or lying; nothing is shown.`;
      if (other.status === 'fulfilled') return this._reject(other.value, 'BLOCK_MISMATCH', text);
      throw pinned[0].reason;
    }
    if (pinned[0].status === 'rejected') throw pinned[0].reason;
    if (pinned[1].status === 'rejected') return this._degrade(`second RPC endpoint could not serve block ${common} (${describeFailure(pinned[1].reason)})`, pinned[0].value);
    const [ia, ib] = [pinned[0].value, pinned[1].value];

    // Everything below is compared at the SAME block. A missing piece (block hash, registry code) is never "agreement":
    // it is collected as a caveat that caps the agreement at amber.
    const caveats = [];
    const codeMissing = !ia.registryCode || !ib.registryCode; // a failed eth_getCode is "unavailable", not a lie
    const bad = differing(ia, ib, codeMissing ? CONSTANT_KEYS : [...CONSTANT_KEYS, 'registryCode']);
    if (ia.block.number !== ib.block.number) bad.unshift('block number');
    if (ia.block.hash && ib.block.hash && ia.block.hash !== ib.block.hash) bad.unshift('block hash');
    if (ia.block.timestamp !== ib.block.timestamp) bad.unshift('block timestamp');
    if (bad.length) {
      return this._reject(ia, 'STATE_DISAGREE', `The two RPC endpoints return different data for block ${common}: ${bad.join(', ')}. One of them is wrong or lying; nothing is shown.`);
    }
    if (!ia.block.hash || !ib.block.hash) {
      const which = !ia.block.hash && !ib.block.hash ? 'neither endpoint returned a block hash' : !ia.block.hash ? 'the first endpoint returned no block hash' : 'the second endpoint returned no block hash';
      caveats.push({ code: 'NO_BLOCK_HASH', text: `${which} for block ${common}, so the two views of that block cannot be compared by hash` });
    }
    if (codeMissing) {
      const which = !ia.registryCode && !ib.registryCode ? 'either endpoint' : !ia.registryCode ? 'the first endpoint' : 'the second endpoint';
      caveats.push({ code: 'CODE_UNAVAILABLE', text: `the registry code could not be fetched from ${which} (network or RPC error), so it was not cross-checked; retry` });
    }

    // Registry-level cross-check beyond the header: the state hash of the LAST bond. Bond data in general is compared per
    // bond when it is opened, but on #/hunt no bond is ever opened, so one real bond is compared here at connect time.
    let lastBond = null;
    const count = ia.bondCount;
    if (typeof count === 'bigint' && count > 0n) {
      const rs = await Promise.allSettled([p.loadBonds([count]), s.loadBonds([count])]);
      if (rs[0].status === 'rejected') throw rs[0].reason;
      if (rs[1].status === 'rejected') return this._degrade(`second RPC endpoint could not serve bond #${count} (${describeFailure(rs[1].reason)})`, ia);
      const [da, db] = [viewDigest(rs[0].value[0]), viewDigest(rs[1].value[0])];
      if (da !== db) {
        return this._reject(ia, 'LAST_BOND_DISAGREE', `The two RPC endpoints return different data for the last bond (#${count}) at block ${common}: state hash ${shortHash(da)} vs ${shortHash(db)}. One of them is wrong or lying; nothing is shown.`);
      }
      lastBond = { id: count, stateHash: da };
    }

    const info = { ...ia, lastBond };
    this.stateHash = infoDigest(info);
    const compared = `headers, registry code and registry constants agree${lastBond ? `, and so does the last bond (#${lastBond.id})` : ''}; bond data is checked per bond when opened`;
    if (caveats.length) {
      this.agreement = { level: 'amber', code: 'PARTIAL_CHECK', caveats: caveats.map((c) => c.code), text: `2 RPC endpoints at block ${common} agree on what could be compared, but ${caveats.map((c) => c.text).join('; ')}; bond data is checked per bond when opened` };
    } else {
      this.agreement = { level: 'ok', code: 'AGREE', text: `2 RPC endpoints agree on block ${common}: ${compared}` };
    }
    return { ...info, sources: 2, agreement: this.agreement, stateHash: this.stateHash };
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

/** Reason shown when an RPC endpoint is neither saved by the user nor allow-listed (it arrived in a link). */
export const RPC_FROM_LINK_TEXT = 'RPCs come from the link: not verified by you; save them or add them to tiers.json rpcs[] to trust';

/**
 * Pure verdict for the status panel and the badge. GREEN needs all of: the right chain, a recognised registry, two
 * agreeing endpoints (nothing missing from the cross-check), BOTH endpoints trusted (saved locally by the user, or listed in
 * the tiers.json rpcs[] allow-list: an RPC that merely arrived in a link caps the verdict at amber), fresh data and a clean
 * trust list. Each reason carries a stable `code` where a caller (the badge) needs to react to it.
 * @param {{info: object, settings: {rpc: string, rpc2: string|null, chainId: bigint}, regAssess: {known: boolean, flags?: Array<{code: string}>},
 *          rpcClass: Array<{url: string, restricted: boolean, listed: boolean, saved?: boolean}>, nowSeconds: bigint, tiersProblem?: boolean,
 *          sameHost?: boolean}} p `rpcClass` has ONE entry per endpoint in use; `saved` = the user saved this URL locally.
 *          A missing or short `rpcClass` counts as "provenance unknown": amber.
 * @returns {{level: 'green'|'amber'|'red', reasons: Array<{level: 'red'|'amber', text: string, code?: string}>}}
 */
export function assessConnection(p) {
  const reasons = [];
  const add = (level, text, code) => reasons.push(code ? { level, text, code } : { level, text });
  const { info, settings, regAssess } = p;
  if (info.chainId !== settings.chainId) add('red', `CHAIN MISMATCH: the RPC reports chain ${info.chainId}, you expected ${settings.chainId}`, 'CHAIN_MISMATCH');
  if (!regAssess || !regAssess.known) {
    // Three different situations, three different words: the code lookup FAILED (transient, amber, retry), there is genuinely
    // NO code at the address (red, wrong address or chain), or there is code that no pinned entry matches (red).
    const flagCodes = new Set(((regAssess && regAssess.flags) || []).map((f) => f.code));
    const rc = info.registryCode;
    const unavailable = flagCodes.has('CODE_UNAVAILABLE') || (!flagCodes.has('NO_REGISTRY_CODE') && !flagCodes.has('UNKNOWN_REGISTRY') && (rc === null || rc === undefined));
    const none = !unavailable && (flagCodes.has('NO_REGISTRY_CODE') || (!flagCodes.has('UNKNOWN_REGISTRY') && rc && rc.size === 0));
    if (unavailable) add('amber', MSG.CODE_UNAVAILABLE, 'CODE_UNAVAILABLE');
    else if (none) add('red', MSG.NO_REGISTRY_CODE, 'NO_REGISTRY_CODE');
    else add('red', 'registry not recognised: its bytecode, chain and address do not match a pinned entry in tiers.json', 'UNKNOWN_REGISTRY');
  }
  const ag = info.agreement;
  if (ag.level === 'red') add('red', 'RPC SOURCES DISAGREE: ' + ag.text, 'SOURCES_DISAGREE');
  else if (ag.level === 'amber') add('amber', (ag.code === 'SECOND_RPC_FAILED' ? 'SINGLE SOURCE: ' : 'NOT FULLY CROSS-CHECKED: ') + ag.text, ag.code === 'SECOND_RPC_FAILED' ? 'SINGLE_SOURCE' : 'PARTIAL_CHECK');
  else if (ag.level === 'single') add('amber', 'SINGLE SOURCE: only one RPC endpoint; a hostile RPC can fabricate a clean-looking view. Add a second, independent endpoint.', 'SINGLE_SOURCE');
  // Provenance of the endpoints. Not-listed under a non-empty rpcs[] allow-list is a separate, older amber reason.
  const rpcs = p.rpcClass || [];
  const need = Math.max(Number(info.sources) || 1, settings && settings.rpc2 ? 2 : 1);
  if (rpcs.length < need || rpcs.some((c) => !(c.listed || c.saved))) add('amber', RPC_FROM_LINK_TEXT, 'RPC_FROM_LINK');
  if (p.sameHost) add('amber', 'both RPC URLs are on the same host: that is one source, not two', 'SAME_HOST');
  for (const c of rpcs) if (c.restricted && !c.listed) add('amber', `RPC ${c.url} is not in the tiers.json rpcs[] allow-list`, 'RPC_NOT_LISTED');
  if (info.pinned === false) add('amber', 'NOT PINNED TO A BLOCK: the RPC could not serve block-pinned reads, so values may come from different blocks', 'NOT_PINNED');
  const age = describeAge(info.block.timestamp, p.nowSeconds);
  if (age.level !== 'ok') add('amber', 'DATA AGE: ' + age.text, 'DATA_AGE');
  if (p.tiersProblem) add('amber', 'trust list (tiers.json) problem: see warnings', 'TIERS_PROBLEM');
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
