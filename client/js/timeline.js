// timeline.js - the lifecycle and challenge-window timeline of one bond: an ordered list of phases (created, unbond
// initiated, unbond timelock, challenge window / hold extension, settle() callable, settled or slashed), each with a label,
// a timestamp, a status and a countdown. PURE over (decoded Bond struct, chain time): no DOM, no network, exact BigInt only.
// The state, the settle-ready test and the unbond countdown come from metrics.js (computeMetrics), never re-derived here.
// Licence: MIT.
//
// Contract timing this mirrors (src/PopperRegistry.sol, read-only):
//   initiateUnbond   unbondReadyAt = now + unbondingPeriod (irreversible)
//   settle           reverts unless state UNBONDING and now > unbondReadyAt and now > holdUntil   (both strict)
//   commitChallenge  challengeDeadline = max(.., now + COMMIT_MATURITY + REVEAL_WINDOW); holdUntil is raised to that
//                    deadline ONLY IF state UNBONDING and now < unbondReadyAt   (strict `<`)
//   revealAndFalsify valid for matures <= now <= matures + REVEAL_WINDOW, matures = committedAt + COMMIT_MATURITY (inclusive)
//   isChallenged     live bond and now <= challengeDeadline
// So at now == unbondReadyAt exactly, settle() still reverts while a fresh commit no longer extends the hold: the hold
// cannot grow any more and settle() opens one second later (docs/audit-prep.md section 7, accepted low).

import { STATE, computeMetrics } from './metrics.js';
import { formatDuration, formatTimestamp } from './format.js';

export const STEP_STATUS = Object.freeze({ DONE: 'done', ACTIVE: 'active', PENDING: 'pending', SKIPPED: 'skipped' });
const { DONE, ACTIVE, PENDING, SKIPPED } = STEP_STATUS;

const REQUIRED_FIELDS = ['createdAt', 'unbondReadyAt', 'unbondingPeriod', 'holdUntil', 'challengeDeadline', 'closedAt'];

const pos = (x) => (typeof x === 'bigint' && x > 0n ? x : null);

/** "in 3h 20m" for a future target, "now" once it has been reached. */
function until(target, now) {
  return target > now ? 'in ' + formatDuration(target - now) : 'now';
}

/** "3d 04h 12m ago"; "just now" when the timestamp is not before chain time; '' when there is no timestamp. */
function ago(ts, now) {
  if (ts === null) return '';
  return now > ts ? formatDuration(now - ts) + ' ago' : 'just now';
}

function step(key, label, status, timestamp, countdown, notes = []) {
  return Object.freeze({ key, label, status, timestamp, time: timestamp === null ? '-' : formatTimestamp(timestamp), countdown, notes: Object.freeze(notes) });
}

/**
 * Derive the ordered lifecycle phases of a bond.
 * @param {object} bond decoded Bond struct (BigInt integers)
 * @param {bigint} now latest block timestamp (chain time, never the wall clock)
 * @param {{challenged?: boolean|null, revealWindow?: bigint|null, commitMaturity?: bigint|null}} [opts]
 *   challenged: the registry's isChallenged(bondId) answer (derived from challengeDeadline when absent);
 *   revealWindow / commitMaturity: REVEAL_WINDOW / COMMIT_MATURITY read from the pinned registry (null = unknown).
 * @returns {{state: string, now: bigint, steps: ReadonlyArray<object>, settleReady: boolean, settleFrom: bigint|null,
 *   challenged: boolean, holdExtended: boolean, holdActive: boolean, commitExtendsHold: boolean, boundarySecond: boolean}}
 *   steps[i] = { key, label, status: 'done'|'active'|'pending'|'skipped', timestamp: bigint|null, time: string, countdown: string, notes: string[] }.
 *   `skipped` marks a phase a closed bond never reached. Several steps may be `active` at once (the challenge window
 *   overlays the bond lifecycle). A bond in state NONE or an unknown state has no steps.
 */
export function deriveTimeline(bond, now, opts = {}) {
  if (!bond || typeof bond !== 'object') throw new TypeError('bond required');
  if (typeof now !== 'bigint' || now < 0n) throw new TypeError('now must be a non-negative BigInt (chain time)');
  for (const f of REQUIRED_FIELDS) if (typeof bond[f] !== 'bigint') throw new TypeError('bond.' + f + ' must be a BigInt');

  const o = opts || {};
  const revealWindow = pos(o.revealWindow);
  const commitMaturity = pos(o.commitMaturity);
  const m = computeMetrics(bond, now, false, 0n);
  const isActive = bond.state === STATE.ACTIVE;
  const isUnbonding = bond.state === STATE.UNBONDING;
  const isFalsified = bond.state === STATE.FALSIFIED;
  const isWithdrawn = bond.state === STATE.WITHDRAWN;
  const live = isActive || isUnbonding;

  const T = bond.unbondReadyAt; // set only by initiateUnbond, so > 0 means unbonding was started
  const H = bond.holdUntil;
  const D = bond.challengeDeadline;
  const closedAt = bond.closedAt;
  const unbonded = T > 0n;
  const unbondStart = unbonded && T >= bond.unbondingPeriod ? T - bond.unbondingPeriod : null;
  const holdExtended = unbonded && H > T;
  const holdActive = isUnbonding && holdExtended && now <= H;
  const challenged = live && (typeof o.challenged === 'boolean' ? o.challenged : D > 0n && now <= D);
  const settleReady = m.settleReady === true;
  const settleFrom = unbonded ? (T > H ? T : H) + 1n : null; // first second at which settle() no longer reverts
  const boundarySecond = isUnbonding && now === T;
  const commitExtendsHold = isUnbonding && now < T;
  const out = { state: m.state, now, settleReady, settleFrom, challenged, holdExtended, holdActive, commitExtendsHold, boundarySecond };
  if (!live && !isFalsified && !isWithdrawn) return { ...out, steps: [] };

  const steps = [];

  // 1. created / active
  steps.push(
    isActive
      ? step('created', 'Bond created and ACTIVE', ACTIVE, bond.createdAt, 'live for ' + formatDuration(m.daysUnbrokenSeconds), [
        'Survival capital accrues while ACTIVE. The bond is fully slashable from the start.',
      ])
      : step('created', 'Bond created', DONE, bond.createdAt, ago(bond.createdAt, now)),
  );

  // 2. unbond initiated
  if (unbonded) {
    steps.push(step('unbond-initiated', 'Unbonding initiated by the claimant', DONE, unbondStart, ago(unbondStart, now), [
      'Irreversible. Start time is unbondReadyAt - unbondingPeriod. The bond stays fully slashable while UNBONDING.',
    ]));
  } else if (isActive) {
    steps.push(step('unbond-initiated', 'Unbonding initiated by the claimant', PENDING, null, 'not started', [
      'The claimant can start unbonding at any time (irreversible). Unbonding period: ' + formatDuration(bond.unbondingPeriod) + '.',
    ]));
  } else {
    steps.push(step('unbond-initiated', 'Unbonding initiated by the claimant', SKIPPED, null, 'never started'));
  }

  // 3. unbond timelock (unbondReadyAt)
  if (isUnbonding && now <= T) {
    steps.push(step('timelock', 'Unbond timelock ends', ACTIVE, T, now === T ? 'ends this second; settle() still reverts until the next second' : 'ends ' + until(T, now), [
      'settle() needs now > unbondReadyAt (strict), so it opens at the earliest one second after this time.',
    ]));
  } else if (isUnbonding || isWithdrawn || (isFalsified && unbonded && closedAt > T)) {
    steps.push(step('timelock', 'Unbond timelock ends', DONE, T, ago(T, now)));
  } else if (isActive) {
    steps.push(step('timelock', 'Unbond timelock ends', PENDING, null, 'unbonding period ' + formatDuration(bond.unbondingPeriod) + ', counted from initiation'));
  } else {
    steps.push(step('timelock', 'Unbond timelock ends', SKIPPED, unbonded ? T : null, unbonded ? 'slashed before the timelock ended' : 'never started'));
  }

  // 4. challenge window / hold extension
  steps.push(challengeStep());

  // 5. settle() callable
  if (isUnbonding) {
    steps.push(settleReady
      ? step('settle-ready', 'settle() callable by anyone', ACTIVE, settleFrom, 'callable now', ['Earliest second at which settle() no longer reverts: now > unbondReadyAt and now > holdUntil.'])
      : step('settle-ready', 'settle() callable by anyone', PENDING, settleFrom, 'callable ' + until(settleFrom, now), [
        'Earliest second at which settle() no longer reverts: now > unbondReadyAt and now > holdUntil' + (holdActive ? ' (a challenge hold is in force).' : '.'),
      ]));
  } else if (isWithdrawn) {
    steps.push(step('settle-ready', 'settle() callable by anyone', DONE, settleFrom, ago(settleFrom, now)));
  } else if (isActive) {
    steps.push(step('settle-ready', 'settle() callable by anyone', PENDING, null, 'after the timelock and any challenge hold'));
  } else {
    steps.push(step('settle-ready', 'settle() callable by anyone', SKIPPED, null, 'not reached: the bond was slashed'));
  }

  // 6. settled / slashed
  if (isWithdrawn) {
    steps.push(step('final', 'Settled (WITHDRAWN)', DONE, closedAt, ago(closedAt, now), ['Shares are credited to the claimant, who withdraws them with withdrawShares.']));
  } else if (isFalsified) {
    steps.push(step('final', 'Slashed (FALSIFIED)', DONE, closedAt, ago(closedAt, now), ['Shares are credited to the hunter, the protocol fee sink and any burned tranche.']));
  } else {
    steps.push(step('final', 'Settled or slashed', PENDING, null, 'open', ['A valid reveal can slash the bond at any time until settle() succeeds.']));
  }

  return { ...out, steps };

  function challengeStep() {
    const label = 'Challenge window and hold extension';
    if (isFalsified) return step('challenge', label, DONE, closedAt, 'valid reveal slashed the bond ' + ago(closedAt, now));
    if (isWithdrawn) {
      return D > 0n
        ? step('challenge', label, DONE, D, 'challenge commit seen; the bond settled unslashed', ['Latest commit window ran to the time shown.'])
        : step('challenge', label, SKIPPED, null, 'no challenge commit on record');
    }
    const notes = [];
    if (isUnbonding) {
      if (now < T) notes.push('A new commit now extends the hold to commit time + maturity + reveal window (at most one window past the timelock).');
      else if (now === T) notes.push('Boundary second: a commit landing at exactly unbondReadyAt is accepted but does NOT extend the hold (commitChallenge uses <, settle uses <=), so the hold cannot grow and settle() opens one second later.');
      else notes.push('New commits no longer extend the hold: commitChallenge extends it only while now < unbondReadyAt.');
    }
    if (holdActive) notes.push('Settlement is held until ' + formatTimestamp(H) + ' (holdUntil).');
    else if (holdExtended && isUnbonding) notes.push('The hold extension ended at ' + formatTimestamp(H) + ' (holdUntil).');
    if (!challenged) {
      if (D > 0n) return step('challenge', label, DONE, D, 'last challenge window closed ' + ago(D, now), notes);
      return step('challenge', label, PENDING, null, 'no challenge commit on record', notes);
    }
    const matures = revealWindow !== null && D >= revealWindow ? D - revealWindow : null;
    let countdown;
    if (matures !== null && now < matures) countdown = 'latest commit matures: reveal opens ' + until(matures, now) + ', closes ' + until(D, now);
    else if (now === D) countdown = 'last second of the reveal window (a reveal at exactly this second is still valid)';
    else countdown = (matures !== null ? 'reveal window open, ' : 'latest reveal window ') + 'closes ' + until(D, now);
    notes.unshift('Window of the latest commit (challengeDeadline, inclusive); earlier commits closed sooner. Only a hunter who holds the proof can reveal.');
    if (matures !== null && commitMaturity !== null && matures >= commitMaturity) {
      notes.push('Latest commit placed at ' + formatTimestamp(matures - commitMaturity) + '; it matures at ' + formatTimestamp(matures) + '.');
    }
    if (isUnbonding && settleReady) {
      notes.push('settle() is already callable although a window is open: a commit at or after unbondReadyAt does not extend the hold. A valid reveal before settle() still slashes; if settle() closes the bond first, an unrevealed commit deposit is refunded.');
    }
    return step('challenge', label, ACTIVE, D, countdown, notes);
  }
}
