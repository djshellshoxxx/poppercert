// hunt-journal.js - pure "where am I and what do I do next" for one commitment, from public data only (the publicView of a
// backup plus chain reads). The phase comes from classifyCommitStatus in commit.js, so the timing rule lives in one place.
// It never sees a proof or a salt and never builds a reveal: the next step is text pointing at popper-cli. Licence: MIT.

import { classifyCommitStatus } from './commit.js';
import { STATE, stateName } from './metrics.js';
import { formatDuration, formatTimestamp, formatNative } from './format.js';

/** Under this many seconds before the reveal deadline the journal shouts. */
export const URGENT_SECONDS = 600n;

const CLI = 'node tools/popper-cli.mjs';
const RPC = '--rpc <your rpc>';

const isOpen = (bond) => !!bond && (bond.state === STATE.ACTIVE || bond.state === STATE.UNBONDING);

/** True when settle() is already callable (strict `>` on both gates, as in the registry). */
export function settlePossible(bond, now) {
  return !!bond && bond.state === STATE.UNBONDING && now > bond.unbondReadyAt && now > bond.holdUntil;
}

/** Why there may be no record, saying only what the bond state and the credits can actually show. */
function explainMissing(view, bond, credits, warnings) {
  const eth = credits?.ethWei ?? null;
  const shares = credits?.shares ?? null;
  warnings.push('no record of this commit on chain. Either the commit transaction was not sent or is not mined yet, or it was already revealed or resolved (refunded or forfeited). The journal does not read event logs, so check your own transaction history.');
  if (!bond) {
    warnings.push(`bond #${view.bondId} does not exist on this registry, or could not be read`);
  } else if (bond.state === STATE.FALSIFIED) {
    warnings.push('the bond is FALSIFIED: if your reveal was the one mined, your deposit and payout are credited to you in the registry; if someone else won and your commit was mined, its record would normally still be there until resolved');
  } else if (bond.state === STATE.WITHDRAWN) {
    warnings.push('the bond is WITHDRAWN: it can not be falsified any more, and a new commit would be rejected');
  }
  if (eth === null) {
    warnings.push('your ETH credits were not checked');
  } else if (eth > 0n) {
    warnings.push(`the hunter address has ${formatNative(eth)} credited in the registry. A mined reveal or a refunding resolve credits the deposit, but credits are per address and not per commit, so this does not prove it came from this one.`);
  } else {
    warnings.push('the hunter address has no ETH credit: nothing was credited, or it was already withdrawn. A forfeited deposit is never credited to you.');
  }
  if (shares !== null && shares > 0n) warnings.push(`the hunter address has ${shares} vault shares credited in the registry (a successful falsification pays in shares)`);
}

/**
 * @param {object} p
 * @param {{chainId: bigint, registry: string, bondId: bigint, hunter: string, commitHash: string}} p.publicView
 * @param {{bondId: bigint, deposit: bigint, committedAt: bigint}|null} p.commit registry getCommit (committedAt 0 = none)
 * @param {object|null} p.bond registry getBond, null when there is no such bond or it was not read
 * @param {{commitMaturity: bigint, revealWindow: bigint}} p.constants
 * @param {bigint} p.now block timestamp
 * @param {boolean|null} p.verifierChanged null = the verifier code could not be checked
 * @param {{ethWei: bigint|null, shares: bigint|null}|null} [p.credits] only used when there is no record
 * @returns {{phase: 'NOT_FOUND'|'MATURING'|'REVEALABLE'|'REFUNDABLE'|'FORFEITABLE', maturesAt: bigint|null,
 *   revealDeadline: bigint|null, secondsToMaturity: bigint|null, secondsLeft: bigint|null, warnings: string[],
 *   next: {action: 'wait'|'reveal'|'resolve'|'retry'|'check'|'collect', command: string}}} `command` uses the literal
 *   `<path>` for the backup file and `<your rpc>`; the caller may fill in the path.
 */
export function journalEntry({ publicView: view, commit, bond, constants, now, verifierChanged, credits = null }) {
  const warnings = [];
  const t = BigInt(now);
  const exists = !!commit && BigInt(commit.committedAt) !== 0n;
  // The registry answers NoSuchCommit for a record filed under another bond id.
  const elsewhere = exists && BigInt(commit.bondId) !== view.bondId;
  const cls = classifyCommitStatus({
    commit: elsewhere ? null : commit,
    bond,
    commitMaturity: constants.commitMaturity,
    revealWindow: constants.revealWindow,
    verifierChanged: verifierChanged === true,
    nowSeconds: t,
  });
  const phase = cls.status;
  const open = phase === 'MATURING' || phase === 'REVEALABLE';
  const secondsToMaturity = phase === 'MATURING' ? cls.maturesAt - t : phase === 'REVEALABLE' ? 0n : null;
  const secondsLeft = open ? cls.deadline - t : null;

  const resume = `${CLI} hunter reveal --backup <path> ${RPC}`;
  let next;
  if (phase === 'NOT_FOUND') {
    const scope = `--registry ${view.registry} --chain ${view.chainId} ${RPC}`;
    if (elsewhere) {
      warnings.push(`a record with this commit hash exists under bond #${commit.bondId}, not bond #${view.bondId}: a reveal for bond #${view.bondId} would revert (NoSuchCommit) and publish the proof. The deposit sits in that record and can only be resolved there.`);
      next = { action: 'check', command: `${CLI} status ${commit.bondId} --who ${view.hunter} ${scope}` };
    } else {
      explainMissing(view, bond, credits, warnings);
      next = credits?.ethWei > 0n
        ? { action: 'collect', command: `${CLI} claimant withdraw-eth --to ${view.hunter} --amount all --from ${view.hunter} ${scope}` }
        : { action: 'check', command: `${CLI} status ${view.bondId} --who ${view.hunter} ${scope}` };
    }
  } else if (phase === 'REFUNDABLE' || phase === 'FORFEITABLE') {
    next = { action: 'resolve', command: `${CLI} hunter resolve --backup <path> ${RPC}` };
    if (phase === 'REFUNDABLE') warnings.push('do not reveal: it would revert and publish the proof. The deposit comes back only after someone calls resolveCommit and you then withdraw it.');
    else if (!bond || verifierChanged === null || verifierChanged === undefined) {
      warnings.push(`the reveal window is over: do not reveal. The ${bond ? 'verifier code was not checked' : 'bond was not read'}, so whether resolveCommit burns the deposit or refunds it is not known. Retry to find out.`);
    } else warnings.push('the reveal window is over: do not reveal. resolveCommit burns the deposit; nobody gets it.');
  } else {
    next = { action: phase === 'MATURING' ? 'wait' : 'reveal', command: resume };
    if (verifierChanged === null || verifierChanged === undefined) {
      warnings.push('the verifier code was not checked: if it changed, a reveal reverts and publishes the proof. Retry before revealing.');
      if (phase === 'REVEALABLE') next = { action: 'retry', command: resume };
    }
    if (!bond) {
      warnings.push('the bond was not read: whether this commit is refundable was not checked. Retry before revealing.');
      if (phase === 'REVEALABLE') next = { action: 'retry', command: resume };
    }
    if (phase === 'REVEALABLE' && secondsLeft < URGENT_SECONDS) {
      warnings.unshift(`URGENT: only ${formatDuration(secondsLeft)} left before the reveal deadline. A reveal mined after it reverts, still publishes the proof, and the deposit is later forfeited.`);
    }
    if (settlePossible(bond, t)) {
      warnings.unshift('SETTLE RACE: the bond is UNBONDING and settle() is already possible, so anyone can settle it before your reveal lands. The reveal would then revert with the proof public; the deposit would be refundable.');
    } else if (bond && bond.state === STATE.UNBONDING) {
      const opensAfter = bond.unbondReadyAt > bond.holdUntil ? bond.unbondReadyAt : bond.holdUntil;
      if (opensAfter < cls.deadline) warnings.push(`the bond is UNBONDING and can be settled after ${formatTimestamp(opensAfter)}, before your reveal deadline: reveal early`);
    }
    warnings.push('a reveal publishes the proof. Commit-reveal does not remove sequencer censorship, transaction ordering risk or state-only verifier front-running, and nothing here says the verifier will accept your proof.');
  }
  if (bond && !isOpen(bond) && phase !== 'NOT_FOUND') warnings.push(`the bond is ${stateName(bond.state)}`);

  return { phase, maturesAt: cls.maturesAt, revealDeadline: cls.deadline, secondsToMaturity, secondsLeft, warnings, next };
}
