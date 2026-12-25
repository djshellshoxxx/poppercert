// hunt-journal.test.js - phases, boundaries, warnings and next steps of the pure journal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { journalEntry, settlePossible, URGENT_SECONDS } from '../js/hunt-journal.js';
import { STATE } from '../js/metrics.js';
import * as commitModule from '../js/commit.js';

const view = { chainId: 31337n, registry: '0x' + 'aA'.repeat(20), bondId: 1n, hunter: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', commitHash: '0x' + '12'.repeat(32) };
const constants = { commitMaturity: 600n, revealWindow: 86400n };
const AT = 1_000_000n; // committedAt
const MATURE = AT + 600n;
const DEADLINE = MATURE + 86400n;
const rec = { bondId: 1n, deposit: 10n ** 16n, committedAt: AT };
const bond = (over = {}) => ({ state: STATE.ACTIVE, closedAt: 0n, unbondReadyAt: 0n, holdUntil: 0n, vault: '0x' + 'bB'.repeat(20), ...over });
const entry = (over = {}) => journalEntry({ publicView: view, commit: rec, bond: bond(), constants, now: MATURE, verifierChanged: false, ...over });
const has = (e, re) => e.warnings.some((w) => re.test(w));

test('the classification export the journal depends on still exists', () => {
  assert.equal(typeof commitModule.classifyCommitStatus, 'function');
});

test('boundaries: one second each side of maturity and of the deadline', () => {
  const cases = [
    [MATURE - 1n, 'MATURING', 'wait', 1n, 86401n],
    [MATURE, 'REVEALABLE', 'reveal', 0n, 86400n],
    [MATURE + 1n, 'REVEALABLE', 'reveal', 0n, 86399n],
    [DEADLINE - 1n, 'REVEALABLE', 'reveal', 0n, 1n],
    [DEADLINE, 'REVEALABLE', 'reveal', 0n, 0n],
    [DEADLINE + 1n, 'FORFEITABLE', 'resolve', null, null],
  ];
  for (const [now, phase, action, toMature, left] of cases) {
    const e = entry({ now });
    assert.equal(e.phase, phase, `${now}`);
    assert.equal(e.next.action, action);
    assert.equal(e.secondsToMaturity, toMature);
    assert.equal(e.secondsLeft, left);
    assert.equal(e.maturesAt, MATURE);
    assert.equal(e.revealDeadline, DEADLINE);
  }
});

test('the URGENT warning starts strictly under 600 seconds before the deadline', () => {
  assert.equal(URGENT_SECONDS, 600n);
  assert.ok(!has(entry({ now: DEADLINE - 600n }), /URGENT/));
  const e = entry({ now: DEADLINE - 599n });
  assert.match(e.warnings[0], /URGENT.*forfeited/);
  assert.ok(has(entry({ now: DEADLINE }), /URGENT/));
  assert.ok(!has(entry({ now: DEADLINE + 1n }), /URGENT/));
});

test('REFUNDABLE: bond closed inside the window or verifier changed; closed after it forfeits', () => {
  for (const e of [
    entry({ bond: bond({ state: STATE.WITHDRAWN, closedAt: DEADLINE }) }),
    entry({ verifierChanged: true }),
    entry({ bond: bond({ state: STATE.FALSIFIED, closedAt: AT + 1n }), now: DEADLINE + 5000n }),
  ]) {
    assert.equal(e.phase, 'REFUNDABLE');
    assert.equal(e.next.action, 'resolve');
    assert.match(e.next.command, /hunter resolve --backup <path> --rpc <your rpc>$/);
    assert.ok(has(e, /do not reveal/));
  }
  assert.equal(entry({ bond: bond({ state: STATE.WITHDRAWN, closedAt: DEADLINE + 1n }), now: DEADLINE + 2n }).phase, 'FORFEITABLE');
});

test('settle race: only when UNBONDING and both gates are strictly past', () => {
  const b = bond({ state: STATE.UNBONDING, unbondReadyAt: MATURE - 10n, holdUntil: MATURE - 5n });
  assert.ok(settlePossible(b, MATURE));
  assert.ok(!settlePossible(b, MATURE - 5n), 'at holdUntil exactly is not yet');
  const timelock = bond({ state: STATE.UNBONDING, unbondReadyAt: MATURE, holdUntil: 0n });
  assert.ok(!settlePossible(timelock, MATURE), 'at unbondReadyAt exactly is not yet');
  assert.ok(settlePossible(timelock, MATURE + 1n));
  assert.ok(!settlePossible(bond(), MATURE));
  const e = entry({ bond: b });
  assert.match(e.warnings[0], /SETTLE RACE/);
  assert.ok(has(entry({ bond: b, now: MATURE - 6n }), /can be settled after/), 'announced before it opens');
  const held = bond({ state: STATE.UNBONDING, unbondReadyAt: AT, holdUntil: DEADLINE });
  assert.ok(!has(entry({ bond: held }), /settle/i), 'holdback covering the window: no settle warning');
});

test('an unchecked verifier or bond never says reveal', () => {
  for (const over of [{ verifierChanged: null }, { bond: null }]) {
    const e = entry(over);
    assert.equal(e.phase, 'REVEALABLE');
    assert.equal(e.next.action, 'retry');
    assert.ok(has(e, /not (checked|read)/));
  }
});

test('FORFEITABLE with an unchecked verifier or bond says it may be refundable instead', () => {
  const now = DEADLINE + 1n;
  for (const over of [{ verifierChanged: null }, { bond: null }]) {
    const e = entry({ now, ...over });
    assert.equal(e.phase, 'FORFEITABLE');
    assert.ok(has(e, /not (checked|read).*refund/), e.warnings.join('\n'));
    assert.ok(!has(e, /nobody gets it/), 'not stated as a fact');
  }
  assert.ok(has(entry({ now }), /nobody gets it/));
});

test('NOT_FOUND says what the bond and the credits can show, and no more', () => {
  const none = { bondId: 0n, deposit: 0n, committedAt: 0n };
  const open = entry({ commit: none, credits: { ethWei: 0n, shares: 0n } });
  assert.equal(open.phase, 'NOT_FOUND');
  assert.equal(open.maturesAt, null);
  assert.equal(open.secondsLeft, null);
  assert.equal(open.next.action, 'check');
  assert.match(open.next.command, /popper-cli\.mjs status 1 --who 0x7099.* --chain 31337 /);
  assert.ok(has(open, /not sent or is not mined yet, or it was already revealed or resolved/));
  assert.ok(has(open, /forfeited deposit is never credited/));

  const paid = entry({ commit: null, bond: bond({ state: STATE.FALSIFIED, closedAt: MATURE }), credits: { ethWei: 10n ** 16n, shares: 5n } });
  assert.equal(paid.next.action, 'collect');
  assert.match(paid.next.command, /withdraw-eth/);
  assert.ok(has(paid, /does not prove/));
  assert.ok(has(paid, /FALSIFIED/));
  assert.ok(has(paid, /5 vault shares/));
  assert.deepEqual(paid.withdraw.map((w) => w.asset), ['eth', 'shares']);
  assert.deepEqual(open.withdraw, []);
  const onlyShares = entry({ commit: null, credits: { ethWei: 0n, shares: 5n } });
  assert.equal(onlyShares.next.action, 'collect');
  assert.match(onlyShares.next.command, /^node tools\/popper-cli\.mjs claimant withdraw-shares --vault 0x(bB){20} --to 0x7099\w+ --amount all --from 0x7099\w+ --registry .* --chain 31337 --rpc <your rpc>$/);
  assert.deepEqual(entry({ commit: null, credits: { ethWei: null, shares: null } }).withdraw, []);

  assert.ok(has(entry({ commit: none }), /credits were not checked/));
  assert.ok(has(entry({ commit: none, bond: bond({ state: STATE.WITHDRAWN }) }), /WITHDRAWN/));
  assert.ok(has(entry({ commit: none, bond: null }), /does not exist/));
});

test('a record filed under another bond id is not revealable', () => {
  const e = entry({ commit: { ...rec, bondId: 2n } });
  assert.equal(e.phase, 'NOT_FOUND');
  assert.ok(has(e, /bond #2, not bond #1/));
  assert.match(e.next.command, /status 2 /);
});

test('the journal never builds a reveal transaction', () => {
  for (const now of [MATURE - 1n, MATURE, DEADLINE + 1n]) {
    const e = entry({ now });
    assert.doesNotMatch(JSON.stringify(e, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)), /revealAndFalsify|cast send/);
  }
});

test('predicate: holds waits, violated reveals, anything else is checked again; never a promise', () => {
  const holds = entry({ predicate: { state: 'holds', reason: 'because' } });
  assert.deepEqual([holds.phase, holds.predicate, holds.next.action], ['REVEALABLE', 'holds', 'wait']);
  assert.match(holds.next.command, /popper-journal\.mjs status --backup <path>/);
  assert.match(holds.warnings[0], /because.*would revert.*deposit is forfeited/);
  const urgent = entry({ predicate: { state: 'holds' }, now: DEADLINE - 5n });
  assert.match(urgent.warnings[0], /URGENT/);
  assert.equal(urgent.next.action, 'wait');
  const violated = entry({ predicate: { state: 'violated' } });
  assert.deepEqual([violated.predicate, violated.next.action], ['violated', 'reveal']);
  assert.ok(has(violated, /one block only/));
  assert.ok(!has(violated, /will (succeed|pass|work)/i));
  for (const state of ['not_checked', 'surprise', undefined]) {
    const e = entry({ predicate: { state } });
    assert.deepEqual([e.predicate, e.next.action], ['not_checked', 'retry']);
    assert.ok(has(e, /was not checked/));
  }
  assert.equal(entry({ predicate: { state: 'not_checked' }, now: MATURE - 1n }).next.action, 'wait');
  assert.equal(entry({ predicate: { state: 'holds' }, verifierChanged: null }).next.action, 'retry', 'an unread verifier comes first');
  assert.equal(entry().predicate, null);
  for (const over of [{ now: DEADLINE + 1n }, { commit: null }, { verifierChanged: true }]) {
    const e = entry({ ...over, predicate: { state: 'violated' } });
    assert.equal(e.predicate, null, 'no reveal is ahead, so there is nothing to say');
    assert.ok(!has(e, /predicate/));
  }
});
