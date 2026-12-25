// fake-node.js - scripted fake JSON-RPC node for the client tests (answers eth_chainId, eth_getBlockByNumber,
// eth_getCode and eth_call by (to, selector)). TEST ONLY.
import { encode, selector } from '../../js/abi.js';
import { REGISTRY_ABI, VERIFIER_ABI, VAULT_ABI, TOKEN_ABI } from '../../js/registry-abi.js';
import { bytesToHex } from '../../js/bytes.js';
import { RpcClient } from '../../js/rpc.js';
import { hashCode } from '../../js/registry.js';

export const getBond = REGISTRY_ABI.find((f) => f.name === 'getBond');

export const REG = '0x' + 'aa'.repeat(20);
export const VAULT = '0x' + 'bb'.repeat(20);
export const ASSET = '0x' + 'cc'.repeat(20);
export const VERIFIER = '0x' + 'dd'.repeat(20);
export const EMPTY = '0x' + 'ee'.repeat(20);

export const defaultHash = (n) => '0x' + n.toString(16).padStart(64, '0');

export function word(v) {
  return bytesToHex(encode([{ type: 'uint256' }], [BigInt(v)]));
}

/**
 * Fake node: answers by (to, selector). Options: `decimals` / `symbol` control how the asset misbehaves; `vaultAsset`
 * overrides what vault.asset() answers (default: the pinned asset); `codeFails` makes eth_getCode fail (true = every address, or an array of the addresses that fail); `latestOnly`
 * makes pinned-block reads fail ("header not found"); `validate` = 'true' | 'false' | 'revert' | 'error' for
 * validateClaim; `bondOverrides` patch the bond struct (every id); `bondOverridesById` {"2": {...}} patch one id only. `blockOf(n, tag)` replaces the whole block object an
 * eth_getBlockByNumber answers with (return null for "no such block"); `consts` patch the registry-level values
 * (bondCount, feeSink, minDeposit, maxDeposit) and `live`, the value slashableAssets reports. `failCalls` / `revertCalls` are lists of function names (registry, vault, token or verifier):
 * every eth_call to that function answers with a node-side RPC error ("upstream timeout", a transient failure that says nothing about the
 * chain) or with a revert (the EVM's own deterministic answer), respectively. The three arrays are read at call time, so a test can
 * mutate them to make a node fail once and then recover.
 */
export function fakeNode({ decimals, symbol, assetReverts = false, vaultAsset = ASSET, codeFails = false, latestOnly = false, validate = 'true', bondOverrides = {}, bondOverridesById = {}, commits = {}, latest = 5n, hashOf = defaultHash, chainIdHex = '0x7a69', url = 'https://rpc.example', timestamp = 100 + 86400 * 3, registryCode = '0x6001600101', blockOf = null, consts = {}, failCalls = [], revertCalls = [] }) {
  const K = { bondCount: 1, feeSink: 7, minDeposit: 10n ** 15n, maxDeposit: 10n ** 18n, slashFeeBps: 300, yieldFeeBps: 1000, maxTrancheBps: 1500, live: 900_000, ...consts };
  const blobFor = (id) => bytesToHex(encode(getBond.outputs, [{
    claimant: '0x' + '01'.repeat(20), state: 1n, createdAt: 100n, unbondReadyAt: 0n, unbondingPeriod: 1209600n, holdUntil: 0n,
    challengeDeadline: 0n, scdCheckpoint: 100n, closedAt: 0n, lastSkimAt: 100n, trancheBps: 0n, vault: VAULT, verifier: VERIFIER,
    asset: ASSET, commitDepositWei: 10n ** 16n, verifierCodehash: '0x' + '11'.repeat(32),
    specHash: '0x' + '22'.repeat(32), shares: 5n, principalAssets: 1_000_000n, baselineAssets: 1_000_000n, scdAccum: 0n, claimParams: '0x' + 'ab'.repeat(32),
    ...bondOverrides,
    ...(bondOverridesById[String(id)] || {}),
  }]));
  const getCommitFn = REGISTRY_ABI.find((f) => f.name === 'getCommit');
  const commitBlobFor = (data) => {
    const hunter = ('0x' + data.slice(10 + 24, 10 + 64)).toLowerCase();
    const hash = ('0x' + data.slice(10 + 64, 10 + 128)).toLowerCase();
    const rec = commits[hunter + ':' + hash] || commits[hash] || { bondId: 0n, deposit: 0n, committedAt: 0n };
    return bytesToHex(encode(getCommitFn.outputs, [rec]));
  };
  const sel = (name, abi = REGISTRY_ABI) => abi.find((f) => f.name === name);
  const selectorsOf = (names) => new Set(names.map((n) => {
    const f = [REGISTRY_ABI, VERIFIER_ABI, VAULT_ABI, TOKEN_ABI].map((abi) => abi.find((i) => i.type === 'function' && i.name === n)).find(Boolean);
    if (!f) throw new Error('fake node: unknown function ' + n);
    return selector(f);
  }));
  // Resolved at call time: a test may push to / clear `failCalls`, `revertCalls` and `codeFails` (arrays) between calls to model a
  // node that fails once and then recovers.
  const failSel = { has: (s) => selectorsOf(failCalls).has(s) };
  const revertSel = { has: (s) => selectorsOf(revertCalls).has(s) };
  const fetch = async (url, init) => {
    const reqs = JSON.parse(init.body);
    const handle = (r) => {
      const ok = (result) => ({ jsonrpc: '2.0', id: r.id, result });
      const err = (message) => ({ jsonrpc: '2.0', id: r.id, error: { code: 3, message, data: '0x' } });
      if (r.method === 'eth_chainId') return ok(chainIdHex);
      if (r.method === 'eth_getBlockByNumber') {
        const n = r.params[0] === 'latest' ? latest : BigInt(r.params[0]);
        if (n > latest) return ok(null);
        if (blockOf) return ok(blockOf(n, r.params[0]));
        return ok({ number: '0x' + n.toString(16), hash: hashOf(n), timestamp: '0x' + BigInt(timestamp).toString(16) });
      }
      if (r.method === 'eth_getCode') return codeFails === true || (Array.isArray(codeFails) && codeFails.includes(r.params[0])) ? { jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'upstream timeout' } } : ok(r.params[0] === REG ? registryCode : r.params[0] === EMPTY ? '0x' : '0x60016000');
      if (latestOnly && r.params[1] !== 'latest') return { jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'header not found' } };
      const { to, data } = r.params[0];
      const s = data.slice(0, 10);
      if (failSel.has(s)) return { jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'upstream timeout' } };
      if (revertSel.has(s)) return err('execution reverted');
      if (to === REG) {
        if (s === encodeSel(sel('bondCount'))) return ok(word(K.bondCount));
        if (s === encodeSel(sel('getBond'))) return ok(blobFor(BigInt('0x' + data.slice(10, 74))));
        if (s === encodeSel(sel('getCommit'))) return ok(commitBlobFor(data));
        if (s === encodeSel(sel('survivalCapitalSeconds'))) return ok(word(86400 * 3 * 1_000_000));
        if (s === encodeSel(sel('slashableAssets'))) return ok(word(1) + word(K.live).slice(2));
        if (s === encodeSel(sel('isChallenged'))) return ok(word(0));
        if (s === encodeSel(sel('COMMIT_MATURITY'))) return ok(word(600));
        if (s === encodeSel(sel('REVEAL_WINDOW'))) return ok(word(86400));
        if (s === encodeSel(sel('FEE_SINK'))) return ok(word(K.feeSink));
        if (s === encodeSel(sel('MIN_COMMIT_DEPOSIT'))) return ok(word(K.minDeposit));
        if (s === encodeSel(sel('MAX_COMMIT_DEPOSIT'))) return ok(word(K.maxDeposit));
        if (s === encodeSel(sel('SLASH_FEE_BPS'))) return ok(word(K.slashFeeBps));
        if (s === encodeSel(sel('YIELD_FEE_BPS'))) return ok(word(K.yieldFeeBps));
        if (s === encodeSel(sel('MAX_TRANCHE_BPS'))) return ok(word(K.maxTrancheBps));
      }
      if (to === VAULT && s === '0x38d52e0f') return assetReverts ? err('execution reverted') : ok(word(BigInt(vaultAsset)));
      if (to === ASSET && s === '0x313ce567') return decimals === 'revert' ? err('execution reverted') : ok(decimals);
      if (to === ASSET && s === '0x95d89b41') return symbol === 'revert' ? err('execution reverted') : ok(symbol);
      if (s === encodeSel(sel('validateClaim', VERIFIER_ABI))) {
        if (validate === 'revert') return err('execution reverted');
        if (validate === 'error') return { jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'rate limited' } };
        return ok(word(validate === 'true' ? 1 : 0));
      }
      return err('execution reverted');
    };
    const out = Array.isArray(reqs) ? reqs.map(handle) : handle(reqs);
    return new Response(JSON.stringify(out));
  };
  return new RpcClient(url, { fetch });
}
const encodeSel = (f) => selector(f);

export const strWord = (s) => bytesToHex(encode([{ type: 'string' }], [s]));


/**
 * One RpcClient per entry of `nodes` (options of that node alone), all answering from the CURRENT content of `chain` (options shared by all):
 * fakeNode reads its options once, so every request goes to a node built anew. A test can so let blocks, commits and bonds appear after the
 * page connected. fakeNode ignores the block of an eth_call; `at: (block) => options`, in `chain` or in a node, answers by height instead.
 * The bonds use the code hash the fake node really serves. Every request body is appended, lower-cased, to `sent`.
 */
export function liveClients(chain, nodes = [{}], sent = []) {
  const base = { decimals: word(6), symbol: strWord('mUSD') };
  return nodes.map((opts, i) => {
    const client = fakeNode({ ...base, url: `https://rpc${i}.example` });
    client.fetch = async (url, init) => {
      sent.push(init.body.toLowerCase());
      const call = [].concat(JSON.parse(init.body)).find((r) => r.method === 'eth_call');
      const block = !call || call.params[1] === 'latest' ? chain.latest : BigInt(call.params[1]);
      const at = (o) => (o.at ? o.at(block) : {});
      return fakeNode({ ...base, ...chain, ...at(chain), ...opts, ...at(opts), bondOverrides: { verifierCodehash: hashCode('0x60016000').hash, ...chain.bondOverrides } }).fetch(url, init);
    };
    return client;
  });
}
