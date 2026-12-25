// holdback.js - does a commit hold settlement open, and how long is a reveal safe? The page and the tools warn with these texts, so that
// they say the same thing. Rules of src/PopperRegistry.sol, with now = block.timestamp:
//   commitChallenge  extends holdUntil to the reveal deadline of the commit, but only while now < unbondReadyAt (strict)
//   settle           needs UNBONDING, now > unbondReadyAt and now > holdUntil (both strict)
//   revealAndFalsify needs an open bond and now <= the deadline of the commit; a reveal that reverts has published the proof all the same
// A commit made before unbondReadyAt is therefore covered up to its deadline (one made while ACTIVE too: the shortest unbonding period is
// longer than maturity plus window). One made at or after it is covered only as far as the holdback of an earlier commit. Pure. Licence: MIT.

import { DEFAULT_COMMIT_MATURITY } from './actions.js';
import { formatDuration, formatTimestamp } from './format.js';
import { STATE } from './metrics.js';

/** Seconds below which a time window counts as none: a transaction still has to be signed, sent and mined. */
export const HOLDBACK_MARGIN = 300n;

const isRead = (bond) => typeof bond.unbondReadyAt === 'bigint' && typeof bond.holdUntil === 'bigint';

/** The later of two times in seconds: a transaction sent now is mined after the newest block AND after this moment. */
export const laterOf = (blockTimestamp, wallClock) => (blockTimestamp > wallClock ? blockTimestamp : wallClock);

/**
 * Before a commit: will it hold settlement open? `now` is the pinned block time or later: the commit lands after it, so an earlier holdback
 * counts only if it also leaves HOLDBACK_MARGIN.
 * @returns {string|null} a warning, or null when the commit is covered
 */
export function holdbackWarning(bond, now, commitMaturity = DEFAULT_COMMIT_MATURITY) {
  if (bond.state !== STATE.UNBONDING || typeof now !== 'bigint') return null;
  if (!isRead(bond)) return 'HOLDBACK UNKNOWN: unbondReadyAt and holdUntil were not read, so it is not known whether settle() can close the bond before you can reveal';
  if (now >= bond.unbondReadyAt) {
    if (bond.holdUntil >= now + commitMaturity + HOLDBACK_MARGIN) {
      return `NO NEW HOLDBACK: unbondReadyAt has passed, so your commit does not extend holdUntil (${bond.holdUntil}); reveal after maturity and no later than holdUntil, after which anyone can settle()`;
    }
    return `NO HOLDBACK: unbondReadyAt has passed and holdUntil (${bond.holdUntil}) does not leave ${HOLDBACK_MARGIN} s beyond your commit maturity (${commitMaturity} s), so settle() can close the bond before you can reveal; the deposit is then only refunded through resolveCommit and you cannot win`;
  }
  const left = bond.unbondReadyAt - now;
  if (left <= commitMaturity && bond.holdUntil < bond.unbondReadyAt + commitMaturity) {
    return `HOLDBACK AT RISK: only ${left} s until unbondReadyAt; a commit mined at or after it gets no holdback and settle() can close the bond before it matures`;
  }
  return null;
}

/**
 * After a commit that is MATURING or REVEALABLE: can settle() close the bond before the reveal? A warning and not a reason to withhold the
 * reveal of a mature commit: waiting only makes it worse, a reveal that is first still wins, and the deposit comes back when settle() is
 * first. A commit that still matures has nothing to hurry for: its reveal reverts CommitNotMature and has published the proof.
 * @param {{bond: {state: bigint, unbondReadyAt?: bigint, holdUntil?: bigint}, status: string, maturesAt: bigint, deadline: bigint, now: bigint}} p
 *        `status`, `maturesAt` and `deadline` of commit.js classifyCommitStatus at the block that was read: only that block, and not a clock
 *        that may be fast, says that a commit is mature; `now` = laterOf(newest block, this clock)
 * @returns {string|null}
 */
export function settleRaceWarning({ bond, status, maturesAt, deadline, now }) {
  if (bond.state !== STATE.UNBONDING) return null;
  if (!isRead(bond)) return 'unbondReadyAt and holdUntil were not read, so it is not known whether settle() can land first';
  const heldUntil = laterOf(bond.unbondReadyAt, bond.holdUntil); // the last second at which settle() reverts
  if (heldUntil >= deadline) return null;
  if (now > heldUntil) {
    const open = `SETTLE CAN LAND FIRST: this commit was mined at or after unbondReadyAt, so it does not hold settlement open, and anyone can settle() since ${formatTimestamp(heldUntil)}. `;
    if (status !== 'REVEALABLE') {
      return `${open}Do not reveal before ${formatTimestamp(maturesAt)}: an earlier reveal reverts and still publishes the proof and the salt. Check again then. `
        + 'If the bond was settled in the meantime, do not reveal at all: the deposit is refundable through resolveCommit';
    }
    return `${open}If that lands before your reveal, the reveal reverts and still publishes the proof and the salt, and your deposit is refundable through resolveCommit. `
      + 'Waiting makes it worse: reveal at once, through a private relay where one is available, or do not reveal, which keeps the proof secret and loses the deposit unless the bond closes by the reveal deadline';
  }
  return `THIS COMMIT DOES NOT HOLD SETTLEMENT OPEN: it was mined at or after unbondReadyAt. Anyone can settle() after ${formatTimestamp(heldUntil)} (in ${formatDuration(heldUntil - now)}), `
    + `which is before ${maturesAt > heldUntil ? `it matures at ${formatTimestamp(maturesAt)}` : 'the reveal deadline'}. A reveal that lands after a settle() reverts and still publishes the proof and the salt`;
}

/** With less than this left of the reveal window the tools and the page say so: a reveal must still be signed, sent and mined. */
const SHORT_WINDOW_SECONDS = 600n;

/**
 * What is left of the reveal window of a REVEALABLE commit. A reveal is mined after the block that was read, so the deadline is judged by the
 * later of that block and the clock.
 * @param {{deadline: bigint, block: {number: bigint, timestamp: bigint}|null, wallClock: bigint}} p `block` null: its time is not known
 * @returns {{over: string|null, short: string|null}} over: a reveal sent now reverts, so do not hand one over; short: a warning
 */
export function revealWindowLeft({ deadline, block, wallClock }) {
  const byClock = block === null || wallClock > block.timestamp;
  const left = deadline - (byClock ? wallClock : block.timestamp);
  const closes = formatTimestamp(deadline);
  if (left > 0n) {
    return { over: null, short: left >= SHORT_WINDOW_SECONDS ? null : `only ${formatDuration(left)} left in the reveal window: a reveal mined after ${closes} reverts and still publishes the proof. If it may not be mined in time, do not send it: while the bond is open you can commit again` };
  }
  const by = !byClock ? `the newest block of the endpoint (${block.number})`
    : `this computer's clock${block === null ? '' : ` (the newest block of the endpoint, ${block.number}, is ${formatDuration(wallClock - block.timestamp)} old)`}`;
  return { short: null, over: `the reveal window ${left < 0n ? `closed at ${closes}, ${formatDuration(-left)} ago` : `closes at ${closes}, which is now`} by ${by}: a reveal sent now reverts and still publishes the proof. The proof is still secret, so while the bond is open you can commit it again` };
}
