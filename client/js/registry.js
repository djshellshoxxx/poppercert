// registry.js - read-only access to a PopperRegistry deployment through an RpcClient. Everything is eth_call /
// eth_getCode; there is no signer and no transaction path anywhere in this client. Bytecode hashes are
// computed locally with keccak.js (the RPC's word is never trusted for a hash). Licence: MIT.

import { encodeCall, decodeOutputs, describeRevert, AbiError, decode } from './abi.js';
import { REGISTRY_ABI, REGISTRY_ERRORS, VAULT_ABI, TOKEN_ABI } from './registry-abi.js';
import { RpcError } from './rpc.js';
import { keccak256 } from './keccak.js';
import { hexToBytes, bytesToHex, isHex } from './bytes.js';
import { validDecimals, sanitizeText } from './format.js';
import { computeMetrics } from './metrics.js';

const fnOf = (abi, name) => {
  const f = abi.find((i) => i.type === 'function' && i.name === name);
  if (!f) throw new Error('ABI function missing: ' + name);
  return f;
};

/** Short, safe, human text for any failure. */
export function describeFailure(e) {
  if (e instanceof RpcError) return e.kind === 'revert' ? describeRevert(e.data, REGISTRY_ERRORS) : e.message;
  if (e instanceof AbiError) return 'malformed return data (' + e.code + ')';
  return sanitizeText(e && e.message ? e.message : String(e), 120);
}

/** keccak-256 of runtime code returned by eth_getCode, computed here. Returns {hash, size}. */
export function hashCode(codeHex) {
  if (!isHex(codeHex)) throw new RpcError('shape', 'code is not hex');
  const bytes = hexToBytes(codeHex, 1 << 20);
  return { hash: bytesToHex(keccak256(bytes)), size: bytes.length };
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
    this._codes = new Map();
    this._tokens = new Map();
  }

  /** Decode one batched eth_call result using `fn`. Returns {ok, value} | {ok:false, error}. */
  _decoded(fn, r) {
    if (!r.ok) return { ok: false, error: describeFailure(r.error) };
    try {
      return { ok: true, value: decodeOutputs(fn, r.data) };
    } catch (e) {
      return { ok: false, error: describeFailure(e) };
    }
  }

  async _many(specs) {
    const rs = await this.rpc.ethCallBatch(specs.map((s) => ({ to: s.to, data: encodeCall(s.fn, s.args || []) })), this.tag);
    return rs.map((r, i) => this._decoded(specs[i].fn, r));
  }

  /** Pin a consistent block, hash the registry code, read global values. Resets caches. */
  async connect() {
    this._codes.clear();
    this._tokens.clear();
    const chainId = await this.rpc.chainId();
    this.block = await this.rpc.latestBlock();
    this.tag = this.block.numberHex;
    // Public RPC load balancers may not have the pinned block yet; fall back to "latest" rather than fail.
    try {
      await this.rpc.ethCall(this.registry, encodeCall(fnOf(REGISTRY_ABI, 'bondCount'), []), this.tag);
    } catch (e) {
      if (e instanceof RpcError && e.kind === 'rpc') this.tag = 'latest'; // e.g. "header not found" on a lagging node
      else if (!(e instanceof RpcError && e.kind === 'revert')) throw e; // a revert just means "not a registry"
    }
    const registryCode = await this.codeInfo(this.registry);
    const [count, maturity, window_, sink] = await this._many(
      ['bondCount', 'COMMIT_MATURITY', 'REVEAL_WINDOW', 'FEE_SINK'].map((n) => ({ to: this.registry, fn: fnOf(REGISTRY_ABI, n) })),
    );
    return {
      chainId,
      block: this.block,
      tag: this.tag,
      registryCode,
      bondCount: count.ok ? count.value[0] : null,
      bondCountError: count.ok ? null : count.error,
      commitMaturity: maturity.ok ? maturity.value[0] : null,
      revealWindow: window_.ok ? window_.value[0] : null,
      feeSink: sink.ok ? sink.value[0] : null,
    };
  }

  /** Hash the code at each address (cached per connect()). Returns Map(address -> {hash,size} | null). */
  async codesFor(addresses) {
    const todo = [...new Set(addresses.map((a) => a.toLowerCase()))].filter((a) => !this._codes.has(a));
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
        this._codes.set(a, info);
      });
    }
    return new Map(addresses.map((a) => [a.toLowerCase(), this._codes.get(a.toLowerCase())]));
  }

  async codeInfo(address) {
    return (await this.codesFor([address])).get(address.toLowerCase());
  }

  /** Vault -> {asset, decimals, symbol, problem}. Tolerates reverting / non-standard tokens. */
  async tokenInfo(vault) {
    const key = vault.toLowerCase();
    if (this._tokens.has(key)) return this._tokens.get(key);
    const info = { asset: null, decimals: null, symbol: null, problem: null };
    const [a] = await this._many([{ to: key, fn: fnOf(VAULT_ABI, 'asset') }]);
    if (!a.ok) {
      info.problem = 'vault.asset() failed (' + a.error + '): amounts shown in raw units';
    } else {
      info.asset = a.value[0];
      const rs = await this.rpc.ethCallBatch(
        ['decimals', 'symbol'].map((n) => ({ to: info.asset, data: encodeCall(fnOf(TOKEN_ABI, n), []) })),
        this.tag,
      );
      const [dec, sym] = rs;
      const problems = [];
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
        try {
          info.symbol = decode([{ type: 'string' }], sym.data)[0];
        } catch (_) {
          info.symbol = bytes32ToText(sym.data);
          if (info.symbol === null) problems.push('symbol() returned malformed data');
        }
      } else {
        problems.push('symbol() failed');
      }
      if (problems.length) info.problem = 'Token metadata problem: ' + problems.join('; ') + (info.decimals === null ? ' - amounts shown in raw units' : '');
    }
    this._tokens.set(key, info);
    return info;
  }

  /**
   * Load a set of bonds (ids are BigInt). One batched round trip for the bond views, then code hashes and token
   * metadata for the distinct verifiers / vaults involved.
   */
  async loadBonds(ids) {
    const fns = ['getBond', 'survivalCapitalSeconds', 'slashableAssets', 'isChallenged'].map((n) => fnOf(REGISTRY_ABI, n));
    const specs = [];
    for (const id of ids) for (const fn of fns) specs.push({ to: this.registry, fn, args: [id] });
    const res = await this._many(specs);
    const views = ids.map((id, i) => {
      const [b, scs, slash, ch] = res.slice(i * 4, i * 4 + 4);
      const v = { id, bond: b.ok ? b.value[0] : null, scs: scs.ok ? scs.value[0] : null, slashable: null, challenged: ch.ok ? ch.value[0] : null, errors: [] };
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
    for (const v of live) {
      v.verifierCode = codes.get(v.bond.verifier.toLowerCase());
      v.vaultCode = codes.get(v.bond.vault.toLowerCase());
      v.token = await this.tokenInfo(v.bond.vault);
      v.tokenProblem = v.token.problem;
      const sl = v.slashable;
      v.metrics = computeMetrics(v.bond, this.block.timestamp, !!(sl && sl.ok), sl ? sl.assets : 0n);
    }
    return views;
  }

  /** registry.commitHashOf(bondId, hunter, proofHash, salt) for the cross-check. */
  async commitHashOnChain(bondId, hunter, proofHash, salt) {
    const fn = fnOf(REGISTRY_ABI, 'commitHashOf');
    const data = await this.rpc.ethCall(this.registry, encodeCall(fn, [bondId, hunter, proofHash, salt]), this.tag);
    return decodeOutputs(fn, data)[0];
  }
}
