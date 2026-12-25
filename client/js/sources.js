// sources.js - one or two independent RPC endpoints behind the RegistryReader interface (design 10, ZA-9).
//
// A single RPC can fabricate a perfectly clean-looking view (right bytecode, invented bond state). With TWO endpoints
// the client (a) learns each head block, rejects them if they are further apart than MAX_BLOCK_SKEW, (b) pins BOTH to the
// same block (the lower of the two heads), (c) compares the block hash, the registry code hash and the global values,
// and (d) for every page of bonds compares a keccak256 "bond-state hash" of everything it decoded. Any disagreement is
// RED and nothing from the disagreeing source is shown (one exception: answers of contracts that a bond creator chose, see
// below). With one endpoint the result is "single source": amber, never green. Two URLs on the same host count as one source.
//
// Even two agreeing endpoints are only as independent as their origin: RPC URLs that merely arrived in a LINK are chosen by
// whoever wrote the link, so the connection verdict is capped at AMBER unless every endpoint is saved by the user locally or
// allow-listed in tiers.json rpcs[] (see assessConnection).
//
// Only an ANSWER can be a lie. A read that failed with a transport or RPC error on either endpoint (timeout, HTTP error, a
// node-side error such as "rate limited" or "header not found"; everything except an EVM revert) says nothing about the
// chain, so the value is "could not be cross-checked": amber, never red (see compareViews). Two answers that differ, a revert
// against a value included, are red.
//
// The creator of a bond chooses its vault and token, and so the answers of asset(), decimals(), symbol() and slashableAssets: megabytes,
// nothing for as long as the node lets them run, or another answer for each node (by its gas cap, or by the base fee it shows in an
// eth_call). Such an answer must not cost anyone the other bonds, so it is kept to the bond it belongs to. A token that cannot be read is
// unknown and "not cross-checked" (keepTokenApart). Two different answers of such a contract prove nothing about the endpoints: the value of
// neither is shown, the bond says so (`disputed`, see creatorParts), and the session goes on. Any other difference is red. Licence: MIT.

import { describeFailure, BlockMismatchError, isTransientError } from './registry.js';
import { RpcError } from './rpc.js';
import { AbiError } from './abi.js';
import { MSG } from './tiers.js';
import { keccak256 } from './keccak.js';
import { bytesToHex, utf8ToBytes } from './bytes.js';
import { formatDuration, sanitizeText } from './format.js';
import { agreeYieldReads } from './yield-reads.js';
import { computeMetrics } from './metrics.js';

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

/**
 * The parts of a view that a cross-check compares, each as a canonical string, or `undefined` when that part could not be
 * read from this endpoint because of a transport or RPC error (`v.transient`, set by RegistryReader). A part that depends
 * on another is unavailable when what it depends on is: nothing about a bond can be said when getBond itself failed, a
 * claim check needs the verifier code.
 */
function viewParts(v) {
  const t = new Set(v.transient || []);
  const ek = v.errorKinds || {};
  const out = (...names) => names.some((n) => t.has(n));
  const c = (x) => (x ? { hash: x.hash, size: x.size } : null);
  const part = (unavailable, value, errKey) => {
    if (unavailable) return undefined;
    const kind = errKey && Object.prototype.hasOwnProperty.call(ek, errKey) ? ek[errKey] : null;
    return kind ? 'err:' + kind : canon(value);
  };
  return {
    bond: part(out('getBond'), v.bond, 'getBond'),
    scs: part(out('survivalCapitalSeconds'), v.scs, 'survivalCapitalSeconds'),
    slashable: part(out('slashableAssets'), v.slashable, 'slashableAssets'),
    challenged: part(out('isChallenged'), v.challenged, 'isChallenged'),
    verifierCode: part(out('getBond', 'verifierCode'), c(v.verifierCode)),
    vaultCode: part(out('getBond', 'vaultCode'), c(v.vaultCode)),
    token: part(out('getBond', 'token'), v.token ? { asset: v.token.asset, vaultAsset: v.token.vaultAsset, decimals: v.token.decimals, symbolRaw: v.token.symbolRaw, ok: v.token.problem === null } : null),
    claim: part(out('getBond', 'verifierCode', 'claim'), v.claim ? { kind: v.claim.kind, validated: v.claim.validated, targetCodeMatches: v.claim.targetCodeMatches } : null),
  };
}

/** The parts compareViews would compare for this view (`claim` only exists when the caller asked for claim checks). */
function comparableParts(v) {
  const noClaim = !v.claim && !(v.transient || []).includes('claim');
  return Object.keys(viewParts(v)).filter((k) => !(k === 'claim' && noClaim));
}

/**
 * Compare two endpoints' views of the same bond part by part. `differing` are parts both endpoints answered differently
 * (red: one of them is wrong or lying; but see creatorParts); `unavailable` are parts that could not be read from at least one endpoint
 * because of a transport or RPC error and so were NOT compared (amber: "could not cross-check", never a lie). A part that
 * is unavailable never hides a difference in the parts that were compared.
 * @returns {{differing: string[], unavailable: string[]}}
 */
export function compareViews(a, b) {
  const pa = viewParts(a);
  const pb = viewParts(b);
  const differing = [];
  const unavailable = [];
  // `claim` exists only when the caller asked for claim checks; with no claim on either side there is nothing it could not read.
  const noClaim = !a.claim && !b.claim && !(a.transient || []).includes('claim') && !(b.transient || []).includes('claim');
  for (const k of Object.keys(pa)) {
    if (k === 'claim' && noClaim) continue;
    if (pa[k] === undefined || pb[k] === undefined) unavailable.push(k);
    else if (pa[k] !== pb[k]) differing.push(k);
  }
  return { differing, unavailable };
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
    slashFeeBps: info.slashFeeBps ?? null,
    yieldFeeBps: info.yieldFeeBps ?? null,
    maxTrancheBps: info.maxTrancheBps ?? null,
    lastBond: info.lastBond ? { id: info.lastBond.id, stateHash: info.lastBond.stateHash } : null,
  };
  return bytesToHex(keccak256(utf8ToBytes(canon(o))));
}

/** The registry-level values every pair of endpoints must agree on at the pinned block (code is handled separately). */
const CONSTANT_KEYS = [
  'chainId', 'bondCount', 'commitMaturity', 'revealWindow', 'feeSink', 'minCommitDeposit', 'maxCommitDeposit',
  'slashFeeBps', 'yieldFeeBps', 'maxTrancheBps',
];

function differing(a, b, keys) {
  return keys.filter((k) => canon(a[k]) !== canon(b[k]));
}

/**
 * Which of the `parts` that differ between two views of a bond can a contract chosen by its creator make differ on two honest endpoints (see
 * the header)? The token, and the value the vault reports through slashableAssets. That the registry itself reverts on one endpoint only
 * is not the vault's doing (a vault that fails is `ok: false`, an answer), and no such contract is asked about the other parts.
 */
function creatorParts(parts, a, b) {
  return parts.filter((k) => k === 'token' || (k === 'slashable' && a.slashable && b.slashable));
}

/**
 * Gas of every token read: 500,000, what the registry itself gives a view of the vault, and the base cost of a call. The same amount on every
 * endpoint, or a token could answer by the gas cap of the node. For this gas a contract cannot return more than 0.5 MB, and a batch of two
 * such answers is below the size limit of RpcClient.
 */
const TOKEN_READ_GAS = '0x' + (530_000).toString(16);
/** How nodes (geth, revm and others) word a call that the called contract brought to a halt. Anything else counts as the node's failure. */
const EVM_HALT = /out ?of ?gas|memoryoog|gas uint64 overflow|opcode|not ?activated|invalid ?jump|stack ?(?:underflow|overflow|limit)|return ?data out|out ?of ?offset/i;
/** `failure` kinds of a token read that a contract can cause on every endpoint: too much data, no answer in time, a halt. */
const CONTRACT_FAILURES = new Set(['size', 'timeout', 'halt']);

/** The same client, but each eth_call carries TOKEN_READ_GAS; `failed` gets every error that is not an answer. */
function tokenRpc(rpc, failed) {
  const batch = async (calls) => {
    const rs = await rpc.batch(calls.map((c) => ({ ...c, params: [{ ...c.params[0], gas: TOKEN_READ_GAS }, ...c.params.slice(1)] })));
    for (const r of rs) if (!r.ok && isTransientError(r.error)) failed.push(r.error);
    return rs;
  };
  return Object.create(rpc, { batch: { value: batch } });
}

/**
 * The same reader, but the token is read with a fixed amount of gas, and a token read that fails as a whole (an answer over the size limit, a
 * timeout, a lost connection) leaves the token of that bond unknown instead of failing the load of every bond asked for with it. A read that
 * failed says nothing about the chain, so the result is `transient` like any other: listed as not compared, never as equal or different.
 * `failure` is the kind of the RpcError, or 'halt' when the called contract ended every failed call itself.
 */
function keepTokenApart(reader) {
  const tokenInfo = async (vault, pinnedAsset = null) => {
    const failed = [];
    try {
      const info = await Object.create(reader, { rpc: { value: tokenRpc(reader.rpc, failed) } }).tokenInfo(vault, pinnedAsset);
      return failed.length && failed.every((e) => e.kind === 'rpc' && EVM_HALT.test(e.message)) ? { ...info, failure: 'halt' } : info;
    } catch (e) {
      if (!isTransientError(e)) throw e;
      const why = `asset(), decimals() or symbol() could not be read (${describeFailure(e)})`;
      return { ...unknownToken(pinnedAsset, why), transient: true, failure: e.kind };
    }
  };
  return Object.create(reader, { tokenInfo: { value: tokenInfo } });
}

/** Token data of a bond when nothing but the asset pinned in the bond is known. */
function unknownToken(asset, why) {
  return { asset, vaultAsset: null, decimals: null, symbol: null, symbolRaw: null, transient: false, problem: `Token metadata problem: ${why} - amounts shown in raw units` };
}

/**
 * Two endpoints answered `parts` (see creatorParts) of a bond differently: take the value of the primary back, so that neither is shown, and
 * say why. The view then looks like one whose read failed, plus `disputed`. The token object can be shared with other views: replace it.
 */
function dispute(view, other, parts, now) {
  view.disputed = parts;
  if (parts.includes('token')) {
    const fields = [['vaultAsset', 'vault.asset()'], ['decimals', 'decimals()'], ['symbolRaw', 'symbol()']]
      .filter(([k]) => view.token[k] !== other.token[k]).map(([, name]) => name);
    view.token = unknownToken(view.bond.asset.toLowerCase(), `the two RPC endpoints differ about ${fields.join(', ')} (contracts that the creator of this bond chose can answer each node differently, or one endpoint is wrong or lying)`);
    view.tokenProblem = view.token.problem;
  }
  if (parts.includes('slashable')) {
    view.slashable = null;
    view.errors.push('slashableAssets: the two RPC endpoints differ (the vault, which the creator of this bond chose, can answer each node differently, or one endpoint is wrong or lying)');
    if (view.metrics) view.metrics = computeMetrics(view.bond, now, false, 0n);
    delete view.yieldReads; // they were computed from the value that is taken back
  }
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
  get registryCode() {
    return this.primary.registryCode;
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
      throw err;
    }
    if (pinned[0].status === 'rejected') throw pinned[0].reason;
    if (pinned[1].status === 'rejected') return this._degrade(`second RPC endpoint could not serve block ${common} (${describeFailure(pinned[1].reason)})`, pinned[0].value);
    const [ia, ib] = [pinned[0].value, pinned[1].value];

    // Everything below is compared at the SAME block. A missing piece (block hash, registry code) is never "agreement":
    // it is collected as a caveat that caps the agreement at amber.
    const caveats = [];
    const codeMissing = !ia.registryCode || !ib.registryCode; // a failed eth_getCode is "unavailable", not a lie
    // Likewise a registry constant whose read failed with a transport / RPC error on either endpoint: it cannot be compared,
    // which is "not cross-checked" (amber), not a disagreement. A revert on one side against a value on the other is an answer
    // and still compares as different (red).
    const unreadable = CONSTANT_KEYS.filter((k) => (ia.unreadable || []).includes(k) || (ib.unreadable || []).includes(k));
    const comparable = CONSTANT_KEYS.filter((k) => !unreadable.includes(k));
    const bad = differing(ia, ib, codeMissing ? comparable : [...comparable, 'registryCode']);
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
    if (unreadable.length) {
      const which = whichSide((ia.unreadable || []).length > 0, (ib.unreadable || []).length > 0);
      caveats.push({ code: 'CONSTANTS_UNAVAILABLE', text: `${unreadable.join(', ')} could not be read from ${which} (network or RPC error), so ${unreadable.length > 1 ? 'they were' : 'it was'} not cross-checked; retry` });
    }

    // Registry-level cross-check beyond the header: the state hash of the LAST bond. Bond data in general is compared per
    // bond when it is opened, but on #/hunt no bond is ever opened, so one real bond is compared here at connect time.
    let lastBond = null;
    const count = ia.bondCount;
    if (typeof count === 'bigint' && count > 0n) {
      const rs = await Promise.allSettled([p, s].map((r) => keepTokenApart(r).loadBonds([count])));
      if (rs[0].status === 'rejected') throw rs[0].reason;
      if (rs[1].status === 'rejected') {
        if (!isTransientError(rs[1].reason)) throw rs[1].reason;
        return this._degrade(`second RPC endpoint could not serve bond #${count} (${describeFailure(rs[1].reason)})`, ia);
      }
      const [va, vb] = [rs[0].value[0], rs[1].value[0]];
      const cmp = compareViews(va, vb);
      const disputed = creatorParts(cmp.differing, va, vb);
      if (cmp.differing.length > disputed.length) {
        const [da, db] = [viewDigest(va), viewDigest(vb)];
        return this._reject(ia, 'LAST_BOND_DISAGREE', `The two RPC endpoints return different data for the last bond (#${count}) at block ${common}: ${cmp.differing.join(', ')} differ (state hash ${shortHash(da)} vs ${shortHash(db)}). One of them is wrong or lying; nothing is shown.`);
      }
      if (disputed.length) {
        caveats.push({ code: 'LAST_BOND_DISPUTED', text: `they differ about the last bond (#${count}): ${disputed.join(', ')} (contracts that the creator of that bond chose can answer each node differently, or one endpoint is wrong or lying); it is not shown for that bond, and other bonds are not affected` });
      }
      if (cmp.unavailable.length) {
        // What could be compared agrees; the rest could not be read from one endpoint. Not a lie: "could not cross-check".
        const which = whichSide((va.transient || []).length > 0, (vb.transient || []).length > 0);
        // Only the token is missing, and on both endpoints for a reason that lies with the contract: a fact about that bond, not about this
        // connection. One endpoint alone that cannot read it is a fact about the endpoint.
        const chosen = cmp.unavailable.join() === 'token' && [va, vb].every((v) => v.token && CONTRACT_FAILURES.has(v.token.failure));
        const why = chosen
          ? '(a contract that the creator of that bond chose answered with too much data, not in time or not at all); other bonds are not affected'
          : '(network or RPC error); retry';
        caveats.push({ code: 'LAST_BOND_UNAVAILABLE', bondOnly: chosen, text: `the last bond (#${count}) could not be fully cross-checked: ${cmp.unavailable.join(', ')} could not be read from ${which} ${why}` });
      }
      if (!cmp.differing.length && !cmp.unavailable.length) lastBond = { id: count, stateHash: viewDigest(va) };
    }

    const info = { ...ia, lastBond };
    this.stateHash = infoDigest(info);
    const names = caveats.map((c) => c.code);
    const texts = caveats.map((c) => c.text).join('; ');
    if (caveats.every((c) => c.bondOnly)) {
      const last = lastBond ? `, and so does the last bond (#${lastBond.id})` : '';
      this.agreement = { level: 'ok', code: 'AGREE', caveats: names, text: `2 RPC endpoints agree on block ${common}: headers, registry code and registry constants agree${last}${texts && '; ' + texts}; bond data is checked per bond when opened` };
    } else {
      const agreed = names.includes('LAST_BOND_DISPUTED') ? 'everything else that could be compared' : 'what could be compared';
      this.agreement = { level: 'amber', code: 'PARTIAL_CHECK', caveats: names, text: `2 RPC endpoints at block ${common} agree on ${agreed}, but ${texts}; bond data is checked per bond when opened` };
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
   * Load bonds from every active endpoint and compare them part by part (compareViews). Returns the primary's views, each
   * tagged with `stateHash` (the bond-state hash of what is shown), `sources` (endpoints consulted), `unchecked` (names of the parts
   * the endpoints do NOT agree on: a read failed with a transport or RPC error on at least one of them, or the part is disputed) and
   * `disputed` (those that both answered, differently; see creatorParts).
   *
   *  * two ANSWERS that differ (a revert against a value included) are a real disagreement: the session turns RED
   *    (BOND_DISAGREE) and a SourceDisagreement is thrown; nothing is shown. It stays red until the next connect;
   *  * two answers that differ only in creatorParts concern that bond alone: these values are withheld (see dispute), the rest is shown;
   *  * a part that could not be read is "could not cross-check": amber, listed in `unchecked`, never a disagreement and never
   *    green (assessBond raises PARTIAL_CROSS_CHECK), and it is retried the next time the bond is loaded (nothing that
   *    failed is cached, see RegistryReader).
   * A second endpoint whose whole batch fails with a transport error is the same thing for every part (the primary alone is
   * shown, amber); a failure of the primary is thrown. The token reads are the exception on both: see keepTokenApart.
   */
  async loadBonds(ids, opts = {}) {
    if (this.agreement.level === 'red') throw new SourceDisagreement(this.agreement.text, this.agreement);
    const settled = await Promise.allSettled(this.active.map((r) => keepTokenApart(r).loadBonds(ids, opts)));
    if (settled[0].status === 'rejected') throw settled[0].reason;
    for (let k = 1; k < settled.length; k++) {
      if (settled[k].status === 'rejected' && !isTransientError(settled[k].reason)) throw settled[k].reason;
    }
    const primary = settled[0].value;
    const n = this.active.length;
    for (let i = 0; i < primary.length; i++) {
      primary[i].sources = n;
      primary[i].disputed = [];
      const unchecked = new Set();
      for (let k = 1; k < n; k++) {
        if (settled[k].status === 'rejected') {
          for (const part of comparableParts(primary[i])) unchecked.add(part);
          continue;
        }
        const other = settled[k].value[i];
        const cmp = compareViews(primary[i], other);
        const disputed = creatorParts(cmp.differing, primary[i], other);
        if (cmp.differing.length > disputed.length) {
          const text = `The two RPC endpoints return different data for bond #${primary[i].id} at block ${this.block.number}: ${cmp.differing.join(', ')} differ (state hash ${shortHash(viewDigest(primary[i]))} vs ${shortHash(viewDigest(other))}). One of them is wrong or lying; nothing is shown.`;
          this._red('BOND_DISAGREE', text, { bondId: primary[i].id });
          throw new SourceDisagreement(text, this.agreement);
        }
        if (disputed.length) dispute(primary[i], other, disputed, this.block.timestamp);
        for (const part of [...disputed, ...cmp.unavailable]) unchecked.add(part);
      }
      primary[i].stateHash = viewDigest(primary[i]);
      agreeYieldReads(primary[i], settled.slice(1).map((s) => (s.status === 'fulfilled' ? s.value[i] : null))); // vault reads must agree on every endpoint or are dropped
      primary[i].unchecked = [...unchecked];
    }
    return primary;
  }

  /**
   * Call a single-result read on every active endpoint and require exact agreement (H3):
   * - refuses if the session is already RED;
   * - uses Promise.allSettled so a deterministic revert or AbiError on one endpoint against a value on another
   *   is flagged RED SourceDisagreement (not silently downgraded to a plain error);
   * - rethrows transient transport/RPC errors (or unexpected non-answer errors) without turning the session RED.
   */
  async _agreeCall(call, code, text) {
    if (this.agreement.level === 'red') throw new SourceDisagreement(this.agreement.text, this.agreement);
    const settled = await Promise.allSettled(this.active.map(call));
    const isDeterministicAnswerError = (e) => (e instanceof RpcError && e.kind === 'revert') || e instanceof AbiError;
    const nonAnswer = settled.find((r) => r.status === 'rejected' && !isDeterministicAnswerError(r.reason));
    if (nonAnswer) throw nonAnswer.reason;
    const ok = settled.filter((r) => r.status === 'fulfilled');
    const bad = settled.filter((r) => r.status === 'rejected');
    if (ok.length === 0) {
      // Every active endpoint rejected deterministically: if one reverted and another returned undecodable ABI, they still disagree.
      const hasRevert = bad.some((r) => r.reason instanceof RpcError && r.reason.kind === 'revert');
      const hasAbi = bad.some((r) => r.reason instanceof AbiError);
      if (hasRevert && hasAbi) {
        this._red(code, text);
        throw new SourceDisagreement(text, this.agreement);
      }
      throw bad[0].reason;
    }
    if (bad.length > 0) {
      this._red(code, text);
      throw new SourceDisagreement(text, this.agreement);
    }
    const first = canon(ok[0].value);
    if (ok.some((r) => canon(r.value) !== first)) {
      this._red(code, text);
      throw new SourceDisagreement(text, this.agreement);
    }
    return ok[0].value;
  }

  /** registry.commitHashOf from every active endpoint; they must agree. */
  async commitHashOnChain(...args) {
    return this._agreeCall(
      (r) => r.commitHashOnChain(...args),
      'COMMIT_DISAGREE',
      'The two RPC endpoints returned different commit hashes.',
    );
  }

  /** registry.getCommit(hunter, commitHash) from every active endpoint; they must agree. */
  async getCommit(hunter, commitHash) {
    return this._agreeCall(
      (r) => r.getCommit(hunter, commitHash),
      'COMMIT_RECORD_DISAGREE',
      'The two RPC endpoints returned different commit records.',
    );
  }
}

function shortHash(h) {
  return h.slice(0, 10) + '...' + h.slice(-4);
}

/** Which endpoint(s) a read failed on, for caveat text. */
function whichSide(first, second) {
  return first && second ? 'either endpoint' : first ? 'the first endpoint' : 'the second endpoint';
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
 * The order in which assessConnection lists its reasons (a reason has one of these `code`s; at most one of the registry
 * codes and one of the agreement codes appears, RPC_NOT_LISTED once per endpoint). The order is stable and documented here
 * and in the README; it is the order of the banners. It is NOT the order of severity: an amber reason can come before a
 * red one, which is why the headline is chosen by connectionHeadline and not by position.
 */
export const CONNECTION_REASON_ORDER = Object.freeze([
  'CHAIN_MISMATCH',
  'CODE_UNAVAILABLE', 'NO_REGISTRY_CODE', 'UNKNOWN_REGISTRY', // the registry (one of these three)
  'SOURCES_DISAGREE', 'PARTIAL_CHECK', 'SINGLE_SOURCE', // the agreement of the endpoints (one of these three)
  'RPC_FROM_LINK', 'SAME_HOST', 'RPC_NOT_LISTED', 'NOT_PINNED', 'DATA_AGE', 'TIERS_PROBLEM',
]);

/**
 * Headline of a non-green verdict: when the verdict is red it is the first RED reason (an amber reason that happens to be
 * listed earlier, say "code unavailable", must never sit above the red "sources disagree" that makes the verdict red);
 * otherwise the first reason. null when there is nothing to say (green).
 */
export function connectionHeadline(level, reasons) {
  if (!reasons.length) return null;
  const first = level === 'red' ? reasons.find((r) => r.level === 'red') : reasons[0];
  return (first || reasons[0]).text;
}

/**
 * Pure verdict for the status panel and the badge. GREEN needs all of: the right chain, a recognised registry, two
 * agreeing endpoints (nothing missing from the cross-check), BOTH endpoints trusted (saved locally by the user, or listed in
 * the tiers.json rpcs[] allow-list: an RPC that merely arrived in a link caps the verdict at amber), fresh data and a clean
 * trust list. Each reason carries a stable `code` where a caller (the badge) needs to react to it.
 * @param {{info: object, settings: {rpc: string, rpc2: string|null, chainId: bigint}, regAssess: {known: boolean, flags?: Array<{code: string}>},
 *          rpcClass: Array<{url: string, restricted: boolean, listed: boolean, saved?: boolean}>, nowSeconds: bigint, tiersProblem?: boolean,
 *          sameHost?: boolean}} p `rpcClass` has ONE entry per endpoint in use; `saved` = the user saved this URL locally.
 *          A missing or short `rpcClass` counts as "provenance unknown": amber.
 * @returns {{level: 'green'|'amber'|'red', reasons: Array<{level: 'red'|'amber', text: string, code?: string}>, headline: string|null, age: object}}
 *          `reasons` follow CONNECTION_REASON_ORDER; `headline` is connectionHeadline(level, reasons).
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
  return { level, reasons, headline: connectionHeadline(level, reasons), age };
}

/** Decode IPv4-mapped IPv6 addresses (`::ffff:7f00:1`, `::ffff:127.0.0.1`, etc.) into dotted IPv4, or null. */
function decodeIpv4MappedIpv6(bareIpv6) {
  const hexMatch = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bareIpv6);
  if (hexMatch) {
    const hi = parseInt(hexMatch[1], 16);
    const lo = parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  const dotMatch = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(bareIpv6);
  if (dotMatch) return dotMatch[1];
  return null;
}

/**
 * Canonical host key of an RPC URL for same-operator / same-host detection (M1):
 *  - lowercases and strips trailing DNS dots;
 *  - decodes IPv4-mapped IPv6 (`[::ffff:xxxx:yyyy]` / `[::ffff:a.b.c.d]`) to dotted IPv4;
 *  - collapses loopback aliases (`localhost`, `127.0.0.1`, `[::1]`, `[::ffff:7f00:1]`, `[::ffff:127.0.0.1]`)
 *    to canonical `127.0.0.1[:port]`.
 * Ports are omitted on non-loopback hosts so `https://rpc.example.com` and `https://rpc.example.com:8443`
 * are treated as the same host; distinct ports are allowed ONLY on loopback.
 */
export function hostKey(url) {
  try {
    const u = new URL(String(url).trim());
    const rawHost = u.hostname.toLowerCase().replace(/\.+$/, '');
    const isBracketed = rawHost.startsWith('[') && rawHost.endsWith(']');
    const bare = isBracketed ? rawHost.slice(1, -1) : rawHost;
    const mappedV4 = isBracketed ? decodeIpv4MappedIpv6(bare) : null;
    const canonical = mappedV4 || (isBracketed ? `[${bare}]` : bare);

    const isLoopback =
      canonical === 'localhost' ||
      canonical === '127.0.0.1' ||
      canonical === '[::1]' ||
      canonical === '[0:0:0:0:0:0:0:1]';

    if (isLoopback) {
      const effectivePort = u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '');
      return effectivePort ? `127.0.0.1:${effectivePort}` : '127.0.0.1';
    }
    return canonical;
  } catch (_) {
    return sanitizeText(String(url), 40);
  }
}
