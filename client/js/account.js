// account.js - pure logic for the account ledger page: which credits the registry holds for one typed address (ETH credits
// and vault share credits), read through the connected endpoints, and the unsigned withdrawal that would pull one out.
// No DOM, no network of its own, no keys, nothing is signed or sent. A credit is a ledger entry until it is withdrawn, and
// share credits are vault shares, not the underlying asset. A read that fails is UNKNOWN (null), never 0; two endpoints
// that answer differently throw SourceDisagreement and nothing may be shown. Licence: MIT.

import { encodeCall, decodeOutputs } from './abi.js';
import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from './address.js';
import { describeFailure } from './registry.js';
import { SourceDisagreement } from './sources.js';
import { buildUnsignedTx, TxError } from './tx-export.js';

/** Most vault addresses a person can type, and the most that are queried in one lookup. */
export const MAX_TYPED_VAULTS = 32;
export const MAX_QUERIED_VAULTS = 64;
/** Newest bonds scanned for vault addresses. Anything older is only covered by typing its vault. */
export const SCAN_LIMIT = 50;
const MAX_INPUT_CHARS = 4096;

// registry-abi.js carries no credit getters, so they are declared here (checked against the artifact in account.test.js).
const getter = (name, inputs) => Object.freeze({ type: 'function', name, inputs, outputs: [{ name: '', type: 'uint256' }], stateMutability: 'view' });
export const CREDIT_ABI = Object.freeze({
  shareCredits: getter('shareCredits', [{ name: 'vault', type: 'address' }, { name: 'account', type: 'address' }]),
  ethCredits: getter('ethCredits', [{ name: 'account', type: 'address' }]),
});

/**
 * Validate the form: one account address and an optional list of vault addresses (space, comma or newline separated).
 * Error texts never repeat what was typed.
 * @returns {{ok: true, value: {account: string, checksum: string, unchecksummed: boolean, vaults: string[]}} | {ok: false, error: string}}
 */
export function parseAccountInput({ account, vaults } = {}) {
  const a = parseAddress(typeof account === 'string' ? account : '');
  if (!a.ok) return { ok: false, error: 'Account address ' + a.error };
  if (a.address === ZERO_ADDRESS) return { ok: false, error: 'Account address must not be the zero address' };
  const text = typeof vaults === 'string' ? vaults : '';
  if (text.length > MAX_INPUT_CHARS) return { ok: false, error: 'The vault list is too long' };
  const parts = text.split(/[\s,]+/).filter(Boolean);
  const out = new Set();
  for (let i = 0; i < parts.length; i++) {
    const v = parseAddress(parts[i]);
    if (!v.ok) return { ok: false, error: `Vault entry ${i + 1} ${v.error}` };
    if (v.address === ZERO_ADDRESS) return { ok: false, error: `Vault entry ${i + 1} must not be the zero address` };
    out.add(v.address);
  }
  if (out.size > MAX_TYPED_VAULTS) return { ok: false, error: `At most ${MAX_TYPED_VAULTS} vault addresses` };
  return { ok: true, value: { account: a.address, checksum: a.checksum, unchecksummed: a.unchecksummed, vaults: [...out] } };
}

/** The ids of the newest `limit` bonds (ascending), for a bounded vault scan. */
export function newestIds(bondCount, limit = SCAN_LIMIT) {
  if (typeof bondCount !== 'bigint' || bondCount <= 0n) return [];
  const first = bondCount > BigInt(limit) ? bondCount - BigInt(limit) + 1n : 1n;
  const ids = [];
  for (let i = first; i <= bondCount; i++) ids.push(i);
  return ids;
}

/** Distinct vault addresses (lower case) of the loaded bonds. */
export function vaultsFromViews(views) {
  const out = new Set();
  for (const v of views || []) {
    if (v && v.bond && v.bond.state !== 0n && typeof v.bond.vault === 'string') out.add(v.bond.vault.toLowerCase());
  }
  return [...out];
}

/** Typed vaults first, then the ones found in bonds, capped. `dropped` says how many did not fit. */
export function mergeVaults(typed, found, max = MAX_QUERIED_VAULTS) {
  const all = [...new Set([...typed, ...found].map((v) => v.toLowerCase()))];
  return { vaults: all.slice(0, max), dropped: Math.max(0, all.length - max) };
}

/**
 * Read the credits of `account` from every active endpoint (Sources._agreeCall: exact agreement or nothing).
 * @returns {Promise<{eth: {amount: bigint|null, error: string|null}, shares: Array<{vault: string, amount: bigint|null, error: string|null}>}>}
 *   amount null = the read failed: UNKNOWN. Throws SourceDisagreement.
 */
export async function readCredits(sources, { account, vaults }) {
  const read = async (fn, args) => {
    const data = encodeCall(fn, args);
    try {
      const amount = await sources._agreeCall(
        async (r) => decodeOutputs(fn, await r.rpc.ethCall(r.registry, data, r.tag))[0],
        'CREDIT_DISAGREE',
        'The two RPC endpoints returned different credit balances. One of them is wrong or lying; nothing is shown.',
      );
      return { amount, error: null };
    } catch (e) {
      if (e instanceof SourceDisagreement) throw e;
      return { amount: null, error: describeFailure(e) };
    }
  };
  const eth = await read(CREDIT_ABI.ethCredits, [account]);
  const shares = [];
  for (const vault of vaults) shares.push({ vault, ...(await read(CREDIT_ABI.shareCredits, [vault, account])) });
  return { eth, shares };
}

/**
 * One unsigned withdrawal of at most the credit just read.
 * @param {{kind: 'shares'|'eth', chainId: bigint, registry: string, credit: bigint, vault?: string, to: string, amount: string}} p
 */
export function buildWithdrawal({ kind, chainId, registry, credit, vault, to, amount }) {
  const text = typeof amount === 'string' ? amount.trim() : '';
  if (!/^[1-9][0-9]{0,77}$/.test(text)) throw new TxError('Amount must be a positive whole number in base units');
  if (typeof credit !== 'bigint' || BigInt(text) > credit) throw new TxError('Amount is larger than the credit that was read');
  if (kind === 'shares') return buildUnsignedTx({ action: 'withdrawShares', chainId, registry, params: { vault: toChecksumAddress(vault), to, amount: text } });
  if (kind === 'eth') return buildUnsignedTx({ action: 'withdrawEth', chainId, registry, params: { to, amount: text } });
  throw new TxError('Unknown withdrawal kind');
}
