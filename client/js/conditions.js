// conditions.js - pure: the terms of one bond in plain language, for anyone about to rely on it or stake against it. Numbers
// come from the registry constants and the bond itself, never from prose. The last item always says that a bond nobody has
// falsified is not proof its claim is true. Returns [{id, text}]; no I/O. Licence: MIT.

import { claimCaveat } from './claims.js';
import { STATE, stateName } from './metrics.js';
import { formatDuration, formatRatio, formatTimestamp } from './format.js';

const pct = (bps) => formatRatio(bps, 100n, 2) + '%';
const orUnknown = (v) => (typeof v === 'bigint' ? pct(v) : 'a share (the constant could not be read)');

function stakeText(bond, now, verifierChanged) {
  const period = formatDuration(bond.unbondingPeriod);
  if (verifierChanged && (bond.state === STATE.ACTIVE || bond.state === STATE.UNBONDING)) {
    return `The bond is ${stateName(bond.state)}, but the verifier code is not the code pinned in the bond. While that is so the registry refuses commits and reveals: the bond cannot be falsified and the stake is not really at risk.`;
  }
  if (bond.state === STATE.ACTIVE) {
    return `The stake is slashable now. Starting to unbond does not end that: it stays slashable through UNBONDING (at least ${period}) until settle actually executes.`;
  }
  if (bond.state === STATE.UNBONDING) {
    const gate = bond.holdUntil > bond.unbondReadyAt ? bond.holdUntil : bond.unbondReadyAt;
    const passed = typeof now === 'bigint' && now > gate;
    // commitChallenge moves holdUntil only while block.timestamp < unbondReadyAt (src/PopperRegistry.sol, D16)
    const canPush = typeof now !== 'bigint' || now < bond.unbondReadyAt;
    return `The bond is UNBONDING and the stake is still slashable until settle actually executes. ${passed ? 'Settle is allowed now, but until somebody calls it a valid proof still wins.' : `Settle is possible after ${formatTimestamp(gate)} at the earliest${canPush ? ' (a new commit can push that back)' : ''}.`}`;
  }
  if (bond.state === STATE.FALSIFIED || bond.state === STATE.WITHDRAWN) {
    return `The bond is closed (${stateName(bond.state)}): no stake is at risk in it any more. The figures above are history, not locked money.`;
  }
  return `The bond state is ${stateName(bond.state)}; this tool cannot say whether any stake is at risk.`;
}

/**
 * @param {{bond: object, info?: object|null, kind?: string|null, claim?: {ok: boolean, error?: string}|null, now?: bigint|null, verifierChanged?: boolean}} req
 *   bond: decoded Bond; info: RegistryReader.connect() result (yieldFeeBps, slashFeeBps, maxTrancheBps); kind: verifier claim
 *   kind or null; claim: decodeClaim result; now: chain time of the pinned block;
 *   verifierChanged: true when the code at the verifier is known to differ from the codehash pinned in the bond.
 * @returns {Array<{id: string, text: string}>}
 */
export function bondConditions({ bond, info = null, kind = null, claim = null, now = null, verifierChanged = false }) {
  const items = [];
  const add = (id, text) => items.push({ id, text });
  add('slashable', stakeText(bond, now, verifierChanged));
  // revealAndFalsify and _slash (src/PopperRegistry.sol) have no hunter != claimant check, so unbonding is not the only exit
  add('no-cancel', 'The claimant cannot cancel the bond: there is no cancel function. The regular way to get the stake back is initiateUnbond (irreversible), the unbonding period, then settle. But the claimant is not barred from falsifying it. While the bond can be falsified, a claimant who can produce a valid proof can commit and reveal against its own bond (from its own or any other address) about 10 minutes after its commit, without waiting for unbonding. It gets the shares back as the falsifier and loses the slash fee and the burned tranche.');
  add('yield-fee', `The protocol takes ${orUnknown(info?.yieldFeeBps)} of recognised vault yield as a fee.`);
  add('slash', `If it is falsified, the protocol takes ${orUnknown(info?.slashFeeBps)} of the shares as a fee and ${pct(bond.trancheBps)} of them is burned (this bond's tranche, at most ${orUnknown(info?.maxTrancheBps)}); the hunter gets the rest.`);
  add('shares', 'Payouts are vault shares, not the underlying asset. Turning shares into assets is a separate call to the vault, which may delay or refuse it.');
  add('vault-risk', 'The stake sits in the vault. A loss, pause, upgrade or block in that vault or its asset shrinks or traps what a hunter or claimant gets.');
  const caveat = kind ? claimCaveat(kind) : '';
  if (caveat) add('verifier', `Verifier kind ${kind}: ${caveat}`);
  else add('verifier', 'Unknown verifier kind: this tool cannot tell what would falsify this claim, or whether anything can. Read the verifier source and its codehash yourself.');
  if (claim && claim.ok === false) add('claim-undecodable', `The claim parameters do not decode for this kind (${claim.error}).`);
  add('not-proof', 'A bond that has not been falsified is not proof that its claim is true.');
  return items;
}
