// conditions.test.js - the plain-language bond terms: numbers come from the constants and the bond, unknowns are said out loud,
// and "not falsified is not proof" is always last.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bondConditions } from '../js/conditions.js';
import { claimCaveat } from '../js/claims.js';
import { STATE } from '../js/metrics.js';

const bond = (over = {}) => ({ state: STATE.ACTIVE, unbondingPeriod: 2_592_000n, unbondReadyAt: 0n, holdUntil: 0n, trancheBps: 500n, ...over });
const info = { yieldFeeBps: 1000n, slashFeeBps: 300n, maxTrancheBps: 1500n };
const byId = (items) => Object.fromEntries(items.map((i) => [i.id, i.text]));

test('terms of an active canary bond', () => {
  const items = bondConditions({ bond: bond(), info, kind: 'canary', now: 100n });
  const t = byId(items);
  assert.match(t.slashable, /until settle/);
  assert.match(t['no-cancel'], /cannot cancel/);
  assert.match(t['yield-fee'], /10%/);
  assert.match(t.slash, /3% .*5% .*15%/s);
  assert.match(t.shares, /not the underlying/);
  assert.ok(t.verifier.includes(claimCaveat('canary')));
  assert.equal(items.at(-1).id, 'not-proof');
  assert.match(items.at(-1).text, /not proof/);
});

test('numbers follow the constants, and missing constants are said to be missing', () => {
  assert.match(byId(bondConditions({ bond: bond({ trancheBps: 25n }), info: { yieldFeeBps: 1234n, slashFeeBps: 50n, maxTrancheBps: 1500n } })).slash, /0\.5% .*0\.25%/s);
  const t = byId(bondConditions({ bond: bond() }));
  assert.match(t['yield-fee'], /could not be read/);
  assert.match(t.slash, /could not be read/);
});

test('unbonding: before and after the gate, holdUntil counts', () => {
  const u = bond({ state: STATE.UNBONDING, unbondReadyAt: 1000n, holdUntil: 2000n });
  assert.match(byId(bondConditions({ bond: u, now: 1500n })).slashable, /still slashable.*earliest|at the earliest/s);
  assert.match(byId(bondConditions({ bond: u, now: 2001n })).slashable, /Settle is allowed now/);
  assert.match(byId(bondConditions({ bond: u, now: 2000n })).slashable, /at the earliest/);
});

test('a new commit is only said to delay settle while it still can (before unbondReadyAt)', () => {
  const u = bond({ state: STATE.UNBONDING, unbondReadyAt: 1000n, holdUntil: 2000n });
  assert.match(byId(bondConditions({ bond: u, now: 999n })).slashable, /new commit can push/);
  assert.match(byId(bondConditions({ bond: u })).slashable, /new commit can push/); // time unknown: keep the caution
  assert.doesNotMatch(byId(bondConditions({ bond: u, now: 1000n })).slashable, /new commit can push/);
});

test('a changed verifier is not described as slashable; a closed bond stays closed', () => {
  for (const state of [STATE.ACTIVE, STATE.UNBONDING]) {
    const t = byId(bondConditions({ bond: bond({ state }), now: 1n, verifierChanged: true })).slashable;
    assert.match(t, /cannot be falsified/);
    assert.doesNotMatch(t, /slashable now|still slashable/);
  }
  assert.match(byId(bondConditions({ bond: bond({ state: STATE.WITHDRAWN }), verifierChanged: true })).slashable, /closed/);
});

test('closed bonds, unknown kinds and undecodable claims', () => {
  for (const state of [STATE.FALSIFIED, STATE.WITHDRAWN]) assert.match(byId(bondConditions({ bond: bond({ state }) })).slashable, /closed/);
  assert.match(byId(bondConditions({ bond: bond(), kind: null })).verifier, /Unknown verifier kind/);
  assert.match(byId(bondConditions({ bond: bond(), kind: 'nonsense' })).verifier, /Unknown verifier kind/);
  const t = byId(bondConditions({ bond: bond(), kind: 'canary', claim: { ok: false, error: 'bad length' } }));
  assert.match(t['claim-undecodable'], /bad length/);
  assert.equal(bondConditions({ bond: bond() }).at(-1).id, 'not-proof');
});
