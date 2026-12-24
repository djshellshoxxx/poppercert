// registry.js - read-only access to a PopperRegistry deployment through an RpcClient. Everything is eth_call /
// eth_getCode; there is no signer and no transaction path anywhere in this client. Bytecode hashes are
// computed locally with keccak.js (the RPC's word is never trusted for a hash). Licence: MIT.

import { encodeCall, decodeOutputs, describeRevert, AbiError, decode } from './abi.js';
import { REGISTRY_ABI, REGISTRY_ERRORS, VAULT_ABI, TOKEN_ABI, VERIFIER_ABI } from './registry-abi.js';
import { RpcError } from './rpc.js';
import { keccak256 } from './keccak.js';
import { hexToBytes, bytesToHex, isHex } from './bytes.js';
import { validDecimals, sanitizeLine, safeSymbol } from './format.js';
import { shortAddress, toChecksumAddress } from './address.js';
import { computeMetrics } from './metrics.js';
import { decodeClaim } from './claims.js';
import { attachYieldReads } from './yield-reads.js';

const fnOf = (abi, name) => {
  const f = abi.find((i) => i.type === 'function' && i.name === name);
  if (!f) throw new Error('ABI function missing: ' + name);
  return f;
};

const URL_RUN = 8;

/** Does `text` hold 8 characters in a row of what follows the scheme in one of `urls`? A key that a length limit cut short is found too. */
function repeatsUrl(text, urls) {
  const low = text.toLowerCase();
  return urls.some((u) => {
    const at = u.indexOf('://');
    const rest = at < 0 ? '' : u.slice(at + 3).toLowerCase();
    for (let i = 0; i + URL_RUN <= rest.length; i++) if (low.includes(rest.slice(i, i + URL_RUN))) return true;
    return false;
  });
}

/**
 * Short, safe, human text for any failure: at most 120 characters, one line, no bidi / zero-width / combining
 * characters. Messages can carry text chosen by a hostile RPC or contract, so EVERY return path is sanitised.
 * `urls` (any strings; the tools pass their arguments) are the RPC URLs in use: a node may quote its own URL, API key included, and such a
 * text is not shown.
 */
export function describeFailure(e, urls = []) {
  if (e instanceof RpcError) {
    if (e.kind === 'revert') return describeRevert(e.data, REGISTRY_ERRORS);
    return repeatsUrl(e.message, urls) ? 'the RPC answered with an error that repeats its URL, so the text is not shown: the URL can hold a key' : sanitizeLine(e.message, 120);
  }
  if (e instanceof AbiError) return sanitizeLine('malformed return data (' + e.code + ')', 120);
  return sanitizeLine(e && e.message ? e.message : String(e), 120);
}

/**
 * The reads behind the status of a commit that only one of two endpoints answered: the other one alone would decide when to reveal. Other
 * gaps do not count: anyone can make the last bond, or the vault of a bond, unreadable (LAST_BOND_UNAVAILABLE).
 * @param {{caveats?: string[]}|null} agreement of Sources.connect
 * @param {{unchecked?: string[]}} view of Sources.loadBonds
 * @returns {string[]} their names, empty when all of them were compared
 */
export function uncheckedReads(agreement, view) {
  const caveats = agreement?.caveats ?? [];
  return [
    ...(caveats.includes('CONSTANTS_UNAVAILABLE') ? ['registry constants'] : []),
    ...(caveats.includes('CODE_UNAVAILABLE') ? ['registry code'] : []),
    ...(view.unchecked ?? []).filter((k) => k === 'bond' || k === 'verifierCode'),
  ];
}

/**
 * Did this read fail for a reason that says nothing about the chain? A timeout, network or HTTP failure, an oversized or
 * malformed JSON-RPC envelope, or a node-side error ("rate limited", "header not found") is TRANSIENT: the value is unknown,
 * not different. An EVM revert is the node's own deterministic answer to the call, and a return value that does not decode
 * is an answer too; two honest nodes at the same block give the same one, so a difference there is a real disagreement.
 * The cross-check (sources.js) treats a transient failure as "could not cross-check" (amber) and only answers that differ
 * as a lie (red).
 */
export function isTransientError(e) {
  return e instanceof RpcError && e.kind !== 'revert';
}

/**
 * The account an EIP-7702 delegation points at, or null for any other code. Exactly the test that makes createBond revert DelegatedVerifier
 * (PopperRegistry._isDelegated): 23 bytes that start with 0xef0100. The key of such an account can replace the code at any time.
 */
const delegateOf = (code) => (code.length === 23 && code[0] === 0xef && code[1] === 0x01 && code[2] === 0x00 ? bytesToHex(code.subarray(3)) : null);

/** keccak-256 of runtime code returned by eth_getCode, computed here. Returns {hash, size}, and `delegate` when the code is an EIP-7702 delegation. */
export function hashCode(codeHex) {
  if (!isHex(codeHex)) throw new RpcError('shape', 'code is not hex');
  const bytes = hexToBytes(codeHex, 1 << 20);
  const delegate = delegateOf(bytes);
  return { hash: bytesToHex(keccak256(bytes)), size: bytes.length, ...(delegate === null ? {} : { delegate }) };
}

/** Why createBond refuses this verifier code (a hashCode result), or null. The registry checks code and delegation of the verifier, only code of the vault. */
export function verifierCodeProblem(code) {
  if (code.size === 0) return 'no contract code at the verifier address on this chain (createBond would revert NotAContract)';
  if (code.delegate === undefined) return null;
  return `the verifier is an account that delegates its code to ${toChecksumAddress(code.delegate)} (EIP-7702), which the holder of its key can change at any time (createBond would revert DelegatedVerifier)`;
}

/** Decode a bytes32-style symbol ("MKR") into text, or null. */
function bytes32ToText(hex) {
  if (!isHex(hex) || hex.length !== 66) return null;
  const b = hexToBytes(hex);
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  if (end === 0) return null;
  for (let i = 0; i < end; i++) if (b[i] < 0x20 || b[i] > 0x7e) return null;
  return String.fromCharCode(...b.subarray(0, end));
}

/**
 * An endpoint answered a request for block N with a different block. It is wrong (or lying) about which block it serves:
 * nothing read "at block N" from it can be compared with anything else. kind 'shape' like every other malformed answer.
 */
export class BlockMismatchError extends RpcError {
  constructor(requested, returned) {
    super('shape', `the RPC returned block ${returned} for a request for block ${requested}`);
    this.name = 'BlockMismatchError';
    this.requested = requested;
    this.returned = returned;
  }
}

export class RegistryReader {
  /**
   * @param {RpcClient} rpc
   * @param {string} registry lower-case registry address
   */
  constructor(rpc, registry) {
    this.rpc = rpc;
    this.registry = registry.toLowerCase();
    this.tag = 'latest';
    this.block = null;
    this.registryCode = null;
    this._codes = new Map();
    this._tokens = new Map();
  }

  /** Decode one batched eth_call result using `fn`. Returns {ok, value} | {ok:false, error, transient, errorKind}. */
  _decoded(fn, r) {
    if (!r.ok) {
      const transient = isTransientError(r.error);
      const errorKind = transient ? null : r.error instanceof RpcError && r.error.kind === 'revert' ? 'revert' : 'decode';
      return { ok: false, error: describeFailure(r.error), transient, errorKind };
    }
    try {
      return { ok: true, value: decodeOutputs(fn, r.data) };
    } catch (e) {
      return { ok: false, error: describeFailure(e), transient: false, errorKind: 'decode' };
    }
  }

  async _many(specs) {
    const rs = await this.rpc.ethCallBatch(specs.map((s) => ({ to: s.to, data: encodeCall(s.fn, s.args || []) })), this.tag);
    return rs.map((r, i) => this._decoded(specs[i].fn, r));
  }

  /** Chain id and latest block of this endpoint (used to pick a common block across two RPCs). */
  async probe() {
    const chainId = await this.rpc.chainId();
    const block = await this.rpc.latestBlock();
    return { chainId, block };
  }

  /**
   * Pin a consistent block, hash the registry code, read global values. Resets caches.
   * `opts.atBlock` (BigInt) pins an explicit block instead of the latest; with two RPCs both are pinned to the same
   * block so their answers are comparable. An explicit pin never silently falls back to "latest".
   * `info.pinned` is false when the endpoint could not serve block-pinned reads and "latest" is used instead.
   */
  async connect(opts = {}) {
    this._codes.clear();
    this._tokens.clear();
    const chainId = await this.rpc.chainId();
    const explicit = opts.atBlock !== undefined && opts.atBlock !== null;
    this.block = explicit ? await this.rpc.blockAt('0x' + BigInt(opts.atBlock).toString(16)) : await this.rpc.latestBlock();
    // An explicit pin must come back as exactly that block: reads are tagged with the number we asked for, so an endpoint
    // that answers "number 3" to a request for block 5 would make its block hash and timestamp meaningless.
    if (explicit && this.block.number !== BigInt(opts.atBlock)) throw new BlockMismatchError(BigInt(opts.atBlock), this.block.number);
    this.tag = this.block.numberHex;
    // Public RPC load balancers may not have the pinned block yet; fall back to "latest" rather than fail.
    try {
      await this.rpc.ethCall(this.registry, encodeCall(fnOf(REGISTRY_ABI, 'bondCount'), []), this.tag);
    } catch (e) {
      if (e instanceof RpcError && e.kind === 'rpc' && !explicit) this.tag = 'latest'; // e.g. "header not found" on a lagging node
      else if (!(e instanceof RpcError && e.kind === 'revert')) throw e; // a revert just means "not a registry"
    }
    const registryCode = await this.codeInfo(this.registry);
    this.registryCode = registryCode;
    const [count, maturity, window_, sink, minDep, maxDep, slashFee, yieldFee, maxTranche] = await this._many(
      [
        'bondCount', 'COMMIT_MATURITY', 'REVEAL_WINDOW', 'FEE_SINK', 'MIN_COMMIT_DEPOSIT', 'MAX_COMMIT_DEPOSIT',
        'SLASH_FEE_BPS', 'YIELD_FEE_BPS', 'MAX_TRANCHE_BPS',
      ].map((n) => ({ to: this.registry, fn: fnOf(REGISTRY_ABI, n) })),
    );
    // Constants whose read failed with a transport / RPC error (not a revert): unknown, so a cross-check cannot compare them.
    const unreadable = Object.entries({
      bondCount: count, commitMaturity: maturity, revealWindow: window_, feeSink: sink,
      minCommitDeposit: minDep, maxCommitDeposit: maxDep,
      slashFeeBps: slashFee, yieldFeeBps: yieldFee, maxTrancheBps: maxTranche,
    })
      .filter(([, r]) => !r.ok && r.transient)
      .map(([k]) => k);
    return {
      chainId,
      block: this.block,
      tag: this.tag,
      pinned: this.tag !== 'latest',
      registryCode,
      unreadable,
      bondCount: count.ok ? count.value[0] : null,
      bondCountError: count.ok ? null : count.error,
      commitMaturity: maturity.ok ? maturity.value[0] : null,
      revealWindow: window_.ok ? window_.value[0] : null,
      feeSink: sink.ok ? sink.value[0] : null,
      minCommitDeposit: minDep.ok ? minDep.value[0] : null,
      maxCommitDeposit: maxDep.ok ? maxDep.value[0] : null,
      slashFeeBps: slashFee.ok ? slashFee.value[0] : null,
      yieldFeeBps: yieldFee.ok ? yieldFee.value[0] : null,
      maxTrancheBps: maxTranche.ok ? maxTranche.value[0] : null,
    };
  }

  /**
   * Hash the code at each address. Returns Map(address -> {hash,size} | null).
   * `null` means the FETCH FAILED (network or RPC error, or a malformed answer): "code unavailable, retry".
   * `{size: 0}` means the RPC answered and there is genuinely no code there. Callers must not conflate the two.
   * Only ANSWERS are cached (per connect(), the block is pinned): a failed read of the code is never cached, so "retry" really retries
   * on the next call instead of repeating a connect-time hiccup for the rest of the session.
   */
  async codesFor(addresses) {
    const keys = addresses.map((a) => a.toLowerCase());
    const todo = [...new Set(keys)].filter((a) => !this._codes.has(a));
    const fetched = new Map();
    if (todo.length) {
      const rs = await this.rpc.batch(todo.map((a) => ({ method: 'eth_getCode', params: [a, this.tag] })));
      todo.forEach((a, i) => {
        let info = null;
        if (rs[i].ok) {
          try {
            info = hashCode(rs[i].result);
          } catch (_) {
            info = null;
          }
        }
        fetched.set(a, info);
        if (info !== null) this._codes.set(a, info);
      });
    }
    return new Map(keys.map((a) => [a, this._codes.has(a) ? this._codes.get(a) : fetched.get(a)]));
  }

  async codeInfo(address) {
    return (await this.codesFor([address])).get(address.toLowerCase());
  }

  /**
   * (vault, pinned asset) -> {asset, vaultAsset, decimals, symbol, symbolRaw, problem}. `asset` is the asset PINNED in
   * the bond at creation (bond.asset); `vault.asset()` is read only to detect a vault that now answers differently.
   * `symbol` is non-null only if it passes the display allow-list (format.js safeSymbol); `symbolRaw` is the unmodified
   * answer (bounded), kept for escaped display. Tolerates reverting / non-standard tokens. `transient` is true when any of
   * the reads failed with a transport / RPC error (see isTransientError), so the token data may be incomplete for a reason
   * that says nothing about the token; such a result is NOT cached, so the next load reads it again.
   */
  async tokenInfo(vault, pinnedAsset = null) {
    const pinned = pinnedAsset && /^0x[0-9a-f]{40}$/i.test(pinnedAsset) ? pinnedAsset.toLowerCase() : null;
    const key = vault.toLowerCase() + ':' + (pinned || '-');
    if (this._tokens.has(key)) return this._tokens.get(key);
    const info = { asset: pinned, vaultAsset: null, decimals: null, symbol: null, symbolRaw: null, problem: null, transient: false };
    const [a] = await this._many([{ to: vault.toLowerCase(), fn: fnOf(VAULT_ABI, 'asset') }]);
    const problems = [];
    if (!a.ok && a.transient) info.transient = true;
    if (a.ok) {
      info.vaultAsset = a.value[0];
      if (info.asset === null) info.asset = info.vaultAsset;
      else if (info.vaultAsset !== info.asset) problems.push(`vault.asset() now reports ${shortAddress(info.vaultAsset)}, not the asset pinned at creation (${shortAddress(info.asset)})`);
    } else {
      problems.push('vault.asset() failed (' + a.error + ')');
    }
    if (info.asset === null) {
      info.problem = 'Token metadata problem: ' + problems.join('; ') + ' - amounts shown in raw units';
      if (!info.transient) this._tokens.set(key, info);
      return info;
    }
    const rs = await this.rpc.ethCallBatch(
      ['decimals', 'symbol'].map((n) => ({ to: info.asset, data: encodeCall(fnOf(TOKEN_ABI, n), []) })),
      this.tag,
    );
    const [dec, sym] = rs;
    if ((!dec.ok && isTransientError(dec.error)) || (!sym.ok && isTransientError(sym.error))) info.transient = true;
    if (dec.ok) {
      try {
        const d = Number(decodeOutputs(fnOf(TOKEN_ABI, 'decimals'), dec.data)[0]);
        if (validDecimals(d)) info.decimals = d;
        else problems.push('decimals() returned an unusable value');
      } catch (_) {
        problems.push('decimals() returned malformed data');
      }
    } else {
      problems.push('decimals() failed');
    }
    if (sym.ok) {
      let raw = null;
      try {
        raw = decode([{ type: 'string' }], sym.data)[0];
      } catch (_) {
        raw = bytes32ToText(sym.data);
        if (raw === null) problems.push('symbol() returned malformed data');
      }
      if (raw !== null) {
        info.symbolRaw = raw.length > 256 ? raw.slice(0, 256) : raw;
        info.symbol = safeSymbol(raw);
        if (info.symbol === null) problems.push('symbol() is not a plain A-Z / 0-9 symbol (hidden, look-alike or non-ASCII characters, or too long); the asset address is shown instead');
      }
    } else {
      problems.push('symbol() failed');
    }
    if (problems.length) info.problem = 'Token metadata problem: ' + problems.join('; ') + (info.decimals === null ? ' - amounts shown in raw units' : '');
    if (!info.transient) this._tokens.set(key, info); // an answer is cached, a transport / RPC failure never is (it is retried on the next load)
    return info;
  }

  /**
   * Load a set of bonds (ids are BigInt). One batched round trip for the bond views, then code hashes and token
   * metadata for the distinct verifiers / vaults involved.
   * `opts.claimKindOf(codehashLowerCase) -> kind | null` (from the trust list) selects bonds whose claimParams are decoded
   * and sent to the verifier's own `validateClaim(bytes)` (read-only eth_call) for any recognized claim kind, including
   * the non-authoritative registrySolvency extension when its codehash is listed in tiers.json.
   */
  async loadBonds(ids, opts = {}) {
    const fns = ['getBond', 'survivalCapitalSeconds', 'slashableAssets', 'isChallenged'].map((n) => fnOf(REGISTRY_ABI, n));
    const specs = [];
    for (const id of ids) for (const fn of fns) specs.push({ to: this.registry, fn, args: [id] });
    const res = await this._many(specs);
    const views = ids.map((id, i) => {
      const [b, scs, slash, ch] = res.slice(i * 4, i * 4 + 4);
      const v = { id, bond: b.ok ? b.value[0] : null, scs: scs.ok ? scs.value[0] : null, slashable: null, challenged: ch.ok ? ch.value[0] : null, errors: [], transient: [], errorKinds: {} };
      // `transient` names the reads that failed with a transport / RPC error: unknown, not different (see sources.js compareViews).
      // `errorKinds` tags deterministic non-transient failures ('revert' vs 'decode') so revert vs malformed ABI still disagrees.
      for (const [name, r] of [['getBond', b], ['survivalCapitalSeconds', scs], ['slashableAssets', slash], ['isChallenged', ch]]) {
        if (!r.ok) {
          if (r.transient) v.transient.push(name);
          else if (r.errorKind) v.errorKinds[name] = r.errorKind;
        }
      }
      if (!b.ok) v.errors.push('getBond: ' + b.error);
      if (!scs.ok) v.errors.push('survivalCapitalSeconds: ' + scs.error);
      if (slash.ok) v.slashable = { ok: slash.value[0], assets: slash.value[1] };
      else v.errors.push('slashableAssets: ' + slash.error);
      if (!ch.ok) v.errors.push('isChallenged: ' + ch.error);
      return v;
    });
    const live = views.filter((v) => v.bond && v.bond.state !== 0n);
    const addrs = [];
    for (const v of live) addrs.push(v.bond.vault, v.bond.verifier);
    const codes = await this.codesFor(addrs);
    const pairs = new Map();
    for (const v of live) pairs.set(v.bond.vault.toLowerCase() + ':' + v.bond.asset.toLowerCase(), v.bond);
    // One read per distinct (vault, asset) pair per call; a failed read is not cached, so it must not be read twice here.
    const tokens = new Map();
    await Promise.all([...pairs.entries()].map(async ([k, b]) => tokens.set(k, await this.tokenInfo(b.vault, b.asset))));
    for (const v of live) {
      v.verifierCode = codes.get(v.bond.verifier.toLowerCase());
      v.vaultCode = codes.get(v.bond.vault.toLowerCase());
      if (!v.verifierCode) v.transient.push('verifierCode'); // null = the code FETCH failed (see codesFor)
      if (!v.vaultCode) v.transient.push('vaultCode');
      v.token = tokens.get(v.bond.vault.toLowerCase() + ':' + v.bond.asset.toLowerCase());
      if (v.token.transient) v.transient.push('token');
      v.tokenProblem = v.token.problem;
      const sl = v.slashable;
      v.metrics = computeMetrics(v.bond, this.block.timestamp, !!(sl && sl.ok), sl ? sl.assets : 0n);
    }
    if (typeof opts.claimKindOf === 'function') await this._attachClaims(live, opts.claimKindOf);
    if (opts.yieldReads) await attachYieldReads(this, live, opts.yieldReads); // bond detail only: exact skim / harvest inputs at this pinned block
    return views;
  }

  /** Decode claimParams and ask the verifier's validateClaim(bytes) for bonds whose verifier has a claimKind. */
  async _attachClaims(live, claimKindOf) {
    const todo = [];
    for (const v of live) {
      if (!v.verifierCode || v.verifierCode.size === 0) continue;
      const kind = claimKindOf(v.verifierCode.hash);
      if (!kind) continue;
      v.claim = { kind, decoded: decodeClaim(kind, v.bond.claimParams), validated: null, validateError: null, targetCodeMatches: null };
      todo.push(v);
    }
    if (todo.length === 0) return;
    const fn = fnOf(VERIFIER_ABI, 'validateClaim');
    const rs = await this.rpc.ethCallBatch(todo.map((v) => ({ to: v.bond.verifier, data: encodeCall(fn, [v.bond.claimParams]) })), this.tag);
    todo.forEach((v, i) => {
      const r = rs[i];
      if (r.ok) {
        try {
          v.claim.validated = decodeOutputs(fn, r.data)[0];
        } catch (e) {
          v.claim.validateError = describeFailure(e);
        }
      } else if (r.error instanceof RpcError && r.error.kind === 'revert') {
        v.claim.validated = false; // the verifier itself rejects these params (e.g. OnChainInvariant abi.decode revert)
        v.claim.validateError = 'validateClaim reverted: ' + describeFailure(r.error);
      } else {
        v.claim.validateError = describeFailure(r.error); // transient: unknown, not "invalid"
        v.transient.push('claim');
      }
    });
    // OnChainInvariant: does the target still have the code the claim pins?
    const inv = todo.filter((v) => v.claim.decoded.ok && v.claim.decoded.target);
    if (inv.length) {
      const codes = await this.codesFor(inv.map((v) => v.claim.decoded.target));
      for (const v of inv) {
        const c = codes.get(v.claim.decoded.target.toLowerCase());
        v.claim.targetCodeMatches = c ? c.hash === v.claim.decoded.targetCodehash.toLowerCase() : null;
        if (!c && !v.transient.includes('claim')) v.transient.push('claim'); // the target code FETCH failed
      }
    }
  }

  /**
   * registry.commitHashOf(bondId, hunter, proofDigest, salt) for the cross-check. `proofDigest` is the salt-blinded
   * keccak256(salt ++ proof) (commit.js proofDigestOf); the proof itself is never an argument and never leaves the page.
   */
  async commitHashOnChain(bondId, hunter, proofDigest, salt) {
    const fn = fnOf(REGISTRY_ABI, 'commitHashOf');
    const data = await this.rpc.ethCall(this.registry, encodeCall(fn, [bondId, hunter, proofDigest, salt]), this.tag);
    return decodeOutputs(fn, data)[0];
  }

  /**
   * registry.getCommit(hunter, commitHash) -> { bondId, deposit, committedAt }.
   * Reads only public on-chain commit records; proof and salt are never arguments.
   */
  async getCommit(hunter, commitHash) {
    const fn = fnOf(REGISTRY_ABI, 'getCommit');
    const data = await this.rpc.ethCall(this.registry, encodeCall(fn, [hunter, commitHash]), this.tag);
    return decodeOutputs(fn, data)[0];
  }
}
