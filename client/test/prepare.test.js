// prepare.test.js - the field specification and the legality answers of prepare.js, including that every cited source line
// of the frozen contract still says what the answer relies on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PREPARE_ACTIONS, legality } from '../js/prepare.js';
import { WRITE_ABI, buildUnsignedTx } from '../js/tx-export.js';
import * as actions from '../js/actions.js';
import { deriveTimeline } from '../js/timeline.js';

const CLAIMANT = '0x' + '01'.repeat(20);
const OTHER = '0x' + '02'.repeat(20);
const NOW = 1_000_000n;
const bond = (over = {}) => ({
  claimant: CLAIMANT, state: 1n, createdAt: 100n, unbondReadyAt: 0n, unbondingPeriod: 1_209_600n, holdUntil: 0n, challengeDeadline: 0n,
  closedAt: 0n, lastSkimAt: 100n, shares: 1000n, principalAssets: 1_000_000n, baselineAssets: 1_000_000n, ...over,
});
const unbonding = (over) => bond({ state: 2n, unbondReadyAt: NOW - 10n, ...over });
const flat = { liveOk: true, live: 900_000n };
const src = readFileSync(new URL('../../src/PopperRegistry.sol', import.meta.url), 'utf8').split('\n');

test('the exports this module builds on still exist', () => {
  for (const f of ['settleStatus', 'skimOutcome', 'harvestOutcome', 'commitStatus', 'resolveConstants']) assert.equal(typeof actions[f], 'function', f);
  assert.equal(typeof deriveTimeline, 'function');
});

test('one entry per write action except createBond, commit and reveal; fields are buildUnsignedTx parameters', () => {
  const skipped = ['createBond', 'commitChallenge', 'revealAndFalsify'];
  assert.deepEqual(Object.keys(PREPARE_ACTIONS).sort(), Object.keys(WRITE_ABI).filter((k) => !skipped.includes(k)).sort());
  const sample = { bondId: '3', address: OTHER, uint: '5', bytes32: '0x' + '33'.repeat(32) };
  for (const [name, a] of Object.entries(PREPARE_ACTIONS)) {
    assert.ok(a.who && a.summary && a.irreversible, name);
    assert.ok(['anyone', 'claimant', 'signer'].includes(a.sender), name);
    assert.equal(a.needsBond, a.fields.some((f) => f.key === 'bondId'), name);
    const params = Object.fromEntries(a.fields.map((f) => [f.key, sample[f.type]]));
    assert.equal(buildUnsignedTx({ action: name, chainId: 1n, registry: OTHER, params }).action, name);
  }
  assert.ok(PREPARE_ACTIONS.initiateUnbond.confirm);
  assert.match(PREPARE_ACTIONS.initiateUnbond.confirm, /cannot be undone.*slashable until settle/);
});

test('state guards', () => {
  const state = (name, b, extra) => legality(name, b, NOW, {}, { yieldInfo: flat, ...extra }).status;
  for (const name of ['topUp', 'harvestYield', 'initiateUnbond']) {
    for (const s of [0n, 2n, 3n, 4n]) assert.equal(state(name, bond({ state: s })), 'revert', name + s);
  }
  for (const s of [0n, 3n, 4n]) assert.equal(state('skimYield', bond({ state: s })), 'revert');
  for (const s of [0n, 1n, 3n, 4n]) assert.equal(state('settle', bond({ state: s })), 'revert');
  assert.equal(state('topUp', bond()), 'allowed');
  assert.equal(state('skimYield', bond()), 'allowed');
  assert.equal(state('initiateUnbond', bond()), 'allowed');
});

test('settle is strict on both timestamps, and says when a commit window is open', () => {
  const at = (over) => legality('settle', unbonding(over), NOW, {});
  assert.equal(at({ unbondReadyAt: NOW }).status, 'revert');
  assert.equal(at({ holdUntil: NOW }).status, 'revert');
  assert.match(at({ holdUntil: NOW }).text, /^Would revert at the block that was read, because .*NotYetWithdrawable/);
  assert.equal(at().status, 'allowed');
  assert.match(at({ challengeDeadline: NOW + 5n }).text, /commit window is still open/);
});

test('claimant-only actions compare the signing account', () => {
  assert.equal(legality('initiateUnbond', bond(), NOW, {}, { signer: OTHER }).status, 'revert');
  assert.equal(legality('initiateUnbond', bond(), NOW, {}, { signer: CLAIMANT.toUpperCase().replace('0X', '0x') }).status, 'allowed');
  assert.match(legality('initiateUnbond', bond(), NOW, {}).text, new RegExp('only if signed by the claimant ' + CLAIMANT));
  assert.equal(legality('harvestYield', bond(), NOW, {}, { signer: OTHER, yieldInfo: flat }).status, 'revert');
});

test('yield actions never guess: unread vault values are "unknown", a failing vault is a revert', () => {
  const l = (name, yieldInfo, b = bond()) => legality(name, b, NOW, {}, { yieldInfo });
  assert.equal(l('skimYield', undefined).status, 'unknown');
  assert.equal(l('harvestYield', undefined).status, 'unknown');
  assert.equal(l('skimYield', { liveOk: false }).status, 'revert');
  assert.equal(l('topUp', { liveOk: false }).status, 'revert');
  assert.equal(l('harvestYield', flat).status, 'revert'); // NothingToHarvest
  assert.equal(l('harvestYield', { liveOk: true, live: 2_000_000n }).status, 'unknown'); // fee shares not read
});

test('harvestYield cites the guard that actually fails, and is allowed only when shares would move', () => {
  const l = (b, yieldInfo) => { const r = legality('harvestYield', bond(b), NOW, {}, { yieldInfo }); return [r.status, r.source && Number(r.source.split(':')[1])]; };
  const marked = { baselineAssets: 1_100_000n }; // 100000 assets of recognised yield, nothing new to skim
  const live = { liveOk: true, live: 1_100_000n };
  assert.deepEqual(l({}, flat), ['revert', 192]);
  assert.deepEqual(l(marked, { liveOk: false }), ['revert', 188]);
  assert.deepEqual(l(marked, { ...live, reservedShares: null }), ['revert', 196]);
  assert.deepEqual(l(marked, { ...live, reservedShares: 900n, harvestShares: null }), ['revert', 202]);
  assert.deepEqual(l(marked, { ...live, reservedShares: 1000n, harvestShares: 90n }), ['revert', 198]);
  assert.deepEqual(l(marked, { ...live, reservedShares: 900n, harvestShares: 0n }), ['revert', 204]);
  assert.deepEqual(l(marked, { ...live, reservedShares: 900n, harvestShares: 90n }), ['allowed', 187]);
});

test('resolveCommit follows commitStatus', () => {
  const C = { commitMaturity: 600n, revealWindow: 86400n };
  const commit = (committedAt, bondId = 3n) => ({ bondId, deposit: 1n, committedAt });
  const l = (b, extra) => legality('resolveCommit', b, NOW, C, { bondId: 3n, verifierBroken: false, ...extra });
  assert.match(l(bond(), { commit: commit(0n) }).text, /NoSuchCommit/);
  assert.match(l(bond(), { commit: commit(5n, 4n) }).text, /NoSuchCommit/);
  assert.match(l(bond(), { commit: commit(NOW - 100n) }).text, /CommitStillLive/);
  assert.equal(l(bond(), { commit: commit(NOW - 87_000n - 1n) }).status, 'allowed'); // deadline passed: burned
  assert.match(l(bond(), { commit: commit(NOW - 100n), verifierBroken: true }).text, /refunded/);
  assert.match(l(bond({ state: 4n, closedAt: NOW - 50n }), { commit: commit(NOW - 100n) }).text, /refunded/);
  assert.equal(l(bond(), { commit: commit(NOW - 100n), verifierBroken: undefined }).status, 'unknown');
  assert.match(l(bond(), { commit: commit(NOW - 90_000n), verifierBroken: undefined }).text, /unknown whether/);
  assert.equal(l(bond(), {}).status, 'unknown');
});

test('nothing without a registry rule or a readable balance is called allowed; a missing bond is unknown', () => {
  for (const name of ['approve', 'withdrawShares', 'withdrawEth', 'sweepFees']) assert.equal(legality(name, null, NOW, {}).status, 'unknown', name);
  assert.equal(legality('settle', null, NOW, {}).status, 'unknown');
  assert.throws(() => legality('toString', null, NOW, {}), /unknown action/);
  assert.throws(() => legality('settle', bond(), 5, {}), TypeError);
});

test('every cited contract line holds the guard it is cited for', () => {
  const expected = {
    153: 'BondState.ACTIVE', 156: '_skim', 170: 'WrongState', 171: '_skim', 186: 'BondState.ACTIVE', 187: 'NotClaimant', 188: '_skim', 192: 'NothingToHarvest',
    196: 'VaultCallFailed', 198: 'NothingToHarvest', 202: 'VaultCallFailed', 204: 'NothingToHarvest', 224: 'BondState.ACTIVE', 225: 'NotClaimant', 238: 'BondState.UNBONDING', 240: 'unbondReadyAt', 354: 'NoSuchCommit',
    362: 'closedInWindow || verifierBroken', 366: 'block.timestamp > deadline', 371: 'CommitStillLive', 383: 'InsufficientCredit',
    395: 'InsufficientCredit', 408: 'ZeroAmount',
  };
  const code = readFileSync(new URL('../js/prepare.js', import.meta.url), 'utf8');
  const cited = [...code.matchAll(/(?:, |\(')(\d{3})\)/g)].map((m) => Number(m[1]));
  assert.ok(cited.length > 15);
  for (const n of cited) {
    assert.ok(expected[n], 'line ' + n + ' is cited but not checked here');
    assert.ok(src[n - 1].includes(expected[n]), `src line ${n} no longer holds ${expected[n]}: ${src[n - 1].trim()}`);
  }
});

test('the topUp line says what it does not check, true with and without a signing address', () => {
  for (const signer of [null, '0x' + '01'.repeat(20)]) {
    const t = legality('topUp', bond(), 1000n, {}, { signer }).text;
    assert.match(t, /This line does not check your approval or balance, the vault's answer or minShares/);
    assert.match(t, /the preflight on this page checks them when a signing address is given, and the simulation checks them when it runs\./);
  }
});
