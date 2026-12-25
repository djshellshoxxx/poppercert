// cert-compare.test.js - compareProven over real certificate verdicts (fake chain) and hand-edited proven objects. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as certificate from '../js/certificate.js';
import { BOND_LAYOUT } from '../js/storage-layout.js';
import { bigintToBytes, bytesToHex } from '../js/bytes.js';
import { COMPARE_STATUS, BOND_RULES, CompareError, compareProven } from '../js/cert-compare.js';
import { REGISTRY, VAULT, VERIFIER, makeBond, makeChain } from './helpers/fake-chain.js';

const { STATUS, buildCertificate, certificateSlots, verifyCertificate } = certificate;

/** A PROVEN verdict's `proven` for bond 1 with `over`, at block `number`. */
function proven(over = {}, { number = 100n, timestamp = 2_000n, codes, vault = true, registry = REGISTRY } = {}) {
  const bond = makeBond(over);
  const chain = makeChain({ bonds: { 1: bond }, number, timestamp, ...(codes ? { codes } : {}) });
  const keys = certificateSlots(1n, (bond.claimParams.length - 2) / 2).map((s) => bytesToHex(bigintToBytes(s, 32)));
  const cert = buildCertificate({
    chainId: 31337n, registry, bondId: 1n, block: chain.block, registryProof: chain.getProof(REGISTRY, keys),
    verifier: VERIFIER, verifierProof: chain.getProof(VERIFIER), ...(vault ? { vault: VAULT, vaultProof: chain.getProof(VAULT) } : {}),
  });
  const v = verifyCertificate(cert, { trustedBlockHash: chain.block.hash, expectedRegistry: registry, expectedChainId: 31337n });
  assert.equal(v.status, STATUS.PROVEN, v.failure?.message);
  return v.proven;
}
const later = (over, opts = {}) => proven(over, { number: 200n, timestamp: 9_000n, ...opts });
const check = (a, b) => compareProven(a, b);
/** What _slash leaves behind: accrual up to the closing time, no shares. */
const DEAD = { state: 3n, shares: 0n, closedAt: 8_000n, scdCheckpoint: 8_000n, scdAccum: 77n + 10n ** 12n * 6_500n };

test('the certificate exports this module relies on still exist', () => {
  for (const name of ['verifyCertificate', 'buildCertificate', 'certificateSlots']) assert.equal(typeof certificate[name], 'function', name);
  assert.equal(certificate.STATUS.PROVEN, 'PROVEN');
});

test('every Bond member has exactly one rule', () => {
  const listed = Object.values(BOND_RULES).flat();
  assert.deepEqual([...listed].sort(), BOND_LAYOUT.members.map((m) => m.name).sort());
  assert.equal(new Set(listed).size, listed.length);
});

test('identical state at a later block is SAME_STATE, with nothing changed', () => {
  const r = check(proven(), later());
  assert.equal(r.status, COMPARE_STATUS.SAME_STATE, r.reason);
  assert.deepEqual(r.changed, []);
});

test('the same block twice is SAME_STATE', () => {
  const p = proven();
  assert.equal(check(p, p).status, 'SAME_STATE');
});

test('a top-up and an unbonding are CHANGED with the fields named', () => {
  const up = check(proven(), later({ shares: 2n * 10n ** 24n, principalAssets: 2n * 10n ** 12n, scdAccum: 100n, scdCheckpoint: 1_900n }));
  assert.equal(up.status, 'CHANGED');
  assert.deepEqual(up.changed, ['scdCheckpoint', 'shares', 'principalAssets', 'scdAccum']);
  const unbond = check(proven(), later({ state: 2n, unbondReadyAt: 1_300_000n, scdAccum: 77n + 10n ** 12n * 500n, scdCheckpoint: 2_000n }));
  assert.equal(unbond.status, 'CHANGED');
  assert.ok(unbond.changed.includes('state') && unbond.changed.includes('unbondReadyAt'));
});

test('a changed verifier code or vault code is CHANGED; a missing vault proof is not compared', () => {
  const code = '0x' + '99'.repeat(32);
  assert.deepEqual(check(proven(), later({}, { codes: { [VERIFIER]: code } })).changed, ['verifierCodeHash']);
  assert.deepEqual(check(proven(), later({}, { codes: { [VAULT]: code } })).changed, ['vaultCodeHash']);
  assert.equal(check(proven({}, { vault: false }), later({}, { codes: { [VAULT]: code } })).status, 'SAME_STATE');
});

test('closing is CLOSED, also for ACTIVE straight to WITHDRAWN, and stays CLOSED when nothing moved', () => {
  const r = check(proven(), later(DEAD));
  assert.equal(r.status, 'CLOSED', r.reason);
  assert.ok(r.changed.includes('state'));
  assert.equal(check(proven(), later({ ...DEAD, state: 4n, unbondReadyAt: 7_000n })).status, 'CLOSED');
  const again = check(proven(DEAD, { timestamp: 8_500n }), later(DEAD));
  assert.equal(again.status, 'CLOSED');
  assert.deepEqual(again.changed, []);
});

test('IMPOSSIBLE: a change to a member fixed at creation', () => {
  const edits = {
    claimant: '0x' + '01'.repeat(20), createdAt: 1_001n, asset: '0x' + '02'.repeat(20), unbondingPeriod: 1n, trancheBps: 1n,
    commitDepositWei: 1n, specHash: '0x' + '03'.repeat(32), claimParams: '0x' + '22'.repeat(32),
  };
  const base = proven();
  for (const [k, v] of Object.entries(edits)) {
    const r = check(base, later({ [k]: v }));
    assert.equal(r.status, 'IMPOSSIBLE', k);
    assert.match(r.reason, new RegExp(k));
  }
  // vault, verifier and verifierCodehash cannot be re-proven with another address on the fake chain: edit the object
  for (const k of ['vault', 'verifier', 'verifierCodehash']) {
    const n = later();
    const edited = { ...n, bond: { ...n.bond, [k]: '0x' + '04'.repeat((n.bond[k].length - 2) / 2) } };
    assert.equal(check(base, edited).status, 'IMPOSSIBLE', k);
  }
});

test('IMPOSSIBLE: a counter that went down', () => {
  const base = proven({ challengeDeadline: 5_000n, holdUntil: 5_000n });
  const keep = { challengeDeadline: 5_000n, holdUntil: 5_000n };
  for (const k of ['principalAssets', 'scdAccum', 'scdCheckpoint', 'lastSkimAt', 'challengeDeadline', 'holdUntil']) {
    const r = check(base, later({ ...keep, [k]: makeBond(keep)[k] - 1n }));
    assert.equal(r.status, 'IMPOSSIBLE', k);
    assert.match(r.reason, new RegExp(k));
  }
  const n = later(keep);
  assert.equal(check(base, { ...n, bondCount: 0n }).status, 'IMPOSSIBLE');
  assert.equal(check(base, { ...n, survivalCapitalSeconds: 0n }).status, 'IMPOSSIBLE');
});

test('IMPOSSIBLE: illegal transitions, a set-once value rewritten, a closed bond that moved, accrual while unbonding', () => {
  const unbonding = { state: 2n, unbondReadyAt: 5_000n };
  const cases = [
    [unbonding, { state: 1n, unbondReadyAt: 5_000n }, /state cannot go/],
    [DEAD, { ...DEAD, state: 1n }, /state cannot go/],
    [DEAD, { ...DEAD, state: 4n }, /state cannot go/],
    [unbonding, { state: 2n, unbondReadyAt: 6_000n }, /unbondReadyAt is written once/],
    [DEAD, { ...DEAD, closedAt: 8_100n }, /closedAt is written once/],
    [DEAD, { ...DEAD, shares: 5n }, /already closed, yet shares/],
    [unbonding, { ...unbonding, principalAssets: 2n * 10n ** 12n }, /cannot change once unbonding/],
  ];
  for (const [a, b, why] of cases) {
    const r = check(proven(a, { timestamp: 8_500n }), later(b));
    assert.equal(r.status, 'IMPOSSIBLE', String(why));
    assert.match(r.reason, why);
  }
});

test('IMPOSSIBLE: block order, fork at one height, timestamp going back, registry code change', () => {
  const a = proven({}, { number: 100n });
  // the reason is asserted: with the rule gone, the smaller survival figure would still make these IMPOSSIBLE
  const because = (r, why) => {
    assert.equal(r.status, 'IMPOSSIBLE');
    assert.match(r.reason, why);
  };
  because(check(later(), a), /higher block number/);
  because(check(a, proven({}, { number: 100n, timestamp: 2_001n })), /same number/);
  because(check(a, proven({}, { number: 200n, timestamp: 1_999n })), /earlier timestamp/);
  const n = later();
  assert.equal(check(a, { ...n, registry: { ...n.registry, codeHash: '0x' + '05'.repeat(32) } }).status, 'IMPOSSIBLE');
  because(check(a, { ...n, block: { ...n.block, hash: a.block.hash } }), /one block hash/);
});

test('IMPOSSIBLE: one block with two contents, and time fields that contradict the state', () => {
  const p = proven();
  const r = check(p, { ...p, bond: { ...p.bond, shares: p.bond.shares + 1n } });
  assert.deepEqual([r.status, r.changed], ['IMPOSSIBLE', ['shares']]);
  assert.match(r.reason, /same block/);
  assert.equal(check(p, { ...p, survivalCapitalSeconds: p.survivalCapitalSeconds + 1n }).status, 'IMPOSSIBLE');
  assert.equal(check(p, { ...p, bondCount: p.bondCount + 1n }).status, 'IMPOSSIBLE');
  // the vault proof is optional in the file, so its absence contradicts nothing
  assert.equal(check(p, { ...p, vault: null }).status, 'SAME_STATE');
  for (const [over, why] of [
    [{ unbondReadyAt: 5_000n }, /unbondReadyAt/], // ACTIVE
    [{ state: 2n, scdAccum: 77n + 10n ** 12n * 500n, scdCheckpoint: 2_000n }, /unbondReadyAt/],
    [{ ...DEAD, state: 4n }, /unbondReadyAt/],
    [{ closedAt: 8_000n }, /closedAt/], // ACTIVE
    [{ ...DEAD, closedAt: 0n }, /closedAt/],
  ]) {
    const x = check(p, later(over));
    assert.equal(x.status, 'IMPOSSIBLE', String(why));
    assert.match(x.reason, why);
  }
});

test('refuses anything that is not two proven objects of one registry and bond', () => {
  const p = proven();
  const verdict = { status: 'PROVEN', verified: true, proven: p };
  for (const bad of [null, undefined, 'x', [], {}, verdict, { ...p, bond: {} }, { ...p, bond: { ...p.bond, state: 0n } }, { ...p, bondCount: 1 }, { ...p, block: { ...p.block, number: '1' } }]) {
    assert.throws(() => check(bad, p), CompareError);
    assert.throws(() => check(p, bad), CompareError);
  }
  assert.throws(() => check(p, { ...p, bondId: 2n }), /different bonds/);
  assert.throws(() => check(p, { ...p, registry: { ...p.registry, address: '0x' + '06'.repeat(20) } }), /different registries/);
});
