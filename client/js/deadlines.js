// deadlines.js - pure: the absolute deadlines of bonds and of one looked-up commit, as rows with a UTC time and the time
// remaining against CHAIN time. No new timing rules: the lifecycle comes from timeline.js deriveTimeline, the commit window
// from commit.js classifyCommitStatus, the skim window from the actions.js constants. No DOM, no network. Licence: MIT.

import { deriveTimeline } from './timeline.js';
import { classifyCommitStatus } from './commit.js';
import { DEFAULT_MAX_SKIM_ELAPSED, skimUrgency } from './actions.js';
import { STATE, stateName } from './metrics.js';
import { formatDuration, formatTimestamp } from './format.js';

export const EXPORT_SCHEMA = 'popper-deadlines/v1';
/** Most bonds shown in one table. */
export const MAX_DEADLINE_BONDS = 20;
const MAX_DATE_SECONDS = 8_000_000_000_000n;
const NOT_CHECKED_REASON = 'The bond could not be read, so its deadlines are not known.';

/** UTC text, ISO text (null when out of Date range) and time remaining against `now` (chain time). */
export function describeDeadline(at, now) {
  const left = at - now;
  return {
    utc: formatTimestamp(at),
    iso: at >= 0n && at <= MAX_DATE_SECONDS ? new Date(Number(at) * 1000).toISOString() : null,
    secondsRemaining: left,
    passed: left < 0n,
    remaining: left > 0n ? 'in ' + formatDuration(left) : left === 0n ? 'this second' : formatDuration(-left) + ' ago',
  };
}

const item = (scope, bondId, key, label, at, note) => ({ scope, bondId: String(bondId), key, label, at, note });

/**
 * Deadlines of one bond.
 * @param {{bondId: bigint, bond: object, now: bigint, challenged?: boolean|null, revealWindow?: bigint|null, commitMaturity?: bigint|null}} p
 * @returns {{bondId: string, state: string, rows: object[], notes: string[]}}
 */
export function bondDeadlines({ bondId, bond, now, challenged = null, revealWindow = null, commitMaturity = null }) {
  const out = { bondId: String(bondId), state: stateName(bond.state), rows: [], notes: [] };
  if (bond.state === STATE.NONE) {
    out.notes.push('This bond does not exist.');
    return out;
  }
  const tl = deriveTimeline(bond, now, { challenged, revealWindow, commitMaturity });
  if (bond.state !== STATE.ACTIVE && bond.state !== STATE.UNBONDING) {
    out.notes.push('Closed (' + out.state + '): no open deadlines. A leftover commit can still be resolved, look it up below.');
    return out;
  }
  const add = (key, label, at, note) => out.rows.push(item('bond', bondId, key, label, at, note));
  if (bond.unbondReadyAt > 0n) {
    add('unbond-ready', 'Unbond timelock ends', bond.unbondReadyAt, 'settle() needs block time strictly later than this. The bond stays slashable until settle() succeeds.');
  } else {
    out.notes.push('Unbonding has not started, so there is no unbond or settle date. Unbonding period: ' + formatDuration(bond.unbondingPeriod) + '.');
  }
  if (bond.holdUntil > 0n) add('hold-until', 'Challenge hold until', bond.holdUntil, 'settle() needs block time strictly later than this as well.');
  if (tl.settleFrom !== null) add('settle-from', 'settle() first callable', tl.settleFrom, 'Anyone can call it from this second, unless a new commit moves the hold first.');
  if (bond.challengeDeadline > 0n) {
    add('challenge-deadline', 'Challenge deadline', bond.challengeDeadline, 'Inclusive: last second of the latest commit\'s reveal window. A later commit moves it.');
  }
  const urgency = skimUrgency(now > bond.lastSkimAt ? now - bond.lastSkimAt : 0n);
  add('skim-window', 'Skim window full', bond.lastSkimAt + DEFAULT_MAX_SKIM_ELAPSED,
    'Keeper guidance, not a protocol cut-off: after this, one skim no longer recognises more yield for the extra time (status: ' + urgency + '). The clock restarts only when a fee is charged.');
  return out;
}

/**
 * The two inclusive boundaries of one commit record.
 * @param {{commit: {bondId: bigint, committedAt: bigint}|null, bond?: object|null, commitMaturity: bigint, revealWindow: bigint, verifierChanged?: boolean, now: bigint}} p
 * @returns {{status: string, summary: string, rows: object[]}} without the bond, `status` ignores a closed bond or changed verifier
 */
export function commitDeadlines({ commit, bond = null, commitMaturity, revealWindow, verifierChanged = false, now }) {
  const c = classifyCommitStatus({ commit, bond, commitMaturity, revealWindow, verifierChanged, nowSeconds: now });
  if (c.status === 'NOT_FOUND') return { status: c.status, summary: c.summary, rows: [] };
  // REFUNDABLE = the bond closed in the window or its verifier changed: the registry refuses a reveal from then on.
  const gone = 'For reference only: a reveal is no longer accepted (the bond closed or its verifier code changed). Call resolveCommit for the refund.';
  const note = (open) => (c.status === 'REFUNDABLE' ? gone : open);
  return {
    status: c.status,
    summary: c.summary,
    rows: [
      item('commit', commit.bondId, 'matures-at', 'Commit matures (reveal opens)', c.maturesAt, note('Inclusive: the earliest second a reveal is accepted, while the bond is open and its verifier unchanged.')),
      item('commit', commit.bondId, 'reveal-deadline', 'Reveal deadline', c.deadline, note('Inclusive: the last second a reveal is accepted, while the bond is open and its verifier unchanged. Forfeit needs a later block.')),
    ],
  };
}

/**
 * The downloadable document. Integers are decimal strings; public chain data only. `covered` (bond ids the bond lookup
 * read) and `notChecked` (ids it asked for and could not read) are left out when there was no bond lookup. `noRows` is
 * worked out here: the covered ids with no bond row, so that their absence from `deadlines` is not ambiguous.
 */
export function buildDeadlinesExport({ chainId, registry, block, crossChecked, rows, covered, notChecked }) {
  const doc = {
    schema: EXPORT_SCHEMA,
    note: 'Computed against the block time shown, not your clock. This is not a reminder service, and later transactions can change these times. A bond that has not been falsified is not proof that its claim is true.',
    chainId: String(chainId),
    registry,
    asOfBlock: String(block.number),
    asOfTime: String(block.timestamp),
    crossChecked: !!crossChecked,
    deadlines: rows.map((r) => {
      const d = describeDeadline(r.at, block.timestamp);
      return { scope: r.scope, bondId: r.bondId, key: r.key, label: r.label, unix: String(r.at), utc: d.iso, secondsRemaining: String(d.secondsRemaining), note: r.note };
    }),
  };
  if (covered) doc.covered = covered.map(String);
  if (notChecked) doc.notChecked = notChecked.map((id) => ({ bondId: String(id), reason: NOT_CHECKED_REASON }));
  if (covered) doc.noRows = doc.covered.filter((id) => !rows.some((r) => r.scope === 'bond' && r.bondId === id));
  return doc;
}
