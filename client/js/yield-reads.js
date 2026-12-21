// yield-reads.js - the ERC-4626 vault reads that turn the bond detail's skim / harvest rows from "estimate" / UNKNOWN into the
// exact answer of PopperRegistry._skim and harvestYield. Which reads are needed is decided ONLY by actions.js neededVaultReads
// (the same bond, chain time, constants and live value the panel itself uses); this file only performs them.
//
// Read-only eth_call, at the SAME pinned block as every other read of the bond (RegistryReader.tag), on every active endpoint.
// Fail closed: a read that fails on any endpoint, an unpinned load, an answer the endpoints do not agree on, or anything
// unexpected leaves `view.yieldReads` UNSET, which the panel shows as UNKNOWN / "estimate" and never as a guess. Nothing here
// throws into the loader. Licence: MIT.

import { encodeCall, decodeOutputs } from './abi.js';
import { STATE } from './metrics.js';
import { neededVaultReads } from './actions.js';

/** The two ERC-4626 views the registry calls in _skim (convertToShares of the fee) and harvestYield (previewWithdraw, convertToShares). */
const vaultFn = (name) => ({
  type: 'function',
  name,
  inputs: [{ name: 'assets', type: 'uint256' }],
  outputs: [{ name: '', type: 'uint256' }],
  stateMutability: 'view',
});
export const YIELD_VAULT_FNS = Object.freeze({ convertToShares: vaultFn('convertToShares'), previewWithdraw: vaultFn('previewWithdraw') });

/** neededVaultReads answers in at most two rounds (fee shares, then reserve + harvest); the extra round is slack, never a loop. */
export const MAX_ROUNDS = 3;

/**
 * `loadBonds` options for the bond detail (pass alongside claimLoadOpts). Without a known YIELD_FEE_BPS no fee can be computed, so
 * no read is asked for. List pages and the badge never pass these: no vault read is made for them.
 * @param {{yieldFeeBps?: bigint|null}} info connect() result
 */
export function yieldLoadOpts(info) {
  return info && typeof info.yieldFeeBps === 'bigint' ? { yieldReads: { yieldFeeBps: info.yieldFeeBps } } : {};
}

/**
 * The vault reads for one loaded view, read from ONE endpoint at its pinned block.
 * @param {{rpc: object, tag: string, block: {timestamp: bigint}}} reader a connected RegistryReader
 * @param {object} view loaded bond view (bond, slashable)
 * @param {{yieldFeeBps: bigint}} opts
 * @returns {Promise<{feeShares?: bigint, reservedShares?: bigint, harvestShares?: bigint} | null>} the reads (an empty object when
 *   none are needed), or null when they cannot be made exactly (the caller leaves `yieldReads` unset). Never throws.
 */
export async function readYieldReads(reader, view, opts) {
  try {
    const bond = view && view.bond;
    if (!bond || (bond.state !== STATE.ACTIVE && bond.state !== STATE.UNBONDING)) return null;
    if (!opts || typeof opts.yieldFeeBps !== 'bigint') return null;
    const sl = view.slashable;
    if (!sl || sl.ok !== true || typeof sl.assets !== 'bigint') return null; // no live value: nothing to decide, nothing to read
    if (!reader || !reader.rpc || reader.tag === 'latest' || !reader.block || typeof reader.block.timestamp !== 'bigint') return null; // unpinned: not the same block
    const now = reader.block.timestamp; // chain time of the pinned block, exactly what view.metrics.now is built from
    const constants = { yieldFeeBps: opts.yieldFeeBps };
    const reads = {};
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const need = neededVaultReads({ bond, now, constants, yieldInfo: { liveOk: true, live: sl.assets, ...reads }, wantHarvest: true });
      if (need.length === 0) return reads;
      if (need.some((n) => !YIELD_VAULT_FNS[n.method] || Object.prototype.hasOwnProperty.call(reads, n.key))) return null;
      const calls = need.map((n) => ({ to: bond.vault, data: encodeCall(YIELD_VAULT_FNS[n.method], [n.arg]) }));
      const rs = await reader.rpc.ethCallBatch(calls, reader.tag);
      if (!Array.isArray(rs) || rs.length !== need.length) return null;
      for (let i = 0; i < need.length; i++) {
        if (!rs[i] || !rs[i].ok) return null; // a failed or reverted read is "unknown", not zero and not a guess
        const [value] = decodeOutputs(YIELD_VAULT_FNS[need[i].method], rs[i].data);
        if (typeof value !== 'bigint') return null;
        reads[need[i].key] = value;
      }
    }
    return null; // still asking after the last round: refuse to guess
  } catch (_) {
    return null;
  }
}

/**
 * Read and attach `yieldReads` to every view from ONE endpoint (called by RegistryReader.loadBonds when asked). A view whose
 * reads could not be made has no `yieldReads` property at all. Never throws.
 */
export async function attachYieldReads(reader, views, opts) {
  await Promise.all(views.map(async (v) => {
    const r = await readYieldReads(reader, v, opts);
    if (r) v.yieldReads = r;
    else delete v.yieldReads;
  }));
}

const keyOf = (r) => Object.keys(r).sort().map((k) => k + '=' + String(r[k])).join(';');

/**
 * Cross-endpoint agreement (Sources.loadBonds): the primary's `yieldReads` stand only if EVERY other active endpoint read the
 * same values at the same block. A missing read or a different value on any endpoint unsets them (UNKNOWN in the panel); it
 * never throws and never changes the connection verdict, because the panel only ever displays what two endpoints both said.
 * @param {object} primary the primary endpoint's view
 * @param {Array<object|null>} others the same bond's view from each other active endpoint (null: that endpoint failed)
 */
export function agreeYieldReads(primary, others) {
  if (!primary || !primary.yieldReads) return;
  const mine = keyOf(primary.yieldReads);
  if (others.some((o) => !o || !o.yieldReads || keyOf(o.yieldReads) !== mine)) delete primary.yieldReads;
}
