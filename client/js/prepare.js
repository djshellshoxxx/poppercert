// prepare.js - pure: what the #/prepare page offers (one entry per state-changing action of the registry, plus the token
// approve) and, for each, whether PopperRegistry would accept it at a given chain time. Nothing here reads the network,
// signs or sends. createBond has its own page; commitChallenge and revealAndFalsify stay with the command line
// (tools/popper-cli.mjs). Guards are copied from src/PopperRegistry.sol (frozen) and each answer names the line; the
// arithmetic and timing come from actions.js and timeline.js, never re-derived here.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { settleStatus, skimOutcome, harvestOutcome, commitStatus, resolveConstants } from './actions.js';
import { deriveTimeline } from './timeline.js';
import { STATE, stateName } from './metrics.js';
import { formatTimestamp } from './format.js';

const field = (key, label, type, extra = {}) => Object.freeze({ key, label, type, optional: false, ...extra });
const BOND = field('bondId', 'Bond id', 'bondId');
const action = (o) => Object.freeze({ needsBond: false, sender: 'anyone', confirm: null, ...o, fields: Object.freeze(o.fields) });

/**
 * Field specification per action. `fields[].key` is the buildUnsignedTx parameter name. `sender` says whose address a
 * simulation needs: 'anyone' (none), 'claimant' (defaults to the bond's claimant) or 'signer' (only the user knows it).
 */
export const PREPARE_ACTIONS = Object.freeze({
  approve: action({
    title: 'approve (vault asset token)',
    who: 'The account that will later pay collateral (createBond or topUp).',
    summary: 'Lets the registry take up to the amount you type of one ERC-20 token from the signing account.',
    irreversible: 'The allowance stays until it is used or you set it again (approve 0 removes it). Anything already taken stays taken.',
    sender: 'signer',
    fields: [field('token', 'Token address (the vault asset)', 'address'), field('amount', 'Amount (raw token units, decimal)', 'uint')],
  }),
  topUp: action({
    title: 'topUp',
    who: 'Anyone, using their own tokens (an approve for the registry must come first).',
    summary: 'Adds collateral to an ACTIVE bond; it becomes part of the bond stake and is slashable like the rest.',
    irreversible: 'You cannot take the added collateral back: it leaves the bond only to the claimant after unbonding, or through a slash.',
    needsBond: true,
    sender: 'signer',
    fields: [
      BOND,
      field('assets', 'Assets to add (raw token units, decimal)', 'uint'),
      field('minSharesOut', 'Minimum vault shares to receive (optional, 0 means no slippage check)', 'uint', { optional: true }),
    ],
  }),
  harvestYield: action({
    title: 'harvestYield',
    who: 'The claimant of the bond only.',
    summary: 'Moves recognised yield (after the protocol fee) out of the bond into the claimant share credit.',
    irreversible: 'The harvested shares leave the slashable stake and the fee is charged; neither is undone.',
    needsBond: true,
    sender: 'claimant',
    fields: [BOND],
  }),
  skimYield: action({
    title: 'skimYield',
    who: 'Anyone.',
    summary: 'Charges the protocol fee on recognised yield of a live bond; a call with nothing to charge changes nothing.',
    irreversible: 'A fee that has been charged is not returned.',
    needsBond: true,
    fields: [BOND],
  }),
  initiateUnbond: action({
    title: 'initiateUnbond',
    who: 'The claimant of the bond only.',
    summary: 'Starts the unbonding clock; the stake stays fully slashable until settle executes.',
    irreversible: 'This cannot be cancelled, and the bond can never go back to ACTIVE.',
    needsBond: true,
    sender: 'claimant',
    confirm: 'I understand this cannot be undone and that the stake stays slashable until settle executes.',
    fields: [BOND],
  }),
  settle: action({
    title: 'settle',
    who: 'Anyone, once the unbonding time and any challenge hold have passed.',
    summary: 'Closes an unbonded bond and credits its shares to the claimant, who then withdraws them.',
    irreversible: 'The bond is closed for good: it can no longer be challenged, and a reveal that was still pending fails.',
    needsBond: true,
    fields: [BOND],
  }),
  withdrawShares: action({
    title: 'withdrawShares',
    who: 'The account that holds the share credit.',
    summary: 'Sends vault shares credited to the signing account to the recipient you type.',
    irreversible: 'Shares sent to the wrong address cannot be pulled back.',
    sender: 'signer',
    fields: [field('vault', 'Vault address', 'address'), field('to', 'Recipient address', 'address'), field('amount', 'Amount (vault shares, raw decimal)', 'uint')],
  }),
  withdrawEth: action({
    title: 'withdrawEth',
    who: 'The account that holds the ETH credit (a refunded commit deposit, for example).',
    summary: 'Sends ETH credited to the signing account to the recipient you type.',
    irreversible: 'ETH sent to the wrong address cannot be pulled back.',
    sender: 'signer',
    fields: [field('to', 'Recipient address', 'address'), field('amount', 'Amount (wei, decimal)', 'uint')],
  }),
  sweepFees: action({
    title: 'sweepFees',
    who: 'Anyone.',
    summary: 'Pushes the protocol fee shares held for one vault to the fixed fee sink; the caller gets nothing.',
    irreversible: 'The shares go to the fee sink and do not come back.',
    fields: [field('vault', 'Vault address', 'address')],
  }),
  resolveCommit: action({
    title: 'resolveCommit',
    who: 'Anyone.',
    summary: 'Settles an unrevealed commit: the deposit is refunded to the hunter or burned, as the contract decides.',
    irreversible: 'The commit record is deleted and can no longer be revealed; a forfeited deposit is burned.',
    needsBond: true,
    fields: [BOND, field('hunter', 'Hunter address', 'address'), field('commitHash', 'Commit hash (0x + 64 hex, public)', 'bytes32')],
  }),
});

const SRC = 'src/PopperRegistry.sol:';
const allowed = (text, line) => ({ status: 'allowed', text: `Allowed: ${text}`, source: line ? SRC + line : null });
const revert = (why, line) => ({ status: 'revert', text: `Would revert at the block that was read, because ${why}`, source: SRC + line });
const unknown = (why, line) => ({ status: 'unknown', text: `Not checked: ${why}`, source: line ? SRC + line : null });

const sameAddress = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const wrongState = (bond, needs, line) =>
  revert(`${needs}; this bond is ${bond.state === STATE.NONE ? 'not created (state NONE)' : stateName(bond.state)} (WrongState).`, line);

/** The claimant check of harvestYield / initiateUnbond: a sentence for the allowed line, or the revert. */
function claimantOnly(bond, signer, line) {
  if (signer && !sameAddress(signer, bond.claimant)) return { bad: revert('only the claimant may call this and the signing account you typed is not the claimant (NotClaimant).', line) };
  return { note: signer ? 'the signing account is the claimant' : `only if signed by the claimant ${bond.claimant}` };
}

const GUARDS = {
  approve: () => unknown('approve is a call to the token, so the registry has no rule for it. Only a simulation says anything.'),
  withdrawShares: () => unknown('the registry refuses more than the signing account\'s credit (InsufficientCredit) or a zero recipient, and this client does not read the credit balance. Only a simulation shows it.', 383),
  withdrawEth: () => unknown('the registry refuses more than the signing account\'s credit (InsufficientCredit), and this client does not read the credit balance. Only a simulation shows it.', 395),
  sweepFees: () => unknown('the registry reverts ZeroAmount when there are no fee shares for this vault, and this client does not read that balance. Only a simulation shows it.', 408),

  topUp({ bond, now, constants, extra }) {
    if (bond.state !== STATE.ACTIVE) return wrongState(bond, 'topUp needs an ACTIVE bond', 153);
    const sk = skimOutcome({ bond, now, constants, yieldInfo: extra.yieldInfo });
    if (sk.status === 'blocked') return revert(`the skim that runs first fails: ${sk.why}.`, 156);
    return allowed('the bond is ACTIVE. This line does not check your approval or balance, the vault\'s answer or minShares: the preflight on this page checks them when a signing address is given, and the simulation checks them when it runs.', 153);
  },

  harvestYield({ bond, now, constants, extra }) {
    if (bond.state !== STATE.ACTIVE) return wrongState(bond, 'harvestYield needs an ACTIVE bond', 186);
    const who = claimantOnly(bond, extra.signer, 187);
    if (who.bad) return who.bad;
    const h = harvestOutcome({ bond, now, constants, yieldInfo: extra.yieldInfo });
    if (h.status === 'blocked') {
      if (!h.skim) return revert(`${h.why}.`, 188); // the skim that runs first failed
      return extra.yieldInfo.reservedShares === null ? revert(`${h.why}.`, 196) : revert(`${h.why}.`, 202);
    }
    if (h.status === 'nothing') {
      const why = `there is nothing to harvest (NothingToHarvest): ${h.why}.`;
      if (h.reserved === undefined) return revert(why, 192);
      return h.skim.sharesAfter <= h.reserved ? revert(why, 198) : revert(why, 204);
    }
    if (h.status !== 'ok') return unknown(`the bond is ACTIVE, but whether there is yield to harvest is unknown: ${h.why}.`, 192);
    return allowed(`${who.note}, and there is recognised yield to move.`, 187);
  },

  skimYield({ bond, now, constants, extra }) {
    if (bond.state !== STATE.ACTIVE && bond.state !== STATE.UNBONDING) return wrongState(bond, 'skimYield needs an ACTIVE or UNBONDING bond', 170);
    const sk = skimOutcome({ bond, now, constants, yieldInfo: extra.yieldInfo });
    if (sk.status === 'blocked') return revert(`${sk.why}.`, 171);
    if (sk.status === 'unknown' || sk.status === 'needs-fee-shares') return unknown(`the bond is live, but the vault values were not all read: ${sk.why}.`, 171);
    if (sk.status === 'noop') return allowed(`it succeeds but charges nothing (${sk.why}).`, 170);
    return allowed('the bond is live and a fee is due.', 170);
  },

  initiateUnbond({ bond, extra }) {
    if (bond.state !== STATE.ACTIVE) return wrongState(bond, 'initiateUnbond needs an ACTIVE bond', 224);
    const who = claimantOnly(bond, extra.signer, 225);
    if (who.bad) return who.bad;
    return allowed(`${who.note}. It cannot be undone and the stake stays slashable until settle executes.`, 225);
  },

  settle({ bond, now }) {
    if (bond.state !== STATE.UNBONDING) return wrongState(bond, 'settle needs an UNBONDING bond', 238);
    const s = settleStatus(bond, now);
    if (!s.ready) {
      return revert(`settle needs chain time after both unbondReadyAt and holdUntil (NotYetWithdrawable). The first second it can pass is ${formatTimestamp(s.readyAt)} (${s.readyAt}).`, 240);
    }
    const open = deriveTimeline(bond, now).challenged;
    return allowed('the unbonding time and any challenge hold have passed.'
      + (open ? ' A commit window is still open: a valid reveal that lands first still slashes, and one that lands after settle fails.' : ''), 240);
  },

  resolveCommit({ bond, now, constants, extra, bondId }) {
    const c = extra.commit;
    if (!c) return unknown('the commit record was not read.', 354);
    if (c.committedAt === 0n || (bondId !== undefined && c.bondId !== bondId)) {
      return revert('there is no live commit by this hunter with this hash on this bond (NoSuchCommit).', 354);
    }
    const s = commitStatus({ commit: c, bond, nowSec: now, constants, verifierBroken: extra.verifierBroken });
    if (s.status === 'refund') return allowed(`the deposit is refunded to the hunter (${s.why}).`, 362);
    // The verifier check matters only for telling a refund from a burn, or a live commit from a refundable one.
    if (s.status === 'forfeit') {
      return extra.verifierBroken === false
        ? allowed('the reveal window is over, so the deposit is burned (nobody receives it).', 366)
        : allowed('the reveal window is over. The verifier code could not be read, so it is unknown whether the deposit is refunded or burned.', 366);
    }
    if (extra.verifierBroken !== false) return unknown('the reveal window is still running and the verifier code could not be read, so it is unknown whether a refund is already open.', 362);
    return revert(`the commit is still live (CommitStillLive) until after ${formatTimestamp(s.deadline)} (${s.deadline}).`, 371);
  },
};

/**
 * Would the registry accept this call at chain time `now`?
 * @param {string} name a PREPARE_ACTIONS key
 * @param {object|null} bond decoded Bond struct, or null when it was not read (ignored by actions without a bond)
 * @param {bigint} now chain time of the block the data was read at (the transaction lands later)
 * @param {object} [constants] registry constants, see actions.js resolveConstants
 * @param {{signer?: string, bondId?: bigint, yieldInfo?: object, commit?: object, verifierBroken?: boolean}} [extra]
 * @returns {{status: 'allowed'|'revert'|'unknown', text: string, source: string|null}} never a promise of success: an
 *   'allowed' answer covers only the registry's own state and caller checks.
 */
export function legality(name, bond, now, constants, extra = {}) {
  if (!Object.hasOwn(PREPARE_ACTIONS, name)) throw new TypeError('unknown action');
  if (typeof now !== 'bigint') throw new TypeError('now must be a BigInt (chain time)');
  if (PREPARE_ACTIONS[name].needsBond && !bond) return unknown('the bond could not be read.');
  return GUARDS[name]({ bond, now, constants: resolveConstants(constants), extra, bondId: extra.bondId });
}
