// actions.test.js - focused functional tests of client/js/actions.js: the due-action engine mirrors the exact legality and floor
// arithmetic of src/PopperRegistry.sol (settle / _skim / harvestYield / resolveCommit boundaries). Mocked data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION,
  analyzeBond,
  castSend,
  commitActions,
  commitStatus,
  dueActions,
  harvestOutcome,
  neededVaultReads,
  pullActions,
  settleStatus,
  skimMath,
  skimOutcome,
  skimUrgency,
} from '../js/actions.js';
import { STATE } from '../js/metrics.js';

const DAY = 86_400n;
const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const VAULT = '0x1111111111111111111111111111111111111111';
const CLAIMANT = '0x2222222222222222222222222222222222222222';
const SINK = '0x3333333333333333333333333333333333333333';
const HUNTER = '0x4444444444444444444444444444444444444444';
const HASH = '0x' + 'ab'.repeat(32);
const C = { registry: REG, chainId: 1n, feeSink: SINK };

function bond(over = {}) {
  return {
    claimant: CLAIMANT, state: STATE.ACTIVE, createdAt: 1000n, unbondReadyAt: 0n, unbondingPeriod: 30n * DAY, holdUntil: 0n,
    challengeDeadline: 0n, scdCheckpoint: 1000n, closedAt: 0n, lastSkimAt: 1000n, trancheBps: 500n, vault: VAULT,
    verifier: '0x5555555555555555555555555555555555555555', asset: '0x6666666666666666666666666666666666666666',
    commitDepositWei: 10n ** 16n, verifierCodehash: '0x' + '11'.repeat(32), specHash: '0x' + '22'.repeat(32),
    shares: 1_000_000_000n, principalAssets: 1_000_000_000n, baselineAssets: 1_000_000_000n, scdAccum: 0n, claimParams: '0x',
    ...over,
  };
}
const find = (list, name) => list.find((a) => a.action === name);

/* ------------------------------------------------------------------ settle */

test('settle is STRICT on unbondReadyAt: not due at the boundary second, due one second later', () => {
  const b = bond({ state: STATE.UNBONDING, unbondReadyAt: 5000n, holdUntil: 0n });
  assert.equal(settleStatus(b, 5000n).ready, false);
  assert.equal(settleStatus(b, 5000n).readyAt, 5001n);
  assert.equal(settleStatus(b, 5001n).ready, true);

  const at = analyzeBond({ bond: b, bondId: 7n, nowSec: 5000n, constants: C });
  assert.equal(find(at.actions, 'settle'), undefined);
  assert.deepEqual(at.upcoming.filter((u) => u.action === 'settle').map((u) => u.atSec), [5001n]);

  const after = dueActions({ bond: b, bondId: 7n, nowSec: 5001n, constants: C });
  const s = find(after, 'settle');
  assert.ok(s);
  assert.equal(s.role, 'anyone');
  assert.equal(s.kind, 'due');
  assert.deepEqual(s.args, ['7']);
  assert.equal(s.gasLimit, 3_000_000);
  assert.match(s.cast, /^cast send 0x5FbDB2315678afecb367f032d93F642f64180aa3 "settle\(uint256\)" 7 --gas-limit 3000000 --chain 1 --rpc-url https:\/\/rpc\.example\.org --account <keystore>$/);
});

test('settle also waits for holdUntil (strict >), whichever of the two is later', () => {
  const b = bond({ state: STATE.UNBONDING, unbondReadyAt: 5000n, holdUntil: 9000n });
  assert.equal(settleStatus(b, 9000n).ready, false);
  assert.equal(settleStatus(b, 9000n).holdActive, true);
  assert.equal(settleStatus(b, 9000n).readyAt, 9001n);
  assert.equal(settleStatus(b, 9001n).ready, true);
  // a holdUntil that is not past unbondReadyAt (a commit that landed at/after it adds no holdback) does not delay
  const late = bond({ state: STATE.UNBONDING, unbondReadyAt: 5000n, holdUntil: 4000n });
  assert.equal(settleStatus(late, 5001n).ready, true);
  assert.equal(settleStatus(late, 5001n).holdActive, false);
  assert.equal(settleStatus(bond(), 9999n).applicable, false); // ACTIVE
});

test('settle reason warns when a commit reveal window is still open', () => {
  const b = bond({ state: STATE.UNBONDING, unbondReadyAt: 5000n, challengeDeadline: 7000n });
  const s = find(dueActions({ bond: b, bondId: 1n, nowSec: 6000n, constants: C }), 'settle');
  assert.match(s.reason, /commit reveal window is still open until 7000/);
});

/* ------------------------------------------------------------------ skim arithmetic */

test('skimMath: rate cap binds when yield outruns elapsed time (exact floor arithmetic)', () => {
  const m = skimMath({ bond: bond({ lastSkimAt: 0n }), now: 30n * DAY, live: 1_100_000_000n });
  assert.equal(m.cap, 82_191_780n);
  assert.equal(m.capped, true);
  assert.equal(m.y, 82_191_780n);
  assert.equal(m.feeAssets, 8_219_178n);
  assert.equal(m.newBase, 1_073_972_602n);
});

test('skimMath: elapsed time is clamped to MAX_SKIM_ELAPSED (90 days)', () => {
  const m = skimMath({ bond: bond({ lastSkimAt: 0n }), now: 200n * DAY, live: 1_100_000_000n });
  assert.equal(m.dt, 90n * DAY);
  assert.equal(m.cap, 246_575_342n);
  assert.equal(m.capped, false);
  assert.equal(m.y, 100_000_000n);
  assert.equal(m.feeAssets, 10_000_000n);
  assert.equal(m.newBase, 1_090_000_000n);
  assert.equal(m.urgency, 'overdue');
});

test('skimMath: a larger yield than one clamped call can recognise is capped at cap(90d)', () => {
  const m = skimMath({ bond: bond({ lastSkimAt: 0n }), now: 90n * DAY, live: 2_000_000_000n });
  assert.equal(m.cap, 246_575_342n);
  assert.equal(m.capped, true);
  assert.equal(m.feeAssets, 24_657_534n);
  assert.equal(m.newBase, 1_221_917_808n);
});

test('skimMath: no yield or drawdown means no fee; sub-unit fee rounds to 0', () => {
  assert.equal(skimMath({ bond: bond(), now: 50n * DAY, live: 1_000_000_000n }).feeAssets, 0n);
  assert.equal(skimMath({ bond: bond(), now: 50n * DAY, live: 900_000_000n }).feeAssets, 0n);
  const tiny = skimMath({ bond: bond({ lastSkimAt: 0n }), now: 365n * DAY, live: 1_000_000_009n });
  assert.equal(tiny.y, 9n);
  assert.equal(tiny.feeAssets, 0n);
});

test('skimUrgency: routine / soon (within the 14d warn window) / overdue (>= 90d)', () => {
  assert.equal(skimUrgency(10n * DAY), 'routine');
  assert.equal(skimUrgency(75n * DAY), 'routine');
  assert.equal(skimUrgency(76n * DAY), 'soon');
  assert.equal(skimUrgency(90n * DAY), 'overdue');
});

/* ------------------------------------------------------------------ skimYield decisions */

test('skimYield: needs convertToShares(feeAssets) before it can be called exact, then becomes a due action', () => {
  const b = bond({ lastSkimAt: 0n });
  const now = 30n * DAY;
  const info = { liveOk: true, live: 1_100_000_000n };
  assert.equal(skimOutcome({ bond: b, now, constants: C, yieldInfo: info }).status, 'needs-fee-shares');
  assert.deepEqual(neededVaultReads({ bond: b, now, constants: C, yieldInfo: info }), [{ key: 'feeShares', method: 'convertToShares', arg: 8_219_178n }]);

  // estimate while the read is pending
  const est = find(dueActions({ bond: b, bondId: 3n, nowSec: now, constants: C, yieldInfo: info }), 'skimYield');
  assert.equal(est.exact, false);

  info.feeShares = 8_219_178n;
  assert.deepEqual(neededVaultReads({ bond: b, now, constants: C, yieldInfo: info }), []);
  const a = find(dueActions({ bond: b, bondId: 3n, nowSec: now, constants: C, yieldInfo: info }), 'skimYield');
  assert.equal(a.exact, true);
  assert.equal(a.role, 'anyone');
  assert.equal(a.details.feeShares, 8_219_178n);
  assert.deepEqual(a.args, ['3']);
  assert.match(a.cast, /"skimYield\(uint256\)" 3 --gas-limit 3000000/);
});

test('skimYield: contract no-op branches are not listed (fee shares 0, fee >= shares, no yield) and a failed vault read is blocked', () => {
  const b = bond({ lastSkimAt: 0n });
  const now = 30n * DAY;
  const base = { liveOk: true, live: 1_100_000_000n };
  assert.equal(skimOutcome({ bond: b, now, constants: C, yieldInfo: { ...base, feeShares: 0n } }).status, 'noop');
  assert.equal(skimOutcome({ bond: b, now, constants: C, yieldInfo: { ...base, feeShares: b.shares } }).status, 'noop');
  assert.equal(skimOutcome({ bond: b, now, constants: C, yieldInfo: { liveOk: true, live: 1_000_000_000n } }).status, 'noop');
  assert.deepEqual(dueActions({ bond: b, bondId: 1n, nowSec: now, constants: C, yieldInfo: { ...base, feeShares: 0n } }), []);

  const dead = analyzeBond({ bond: b, bondId: 1n, nowSec: now, constants: C, yieldInfo: { liveOk: false, live: 0n } });
  assert.equal(dead.actions.length, 0);
  assert.equal(dead.blocked[0].action, 'skimYield');
  assert.match(dead.blocked[0].reason, /VaultCallFailed/);
  const feeFail = analyzeBond({ bond: b, bondId: 1n, nowSec: now, constants: C, yieldInfo: { ...base, feeShares: null } });
  assert.equal(feeFail.blocked[0].action, 'skimYield');
});

test('skimYield: new baseline above uint128 max is blocked exactly like the contract (_skim returns false)', () => {
  const huge = (1n << 128n) - 10n;
  const b = bond({ lastSkimAt: 0n, baselineAssets: huge, principalAssets: huge, shares: huge });
  const r = skimOutcome({ bond: b, now: 365n * DAY, constants: C, yieldInfo: { liveOk: true, live: huge + (huge / 20n), feeShares: 1n } });
  assert.equal(r.status, 'blocked');
});

test('skimYield policy: young skim below the interval is listed as upcoming; a 76d+ gap is due regardless of the interval', () => {
  const info = { liveOk: true, live: 1_000_100_000n, feeShares: 10_000n };
  const young = analyzeBond({ bond: bond({ lastSkimAt: 100n * DAY }), bondId: 2n, nowSec: 103n * DAY, constants: C, yieldInfo: info });
  assert.equal(find(young.actions, 'skimYield'), undefined);
  assert.equal(young.upcoming[0].action, 'skimYield');
  assert.equal(young.upcoming[0].atSec, 107n * DAY);

  const old = analyzeBond({ bond: bond({ lastSkimAt: 0n }), bondId: 2n, nowSec: 76n * DAY, constants: { ...C, skimMinIntervalSeconds: 1000n * DAY }, yieldInfo: info });
  const a = find(old.actions, 'skimYield');
  assert.ok(a);
  assert.equal(a.details.urgency, 'soon');

  const week = analyzeBond({ bond: bond({ lastSkimAt: 0n }), bondId: 2n, nowSec: 7n * DAY, constants: C, yieldInfo: info });
  assert.ok(find(week.actions, 'skimYield'));
  // a fee below minSkimFeeAssets is not worth a transaction
  const dust = analyzeBond({ bond: bond({ lastSkimAt: 0n }), bondId: 2n, nowSec: 30n * DAY, constants: { ...C, minSkimFeeAssets: 1_000_000n }, yieldInfo: info });
  assert.equal(find(dust.actions, 'skimYield'), undefined);
});

test('skimYield is suppressed when settle is due (settle runs its own final skim); UNBONDING bonds can still be skimmed before that', () => {
  const info = { liveOk: true, live: 1_100_000_000n, feeShares: 8_219_178n };
  const ub = bond({ state: STATE.UNBONDING, unbondReadyAt: 40n * DAY, lastSkimAt: 0n });
  const early = dueActions({ bond: ub, bondId: 4n, nowSec: 30n * DAY, constants: C, yieldInfo: info });
  assert.deepEqual(early.map((a) => a.action), ['skimYield']);
  const ready = dueActions({ bond: ub, bondId: 4n, nowSec: 40n * DAY + 1n, constants: C, yieldInfo: info });
  assert.deepEqual(ready.map((a) => a.action), ['settle']);
});

/* ------------------------------------------------------------------ harvestYield / initiateUnbond (claimant only) */

test('harvestYield after skim: exact min(convertToShares(recognised), shares - previewWithdraw(principal))', () => {
  const b = bond({ lastSkimAt: 0n });
  const now = 30n * DAY;
  const info = { liveOk: true, live: 1_100_000_000n, feeShares: 8_219_178n };
  // base after skim = 1_073_972_602; recognised = 73_972_602; shares after skim = 991_780_822
  assert.deepEqual(
    neededVaultReads({ bond: b, now, constants: C, yieldInfo: info, wantHarvest: true }).map((r) => [r.key, r.method, r.arg]),
    [['reservedShares', 'previewWithdraw', 1_000_000_000n], ['harvestShares', 'convertToShares', 73_972_602n]],
  );
  // a vault where share price is 1.0: reserve == principal shares, so the spare is negative -> nothing harvestable
  info.reservedShares = 1_000_000_000n;
  info.harvestShares = 73_972_602n;
  assert.equal(harvestOutcome({ bond: b, now, constants: C, yieldInfo: info }).status, 'nothing');
  // a vault where the price rose (reserve covers principal in fewer shares): harvest is the smaller of want / spare
  info.reservedShares = 930_000_000n;
  info.harvestShares = 73_972_602n;
  const h = harvestOutcome({ bond: b, now, constants: C, yieldInfo: info });
  assert.equal(h.status, 'ok');
  assert.equal(h.spare, 61_780_822n);
  assert.equal(h.harvested, 61_780_822n);
  assert.equal(h.recognisedAssets, 73_972_602n);
  info.reservedShares = 900_000_000n;
  assert.equal(harvestOutcome({ bond: b, now, constants: C, yieldInfo: info }).harvested, 73_972_602n);
});

test('harvestYield uses the stored baseline, so unharvested recognised yield is harvestable with no new yield; unknown reads are needs, failed reads blocked', () => {
  const b = bond({ baselineAssets: 1_050_000_000n });
  const flat = { liveOk: true, live: 1_050_000_000n };
  assert.equal(skimOutcome({ bond: b, now: 5n * DAY, constants: C, yieldInfo: flat }).status, 'noop');
  assert.equal(harvestOutcome({ bond: b, now: 5n * DAY, constants: C, yieldInfo: flat }).status, 'needs');
  assert.equal(harvestOutcome({ bond: b, now: 5n * DAY, constants: C, yieldInfo: { ...flat, reservedShares: null, harvestShares: 1n } }).status, 'blocked');
  assert.equal(harvestOutcome({ bond: bond(), now: 5n * DAY, constants: C, yieldInfo: { liveOk: true, live: 1_000_000_000n } }).status, 'nothing'); // baseline == principal
  assert.equal(harvestOutcome({ bond: bond({ state: STATE.UNBONDING }), now: 5n * DAY, constants: C, yieldInfo: flat }).status, 'n/a');
});

test('claimant-only actions appear only with includeClaimant, carry the claimant as signer, and initiateUnbond is ACTIVE-only and marked irreversible', () => {
  const info = { liveOk: true, live: 1_050_000_000n, reservedShares: 940_000_000n, harvestShares: 50_000_000n };
  const b = bond({ baselineAssets: 1_050_000_000n });
  assert.deepEqual(dueActions({ bond: b, bondId: 9n, nowSec: 5n * DAY, constants: C, yieldInfo: info }), []);
  const list = dueActions({ bond: b, bondId: 9n, nowSec: 5n * DAY, constants: C, yieldInfo: info, includeClaimant: true });
  assert.deepEqual(list.map((a) => a.action).sort(), ['harvestYield', 'initiateUnbond']);
  const h = find(list, 'harvestYield');
  assert.equal(h.kind, 'optional');
  assert.equal(h.role, 'claimant');
  assert.equal(h.signer, '0x2222222222222222222222222222222222222222');
  assert.equal(h.details.harvestShares, 50_000_000n);
  assert.match(h.cast, /"harvestYield\(uint256\)" 9 --gas-limit 3000000/); // one argument: the contract takes only bondId
  const u = find(list, 'initiateUnbond');
  assert.match(u.reason, /IRREVERSIBLE/);
  assert.match(u.cast, /"initiateUnbond\(uint256\)" 9 --gas-limit 500000/);
  const unb = dueActions({ bond: bond({ state: STATE.UNBONDING, unbondReadyAt: 99n * DAY }), bondId: 9n, nowSec: 5n * DAY, constants: C, yieldInfo: info, includeClaimant: true });
  assert.deepEqual(unb, []);
});

test('closed and unknown bonds yield nothing', () => {
  for (const state of [STATE.NONE, STATE.FALSIFIED, STATE.WITHDRAWN]) {
    const a = analyzeBond({ bond: bond({ state }), bondId: 1n, nowSec: 10n * DAY, constants: C, includeClaimant: true });
    assert.deepEqual(a, { actions: [], upcoming: [], blocked: [], notes: [] });
  }
});

/* ------------------------------------------------------------------ resolveCommit */

test('commitStatus boundaries: live through the deadline second, forfeit strictly after, refund when closed at/before the deadline or verifier changed', () => {
  const commit = { committedAt: 1000n, deposit: 10n ** 16n, bondId: 5n };
  const deadline = 1000n + 600n + 86_400n;
  const open = bond();
  assert.equal(commitStatus({ commit, bond: open, nowSec: deadline, constants: C, verifierBroken: false }).status, 'live');
  assert.equal(commitStatus({ commit, bond: open, nowSec: deadline + 1n, constants: C, verifierBroken: false }).status, 'forfeit');
  assert.equal(commitStatus({ commit, bond: bond({ state: STATE.WITHDRAWN, closedAt: deadline }), nowSec: deadline + 5n, constants: C, verifierBroken: false }).status, 'refund');
  assert.equal(commitStatus({ commit, bond: bond({ state: STATE.WITHDRAWN, closedAt: deadline + 1n }), nowSec: deadline + 5n, constants: C, verifierBroken: false }).status, 'forfeit');
  assert.equal(commitStatus({ commit, bond: open, nowSec: 1100n, constants: C, verifierBroken: true }).status, 'refund');
});

test('commitActions: refund is due, forfeit (burn) is optional housekeeping, live commit becomes upcoming; hash args are validated', () => {
  const commit = { committedAt: 1000n, deposit: 10n ** 16n, bondId: 5n };
  const deadline = 1000n + 600n + 86_400n;
  const base = { bondId: 5n, hunter: HUNTER, commitHash: HASH, commit, constants: C };
  const refund = commitActions({ ...base, bond: bond({ state: STATE.FALSIFIED, closedAt: 2000n }), nowSec: 3000n, verifierBroken: false });
  assert.equal(refund.actions[0].kind, 'due');
  assert.equal(refund.actions[0].details.outcome, 'refund');
  assert.deepEqual(refund.actions[0].args, ['5', toChecksum(HUNTER), HASH]);
  assert.match(refund.actions[0].cast, /"resolveCommit\(uint256,address,bytes32\)" 5 0x[0-9a-fA-F]{40} 0xabab/);
  const forfeit = commitActions({ ...base, bond: bond(), nowSec: deadline + 1n, verifierBroken: false });
  assert.equal(forfeit.actions[0].kind, 'optional');
  assert.equal(forfeit.actions[0].details.outcome, 'forfeit');
  const live = commitActions({ ...base, bond: bond(), nowSec: 2000n, verifierBroken: false });
  assert.equal(live.actions.length, 0);
  assert.equal(live.upcoming[0].atSec, deadline + 1n);
  assert.match(live.upcoming[0].hunter, /^0x[0-9a-fA-F]{40}$/, 'it names the commit it is about');
  assert.match(live.upcoming[0].commitHash, /^0x[0-9a-f]{64}$/);
  assert.ok(live.upcoming[0].reason.includes(live.upcoming[0].commitHash));
});

import { toChecksumAddress as toChecksum } from '../js/address.js';

/* ------------------------------------------------------------------ pulls */

test('pullActions: FEE_SINK credit becomes sweepFees, holder credits become withdrawShares / withdrawEth; zero and burn credits are dropped', () => {
  const list = pullActions({
    constants: C,
    shareCredits: [
      { vault: VAULT, account: SINK, amount: 77n },
      { vault: VAULT, account: CLAIMANT, amount: 123n },
      { vault: VAULT, account: HUNTER, amount: 0n },
      { vault: VAULT, account: '0x000000000000000000000000000000000000dEaD', amount: 5n },
    ],
    ethCredits: [
      { account: HUNTER, amount: 10n ** 16n },
      { account: CLAIMANT, amount: 0n },
      { account: '0x000000000000000000000000000000000000dEaD', amount: 5n },
    ],
  });
  assert.deepEqual(list.map((a) => a.action), ['sweepFees', 'withdrawShares', 'withdrawEth']);
  const [sweep, ws, we] = list;
  assert.equal(sweep.role, 'anyone');
  assert.match(sweep.cast, /"sweepFees\(address\)" 0x[0-9a-fA-F]{40} --gas-limit 1000000/);
  assert.equal(ws.role, 'holder');
  assert.equal(ws.signer, toChecksum(CLAIMANT));
  assert.deepEqual(ws.args, [toChecksum(VAULT), toChecksum(CLAIMANT), '123']);
  assert.match(ws.cast, /--gas-limit 1000000/);
  assert.deepEqual(we.args, [toChecksum(HUNTER), '10000000000000000']);
  assert.match(we.cast, /"withdrawEth\(address,uint256\)" .* --gas-limit 300000 --chain 1 /);
});

/* ------------------------------------------------------------------ cast safety */

test('castSend only accepts plain numbers, hex or <placeholders> (no shell injection) and never embeds a key or a real RPC URL', () => {
  assert.throws(() => castSend({ registry: REG, signature: 'settle(uint256)', args: ['1; rm -rf /'], gasLimit: 1 }), /unsafe cast argument/);
  assert.throws(() => castSend({ registry: REG, signature: 'settle(uint256)', args: ['$(id)'], gasLimit: 1 }), /unsafe cast argument/);
  assert.throws(() => castSend({ registry: REG, signature: 'settle(uint256)', args: ['1'], gasLimit: 0 }), /gasLimit/);
  const line = castSend({ registry: REG, signature: 'settle(uint256)', args: ['1'], gasLimit: 5 });
  assert.doesNotMatch(line, /private-key|--mnemonic|--ledger|--trezor/);
  assert.match(line, /--account <keystore>$/);
  // every action the engine can emit carries the same safe tail
  const all = [
    ...dueActions({ bond: bond({ state: STATE.UNBONDING, unbondReadyAt: 5n }), bondId: 1n, nowSec: 9n, constants: C }),
    ...pullActions({ constants: C, shareCredits: [{ vault: VAULT, account: SINK, amount: 1n }] }),
  ];
  for (const a of all) assert.match(a.cast, /--rpc-url https:\/\/rpc\.example\.org --account <keystore>$/);
});

test('input validation: non-BigInt bond fields and nowSec are rejected', () => {
  assert.throws(() => dueActions({ bond: { ...bond(), state: 1 }, bondId: 1n, nowSec: 5n, constants: C }), TypeError);
  assert.throws(() => dueActions({ bond: bond(), bondId: 1n, nowSec: 5, constants: C }), TypeError);
  assert.throws(() => dueActions({ bond: null, bondId: 1n, nowSec: 5n, constants: C }), TypeError);
  assert.equal(ACTION.SETTLE, 'settle');
});
