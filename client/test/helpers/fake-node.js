// fake-node.js - scripted fake JSON-RPC node for the client tests (answers eth_chainId, eth_getBlockByNumber,
// eth_getCode and eth_call by (to, selector)). TEST ONLY.
import { encode, selector } from '../../js/abi.js';
import { REGISTRY_ABI, VERIFIER_ABI } from '../../js/registry-abi.js';
import { bytesToHex } from '../../js/bytes.js';
import { RpcClient } from '../../js/rpc.js';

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
 * overrides what vault.asset() answers (default: the pinned asset); `codeFails` makes eth_getCode fail; `latestOnly`
 * makes pinned-block reads fail ("header not found"); `validate` = 'true' | 'false' | 'revert' | 'error' for
 * validateClaim; `bondOverrides` patch the bond struct.
 */
export function fakeNode({ decimals, symbol, assetReverts = false, vaultAsset = ASSET, codeFails = false, latestOnly = false, validate = 'true', bondOverrides = {}, latest = 5n, hashOf = defaultHash, chainIdHex = '0x7a69', url = 'https://rpc.example', timestamp = 100 + 86400 * 3, registryCode = '0x6001600101' }) {
  const bondBlob = bytesToHex(encode(getBond.outputs, [{
    claimant: '0x' + '01'.repeat(20), state: 1n, createdAt: 100n, unbondReadyAt: 0n, unbondingPeriod: 1209600n, holdUntil: 0n,
    challengeDeadline: 0n, scdCheckpoint: 100n, closedAt: 0n, lastSkimAt: 100n, trancheBps: 0n, vault: VAULT, verifier: VERIFIER,
    asset: ASSET, commitDepositWei: 10n ** 16n, verifierCodehash: '0x' + '11'.repeat(32),
    specHash: '0x' + '22'.repeat(32), shares: 5n, principalAssets: 1_000_000n, baselineAssets: 1_000_000n, scdAccum: 0n, claimParams: '0x' + 'ab'.repeat(32),
    ...bondOverrides,
  }]));
  const sel = (name, abi = REGISTRY_ABI) => abi.find((f) => f.name === name);
  const fetch = async (url, init) => {
    const reqs = JSON.parse(init.body);
    const handle = (r) => {
      const ok = (result) => ({ jsonrpc: '2.0', id: r.id, result });
      const err = (message) => ({ jsonrpc: '2.0', id: r.id, error: { code: 3, message, data: '0x' } });
      if (r.method === 'eth_chainId') return ok(chainIdHex);
      if (r.method === 'eth_getBlockByNumber') {
        const n = r.params[0] === 'latest' ? latest : BigInt(r.params[0]);
        if (n > latest) return ok(null);
        return ok({ number: '0x' + n.toString(16), hash: hashOf(n), timestamp: '0x' + BigInt(timestamp).toString(16) });
      }
      if (r.method === 'eth_getCode') return codeFails ? { jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'upstream timeout' } } : ok(r.params[0] === REG ? registryCode : r.params[0] === EMPTY ? '0x' : '0x60016000');
      if (latestOnly && r.params[1] !== 'latest') return { jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'header not found' } };
      const { to, data } = r.params[0];
      const s = data.slice(0, 10);
      if (to === REG) {
        if (s === encodeSel(sel('bondCount'))) return ok(word(1));
        if (s === encodeSel(sel('getBond'))) return ok(bondBlob);
        if (s === encodeSel(sel('survivalCapitalSeconds'))) return ok(word(86400 * 3 * 1_000_000));
        if (s === encodeSel(sel('slashableAssets'))) return ok(word(1) + word(900_000).slice(2));
        if (s === encodeSel(sel('isChallenged'))) return ok(word(0));
        if (s === encodeSel(sel('COMMIT_MATURITY'))) return ok(word(600));
        if (s === encodeSel(sel('REVEAL_WINDOW'))) return ok(word(86400));
        if (s === encodeSel(sel('FEE_SINK'))) return ok(word(7));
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

