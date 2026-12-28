// topup-tx.js - the top-up preflight behind the #/prepare page: read what topUp depends on through the two-source reader at
// its one pinned block (create-tx.js readForDeposit), then run preflight.js preflightTopUp on it. Each read is judged on its
// own: what was read blocks or warns, what was not is "not checked". It reads only and builds no transaction. The suggested
// minimum needs a previewDeposit that every endpoint in use answered alike; two endpoints that disagree on any read throw
// SourceDisagreement. An empty blocker list is not a promise that the transaction succeeds.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { readForDeposit, CreateError } from './create-tx.js';
import { preflightTopUp } from './preflight.js';

/**
 * @param {{reader: object, registry: string, from: string, view: object, assets: string|bigint, minShares?: string|bigint}} req
 *   reader: connected Sources. view: the reader.loadBonds view of the bond (bond present). from: the signing account.
 *   A blank or missing minShares is 0, which preflight.js warns about and never refuses.
 * @returns {Promise<{blockers: object[], warnings: object[], suggestedMinShares: bigint|null, notChecked: string[],
 *   problems: string[], problem: string|null, allowanceShort: {token: string, allowance: bigint, amount: bigint}|null}>}
 */
export async function topUpPreflight({ reader, registry, from, view, assets, minShares }) {
  const { bond } = view;
  // A slashableAssets read that did not come back is "not checked", not a failing vault.
  const vaultViewOk = view.slashable && !view.unchecked?.includes('slashable') ? view.slashable.ok : null;
  let reads = {};
  const problems = [];
  try {
    const deposit = await readForDeposit(reader, {
      registry: registry.toLowerCase(),
      from: from.toLowerCase(),
      vault: bond.vault.toLowerCase(),
      verifier: bond.verifier.toLowerCase(),
      assets: BigInt(assets),
    });
    reads = deposit.reads;
    for (const [key, outcome] of Object.entries(deposit.outcomes)) {
      // A refusal by asset() or maxDeposit() is an answer: preflight.js blocks on the one and names the other.
      const isAnswer = outcome.status !== 'failed' && (key === 'vaultAsset' || key === 'maxDeposit');
      if (outcome.problem && !isAnswer) problems.push(outcome.problem);
    }
  } catch (e) {
    if (!(e instanceof CreateError)) throw e;
    problems.push(e.message);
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
    problems,
    problem: problems.length ? problems.join('; ') : null,
    allowanceShort: needsApprove && allowance !== undefined && asset !== undefined ? { token: asset, allowance, amount } : null,
  };
}
