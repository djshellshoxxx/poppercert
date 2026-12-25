// topup-tx.js - the top-up preflight behind the #/prepare page: read what topUp depends on through the two-source reader at
// its one pinned block, then run preflight.js preflightTopUp on it. The reads are create-tx.js readForCreate (the deposit
// path of topUp and createBond is the same); it also reads the registry constants and validateClaim, which a top-up does
// not use. It reads only and builds no transaction. A read that fails or cannot be cross-checked is "not checked" and
// gives no suggested minimum; two endpoints that disagree throw SourceDisagreement. An empty blocker list is not a promise
// that the transaction succeeds.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { readForCreate, CreateError } from './create-tx.js';
import { preflightTopUp } from './preflight.js';

/**
 * @param {{reader: object, registry: string, from: string, view: object, assets: string|bigint, minShares?: string|bigint}} req
 *   reader: connected Sources. view: the reader.loadBonds view of the bond (bond present). from: the signing account.
 *   A blank or missing minShares is 0, which preflight.js warns about and never refuses.
 * @returns {Promise<{blockers: object[], warnings: object[], suggestedMinShares: bigint|null, notChecked: string[],
 *   problem: string|null, allowanceShort: {token: string, allowance: bigint, amount: bigint}|null}>}
 */
export async function topUpPreflight({ reader, registry, from, view, assets, minShares }) {
  const { bond } = view;
  // A slashableAssets read that did not come back is "not checked", not a failing vault.
  const vaultViewOk = view.slashable && !view.unchecked?.includes('slashable') ? view.slashable.ok : null;
  let reads = {};
  let problem = null;
  try {
    ({ reads } = await readForCreate(reader, {
      registry: registry.toLowerCase(),
      from: from.toLowerCase(),
      vault: bond.vault.toLowerCase(),
      verifier: bond.verifier.toLowerCase(),
      claimParams: bond.claimParams,
      assets: BigInt(assets),
    }));
  } catch (e) {
    if (!(e instanceof CreateError)) throw e;
    problem = e.message;
  }
  const result = preflightTopUp({
    bond,
    assets,
    minShares: minShares === undefined || minShares === '' ? 0n : minShares,
    reads: { ...reads, from, vaultViewOk },
  });
  const { asset, allowance, assets: amount, needsApprove, notChecked } = result.facts;
  return {
    blockers: result.blockers,
    warnings: result.warnings,
    suggestedMinShares: result.suggestedMinShares,
    notChecked,
    problem,
    allowanceShort: needsApprove && allowance !== undefined && asset !== undefined ? { token: asset, allowance, amount } : null,
  };
}
