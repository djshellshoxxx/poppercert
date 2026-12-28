// bond-watch.test.js - the pure events between two snapshots of a claimant's bonds. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOND_EVENT, bondSnapshot, bondEvents, creditArrived, newWatch, watchStep } from '../js/bond-watch.js';

const VAULT = '0x' + 'bb'.repeat(20);
const T = 1_000_000n;
const SPAN = 600n + 86400n;
const snap = (over = {}, { now = T, id = 1n, ...rest } = {}) => bondSnapshot({
  bondId: id,
  now,
  bond: {
    claimant: '0x' + '01'.repeat(20), state: 1n, createdAt: 100n, unbondReadyAt: 0n, unbondingPeriod: 1209600n, holdUntil: 0n,
    challengeDeadline: 0n, closedAt: 0n, vault: VAULT, ...over,
  },
  ...rest,
});
const names = (events) => events.map((e) => e.event);

test('the event names are the five the tool documents', () => {
  assert.deepEqual(Object.values(BOND_EVENT), ['CHALLENGED', 'UNBONDING', 'FALSIFIED', 'SETTLE_READY', 'CREDIT_WAITING']);
});

test('a quiet bond has no events, at the first look or later', () => {
  assert.deepEqual(bondEvents(null, snap()), []);
  assert.deepEqual(bondEvents(snap(), snap({}, { now: T + 5n })), []);
  assert.deepEqual(bondEvents(null, snap({ state: 4n, unbondReadyAt: 500n, closedAt: 600n, challengeDeadline: 700n })), []);
});

test('CHALLENGED: a new window, not a further commit inside it, and again after it closed', () => {
  const open = snap({ challengeDeadline: T + SPAN });
  assert.deepEqual(names(bondEvents(snap(), open)), ['CHALLENGED']);
  assert.deepEqual(names(bondEvents(null, open)), ['CHALLENGED']);
  assert.deepEqual(bondEvents(open, open), []);
  assert.deepEqual(bondEvents(open, snap({ challengeDeadline: T + SPAN + 100n }, { now: T + 100n })), []);
  // a commit in the last second of a window is still inside it (isChallenged is inclusive); one second later is a new window
  assert.deepEqual(bondEvents(open, snap({ challengeDeadline: T + 2n * SPAN }, { now: T + SPAN })), []);
  assert.deepEqual(names(bondEvents(open, snap({ challengeDeadline: T + 2n * SPAN + 1n }, { now: T + SPAN + 1n }))), ['CHALLENGED']);
  // the first window closed, then a commit: both seen closed in between and both inside one gap between looks
  const closed = snap({ challengeDeadline: T + SPAN }, { now: T + SPAN + 1n });
  const again = snap({ challengeDeadline: T + 2n * SPAN + 5n }, { now: T + SPAN + 10n });
  assert.deepEqual(names(bondEvents(closed, again)), ['CHALLENGED']);
  assert.deepEqual(names(bondEvents(open, again)), ['CHALLENGED']);
  // a commit whose window opened and closed between two looks is still seen
  const [missed] = bondEvents(snap(), snap({ challengeDeadline: T + SPAN }, { now: T + SPAN + 50n }));
  assert.equal(missed.challengeOpen, false);
});

test('UNBONDING, SETTLE_READY and FALSIFIED are each reported on the change only', () => {
  const unbonding = snap({ state: 2n, unbondReadyAt: T + 100n });
  const ready = snap({ state: 2n, unbondReadyAt: T + 100n }, { now: T + 101n });
  const boundary = snap({ state: 2n, unbondReadyAt: T + 100n }, { now: T + 100n });
  const falsified = snap({ state: 3n, unbondReadyAt: T + 100n, closedAt: T + 102n });
  assert.deepEqual(names(bondEvents(snap(), unbonding)), ['UNBONDING']);
  assert.deepEqual(bondEvents(unbonding, boundary), []); // settle still reverts at exactly unbondReadyAt
  assert.deepEqual(names(bondEvents(boundary, ready)), ['SETTLE_READY']);
  assert.deepEqual(bondEvents(ready, ready), []);
  assert.deepEqual(names(bondEvents(ready, falsified)), ['FALSIFIED']);
  assert.deepEqual(bondEvents(falsified, falsified), []);
  assert.deepEqual(names(bondEvents(null, ready)), ['UNBONDING', 'SETTLE_READY']);
  // unbonding started and the bond closed between two looks
  assert.deepEqual(names(bondEvents(snap(), snap({ state: 4n, unbondReadyAt: T + 1n, closedAt: T + 2n }))), ['UNBONDING']);
  assert.throws(() => bondEvents(snap(), snap({}, { id: 2n })), TypeError);
});

test('CREDIT_WAITING when a credit appears or grows; an unread credit is not zero', () => {
  assert.equal(creditArrived(null, 1n), true);
  assert.equal(creditArrived(1n, 1n), false);
  assert.equal(creditArrived(5n, 1n), false);
  assert.equal(creditArrived(0n, null), false);
  assert.deepEqual(names(bondEvents(snap({}, { shareCredit: 0n }), snap({}, { shareCredit: 3n }))), ['CREDIT_WAITING']);
});

test('watchStep: one share credit per vault, carried over an unread look, and no repeat after a reorg', () => {
  const two = (credit, over = {}) => [snap(over, { id: 1n, shareCredit: credit }), snap({}, { id: 2n, shareCredit: credit })];
  let { events, state } = watchStep(newWatch(), { bonds: two(4n), ethCredit: 0n });
  assert.deepEqual(events.map((e) => [e.event, e.bondIds, e.atStart]), [['CREDIT_WAITING', ['1', '2'], true]]);
  ({ events, state } = watchStep(state, { bonds: two(null), ethCredit: null }));
  assert.deepEqual(events, []);
  ({ events, state } = watchStep(state, { bonds: two(4n), ethCredit: 0n }));
  assert.deepEqual(events, []);
  ({ events, state } = watchStep(state, { bonds: two(4n), ethCredit: 8n }));
  assert.deepEqual(events.map((e) => [e.bondId, e.wei]), [[null, 8n]]);
  ({ state } = watchStep(state, { bonds: two(4n), ethCredit: null }));
  ({ events, state } = watchStep(state, { bonds: two(4n), ethCredit: 8n })); // unread in between: still the same credit
  assert.deepEqual(events, []);
  const dead = two(4n, { state: 3n, closedAt: T });
  ({ events, state } = watchStep(state, { bonds: dead }));
  assert.deepEqual(names(events), ['FALSIFIED']);
  ({ state } = watchStep(state, { bonds: two(4n) })); // a reorg takes it back ...
  ({ events } = watchStep(state, { bonds: dead })); // ... and brings it again
  assert.deepEqual(events, []);
});

test('watchStep does not change the state it was given', () => {
  const start = newWatch();
  watchStep(start, { bonds: [snap({ state: 3n, closedAt: T }, { shareCredit: 1n })], ethCredit: 1n });
  assert.equal(start.started, false);
  assert.equal(start.bonds.size + start.vaultCredits.size + start.reported.size, 0);
});
