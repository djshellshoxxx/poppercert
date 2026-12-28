// bond-watch.js - pure: what happened to a claimant's bonds between two looks at them. No DOM, no network, no clock: the
// caller reads the chain, turns each bond into a snapshot and hands the previous and the current one over. Each event is
// reported once per bond (CHALLENGED once per challenge window, CREDIT_WAITING when a credit appears or grows).
// Licence: MIT.
//
// What a snapshot can and cannot show (src/PopperRegistry.sol): a commit raises the bond's challengeDeadline to
// commit time + COMMIT_MATURITY + REVEAL_WINDOW, and that is all the bond record says about it. Who committed, how many
// commits there are, whether they are still pending and whether anyone holds a valid proof are not in the record. A commit
// cannot be seen before it is mined. A commit made while a window is already open only moves the deadline and is not a
// new event. Credits are kept per vault and per account, not per bond. A bond that has not been falsified is never proof
// that its claim is true.

import { deriveTimeline } from './timeline.js';
import { STATE } from './metrics.js';
import { DEFAULT_COMMIT_MATURITY, DEFAULT_REVEAL_WINDOW } from './actions.js';

export const BOND_EVENT = Object.freeze({
  CHALLENGED: 'CHALLENGED',
  UNBONDING: 'UNBONDING',
  FALSIFIED: 'FALSIFIED',
  SETTLE_READY: 'SETTLE_READY',
  CREDIT_WAITING: 'CREDIT_WAITING',
});

/** Events that happen at most once in a bond's life, so a reorg or a flapping endpoint cannot make them repeat. */
const ONCE = Object.freeze([BOND_EVENT.UNBONDING, BOND_EVENT.FALSIFIED, BOND_EVENT.SETTLE_READY]);

/**
 * The few facts about one bond that events are derived from.
 * @param {object} p
 * @param {bigint|string} p.bondId
 * @param {object} p.bond decoded Bond struct
 * @param {bigint} p.now chain time of the block the bond was read at
 * @param {boolean|null} [p.challenged] the registry's isChallenged answer, when it was read
 * @param {bigint|null} [p.commitMaturity] COMMIT_MATURITY of the registry (the protocol value when unknown)
 * @param {bigint|null} [p.revealWindow] REVEAL_WINDOW of the registry (the protocol value when unknown)
 * @param {bigint|null} [p.shareCredit] the claimant's share credit in the bond's vault; null = not read
 */
export function bondSnapshot({ bondId, bond, now, challenged = null, commitMaturity = null, revealWindow = null, shareCredit = null }) {
  const maturity = typeof commitMaturity === 'bigint' && commitMaturity > 0n ? commitMaturity : DEFAULT_COMMIT_MATURITY;
  const window_ = typeof revealWindow === 'bigint' && revealWindow > 0n ? revealWindow : DEFAULT_REVEAL_WINDOW;
  const t = deriveTimeline(bond, now, { challenged, commitMaturity: maturity, revealWindow: window_ });
  return Object.freeze({
    bondId: String(bondId),
    vault: bond.vault.toLowerCase(),
    state: bond.state,
    unbondReadyAt: bond.unbondReadyAt,
    settleFrom: t.settleFrom,
    settleReady: t.settleReady,
    challengeOpen: t.challenged,
    challengeDeadline: bond.challengeDeadline,
    challengeSpan: maturity + window_,
    shareCredit,
  });
}

/** True when a credit is there to be withdrawn that was not there (or was smaller) at the last look. null = not read. */
export function creditArrived(before, after) {
  return typeof after === 'bigint' && after > 0n && (typeof before !== 'bigint' || after > before);
}

/**
 * Events between two snapshots of the same bond. `prev` null means this is the first look: what is the case now is
 * reported (an open challenge window, unbonding, a falsification, a settle that is callable, a credit).
 * @returns {Array<{event: string, bondId: string}>}
 */
export function bondEvents(prev, cur) {
  if (prev && prev.bondId !== cur.bondId) throw new TypeError('the two snapshots are of different bonds');
  const out = [];
  const add = (event, fields) => out.push({ event, bondId: cur.bondId, ...fields });

  let challenged;
  if (!prev) challenged = cur.challengeOpen;
  else {
    // A later deadline is a new commit. It is news unless the window was open and the commit fell inside it.
    challenged = cur.challengeDeadline > prev.challengeDeadline
      && (!prev.challengeOpen || cur.challengeDeadline - cur.challengeSpan > prev.challengeDeadline);
  }
  if (challenged) add(BOND_EVENT.CHALLENGED, { challengeDeadline: cur.challengeDeadline, challengeOpen: cur.challengeOpen });

  if (prev ? prev.unbondReadyAt === 0n && cur.unbondReadyAt > 0n : cur.state === STATE.UNBONDING) {
    add(BOND_EVENT.UNBONDING, { unbondReadyAt: cur.unbondReadyAt });
  }
  if (cur.state === STATE.FALSIFIED && (!prev || prev.state !== STATE.FALSIFIED)) add(BOND_EVENT.FALSIFIED, {});
  if (cur.settleReady && !(prev && prev.settleReady)) add(BOND_EVENT.SETTLE_READY, { settleFrom: cur.settleFrom });
  if (creditArrived(prev ? prev.shareCredit : null, cur.shareCredit)) {
    add(BOND_EVENT.CREDIT_WAITING, { vault: cur.vault, shares: cur.shareCredit });
  }
  return out;
}

/** The state of a watch before its first look. */
export function newWatch() {
  return Object.freeze({ started: false, bonds: new Map(), vaultCredits: new Map(), ethCredit: null, reported: new Set() });
}

/**
 * One look at all the claimant's bonds. A credit that could not be read keeps its last known value. Share credit is one
 * figure per vault, so it gives one CREDIT_WAITING per vault (with every bond of that vault in `bondIds`), not one per bond.
 * The ETH credit belongs to the account: its CREDIT_WAITING has bondId null.
 * @param {ReturnType<typeof newWatch>} state
 * @param {{bonds: object[], ethCredit?: bigint|null}} look snapshots from bondSnapshot
 * @returns {{events: object[], state: object}} `state` is new; the one passed in is not changed
 */
export function watchStep(state, { bonds, ethCredit = null }) {
  const next = {
    started: true,
    bonds: new Map(state.bonds),
    vaultCredits: new Map(state.vaultCredits),
    ethCredit: typeof ethCredit === 'bigint' ? ethCredit : state.ethCredit,
    reported: new Set(state.reported),
  };
  const events = [];
  const atStart = !state.started;
  const vaults = new Map();
  for (const snap of bonds) {
    const prev = state.bonds.get(snap.bondId) || null;
    for (const e of bondEvents(prev, snap)) {
      if (e.event === BOND_EVENT.CREDIT_WAITING) continue; // per vault, below
      const key = e.event + ':' + e.bondId;
      if (ONCE.includes(e.event)) {
        if (next.reported.has(key)) continue;
        next.reported.add(key);
      }
      events.push({ ...e, atStart });
    }
    next.bonds.set(snap.bondId, snap);
    const v = vaults.get(snap.vault) || { shares: null, bondIds: [] };
    v.bondIds.push(snap.bondId);
    if (typeof snap.shareCredit === 'bigint') v.shares = snap.shareCredit;
    vaults.set(snap.vault, v);
  }
  for (const [vault, v] of vaults) {
    if (v.shares === null) continue;
    if (creditArrived(state.vaultCredits.get(vault), v.shares)) {
      events.push({ event: BOND_EVENT.CREDIT_WAITING, bondId: v.bondIds[0], bondIds: v.bondIds, vault, shares: v.shares, atStart });
    }
    next.vaultCredits.set(vault, v.shares);
  }
  if (creditArrived(state.ethCredit, ethCredit)) {
    events.push({ event: BOND_EVENT.CREDIT_WAITING, bondId: null, wei: ethCredit, atStart });
  }
  return { events, state: next };
}
