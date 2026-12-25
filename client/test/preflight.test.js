// preflight.test.js - every createBond / topUp refusal that preflight.js mirrors, the "not checked" paths (never a pass), and a
// guard that the sibling-owned exports it imports still exist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { preflightCreate, preflightTopUp, isDelegationDesignator, MAX_AMOUNT } from '../js/preflight.js';
import * as claimant from '../js/claimant.js';
import * as preflight from '../js/preflight.js';
import { validateCreateBondInput } from '../js/claimant.js';
import { decodeClaim, claimCaveat } from '../js/claims.js';
import { claimKindForCodehash, EMPTY_TIERS } from '../js/tiers.js';
import { hashCode } from '../js/registry.js';
import { STATE } from '../js/metrics.js';

const V = '0x' + 'bb'.repeat(20);
const A = '0x' + 'cc'.repeat(20);
const F = '0x' + 'dd'.repeat(20);
const ME = '0x' + '12'.repeat(20);
const CODE = '0x60016000';
const tiers = { ...EMPTY_TIERS, verifiers: [{ codehash: hashCode(CODE).hash, claimKind: 'canary' }] };
const input = (over = {}) => ({ vault: V, verifier: F, claimParams: '0x' + '22'.repeat(32), specHash: '0x' + '33'.repeat(32), unbondingDays: '30', trancheBps: '500', commitDepositWei: '10000000000000000', assets: '1000000', minSharesOut: '990000', ...over });
const reads = (over = {}) => ({ vaultCode: CODE, verifierCode: CODE, vaultAsset: A, balance: 2_000_000n, allowance: 2_000_000n, previewShares: 1_000_000n, previewValue: 999_999n, maxDeposit: (1n << 256n) - 1n, claimValid: true, ...over });
const constants = { minCommitDeposit: 10n ** 15n, maxCommitDeposit: 10n ** 18n, maxTrancheBps: 1500n };
const run = (i = {}, r = {}, c = constants, t = tiers) => preflightCreate({ input: input(i), reads: reads(r), constants: c, tiers: t });
const codes = (x) => x.blockers.map((b) => b.code);
const warns = (x) => x.warnings.map((b) => b.code);

test('a clean create has no blockers, no unchecked items and says what it decoded', () => {
  const r = run();
  assert.deepEqual(r.blockers, []);
  assert.deepEqual(r.facts.notChecked, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.suggestedMinShares, 995_000n);
  assert.equal(r.facts.needsApprove, false);
  assert.equal(r.facts.verifierKind, 'canary');
  assert.equal(r.facts.claim.ok, true);
  assert.ok(r.facts.caveat.length > 0);
});

test('each createBond check of the registry has its own blocker', () => {
  const cases = [
    [{ assets: '0' }, {}, 'ZeroAmount'],
    [{ assets: String(MAX_AMOUNT + 1n) }, {}, 'AmountTooLarge'],
    [{}, { vaultCode: '0x' }, 'NotAContract'],
    [{}, { verifierCode: '0x' }, 'NotAContract'],
    [{ claimParams: '0x' + '00'.repeat(2049) }, {}, 'ClaimParamsTooLarge'],
    [{ unbondingDays: '13' }, {}, 'UnbondingPeriodOutOfRange'],
    [{ unbondingDays: '366' }, {}, 'UnbondingPeriodOutOfRange'],
    [{ trancheBps: '1501' }, {}, 'TrancheOutOfRange'],
    [{}, { verifierCode: '0xef0100' + '11'.repeat(20) }, 'DelegatedVerifier'],
    [{ commitDepositWei: '1' }, {}, 'CommitDepositOutOfRange'],
    [{ commitDepositWei: String(10n ** 19n) }, {}, 'CommitDepositOutOfRange'],
    [{}, { vaultAsset: 'revert' }, 'VaultCallFailed'],
    [{}, { vaultAsset: V }, 'AssetIsVault'],
    [{}, { balance: 999_999n }, 'InsufficientBalance'],
    [{}, { previewShares: 0n }, 'SlippageExceeded'],
    [{}, { previewShares: 989_999n }, 'SlippageExceeded'],
    [{}, { previewValue: 989_998n }, 'DepositLossTooHigh'],
    [{}, { claimValid: false }, 'Unfalsifiable'],
    [{ kind: 'keyCompromise' }, {}, 'KindMismatch'],
    [{ metadataRef: 'a,b' }, {}, 'BadInput'],
    [{ specHash: '0x1234' }, {}, 'BadInput'],
  ];
  for (const [i, r, code] of cases) {
    assert.ok(codes(run(i, r)).includes(code), `${JSON.stringify(Object.keys(i).concat(Object.keys(r)))} should give ${code}, got ${codes(run(i, r))}`);
  }
});

test('boundaries follow the contract: inclusive limits and the 1 percent plus 1 unit loss bound', () => {
  assert.deepEqual(codes(run({ unbondingDays: '14' })), []);
  assert.deepEqual(codes(run({ unbondingDays: '365', trancheBps: '1500', commitDepositWei: String(10n ** 15n) })), []);
  // value + floor(assets*100/10000) + 1 >= assets : 989999 + 10000 + 1 = 1000000
  assert.deepEqual(codes(run({}, { previewValue: 989_999n })), []);
  assert.deepEqual(codes(run({}, { balance: 1_000_000n, previewShares: 990_000n })), []);
});

test('MAX_AMOUNT is inclusive for the stake, the shares, the value and each running total', () => {
  const big = { balance: MAX_AMOUNT, allowance: MAX_AMOUNT, previewShares: MAX_AMOUNT, previewValue: MAX_AMOUNT };
  assert.deepEqual(codes(run({ assets: String(MAX_AMOUNT) }, big)), []);
  assert.ok(codes(run({}, { previewShares: MAX_AMOUNT + 1n, previewValue: null })).includes('AmountTooLarge'));
  assert.deepEqual(codes(run({}, { previewValue: MAX_AMOUNT + 1n })), ['AmountTooLarge']);
  // topUp adds 1_000_000 shares worth 999_999
  for (const [field, add] of [['shares', 1_000_000n], ['principalAssets', 999_999n], ['baselineAssets', 999_999n]]) {
    assert.deepEqual(codes(top({ bond: { [field]: MAX_AMOUNT - add } })), [], field);
    assert.deepEqual(codes(top({ bond: { [field]: MAX_AMOUNT - add + 1n } })), ['AmountTooLarge'], field);
  }
});

test('short allowance is an approve step, not a blocker', () => {
  const r = run({}, { allowance: 5n });
  assert.deepEqual(codes(r), []);
  assert.equal(r.facts.needsApprove, true);
  assert.ok(warns(r).includes('ApproveNeeded') && warns(r).includes('AllowanceNotZero'));
  assert.ok(!warns(run({}, { allowance: 0n })).includes('AllowanceNotZero'));
});

test('minShares 0 only warns, suggests preview minus 0.5 percent and never substitutes it', () => {
  const r = run({ minSharesOut: '' });
  assert.deepEqual(codes(r), []);
  assert.match(r.warnings.find((w) => w.code === 'MinSharesZero').message, /995000.*not set for you/);
  assert.equal(run({ minSharesOut: '0' }, { previewShares: null }).suggestedMinShares, null);
});

test('a missing or failed read is "not checked", never a pass and never a made-up refusal', () => {
  const r = preflightCreate({ input: input(), reads: {}, constants: {}, tiers });
  assert.deepEqual(codes(r), []);
  for (const what of [/vault has contract code/, /verifier has contract code/, /vault asset/, /balance/, /allowance/, /previewDeposit/, /convertToAssets/, /MIN_COMMIT_DEPOSIT/, /MAX_COMMIT_DEPOSIT/, /MAX_TRANCHE_BPS/]) {
    assert.ok(r.facts.notChecked.some((n) => what.test(n)), String(what));
  }
  assert.equal(r.facts.needsApprove, true); // unknown allowance: do not assume it is there
  assert.ok(run({}, { previewValue: 'revert' }).facts.notChecked.some((n) => /reverted/.test(n)));
  assert.ok(run({}, { claimValid: 'revert' }).facts.notChecked.some((n) => /validateClaim/.test(n)));
  // the source tranche limit still applies when the chain value is missing
  assert.ok(codes(run({ trancheBps: '1501' }, {}, {})).includes('TrancheOutOfRange'));
});

test('unread verifier code lists every check that depended on it', () => {
  const r = run({ kind: 'keyCompromise' }, { verifierCode: null });
  for (const what of [/EIP-7702/, /kind/, /validateClaim/]) assert.ok(r.facts.notChecked.some((n) => what.test(n)), String(what));
  assert.ok(top({ reads: { verifierCode: null } }).facts.notChecked.some((n) => /pinned/.test(n)));
});

test('an unknown verifier codehash warns, and so does a claim that does not decode', () => {
  const r = run({ kind: 'canary' }, {}, constants, EMPTY_TIERS);
  assert.deepEqual(codes(r), []);
  assert.ok(warns(r).includes('UnknownVerifier'));
  assert.ok(warns(run({ claimParams: '0x01' })).includes('ClaimUndecodable'));
});

test('hostile input values are refused, not coerced', () => {
  for (const bad of [{ assets: '1e6' }, { assets: '-1' }, { unbondingDays: '30.5' }, { commitDepositWei: '0x10' }, { trancheBps: ' ' }, { vault: 'nope' }]) {
    assert.ok(codes(run(bad)).includes('BadInput'), JSON.stringify(bad));
  }
});

test('delegation designator detection is exact', () => {
  assert.equal(isDelegationDesignator('0xef0100' + '11'.repeat(20)), true);
  assert.equal(isDelegationDesignator('0xEF0100' + '11'.repeat(20)), true);
  assert.equal(isDelegationDesignator('0xef0100' + '11'.repeat(21)), false);
  assert.equal(isDelegationDesignator('0xef0101' + '11'.repeat(20)), false);
  assert.equal(isDelegationDesignator('0xef0000' + '11'.repeat(20)), false);
  assert.equal(isDelegationDesignator(null), false);
});

/* ------------------------------------------------------------------ topUp */

const bond = (over = {}) => ({ state: STATE.ACTIVE, claimant: ME, vault: V, asset: A, verifierCodehash: hashCode(CODE).hash, shares: 5n, principalAssets: 100n, baselineAssets: 100n, ...over });
const top = (over = {}) => preflightTopUp({ bond: bond(over.bond), assets: over.assets ?? '1000000', minShares: over.minShares ?? 990_000n, reads: reads({ from: ME, vaultViewOk: true, ...over.reads }) });

test('topUp: clean, then each refusal', () => {
  assert.deepEqual(codes(top()), []);
  assert.deepEqual(top().facts.notChecked, []);
  assert.ok(codes(top({ bond: { state: STATE.UNBONDING } })).includes('WrongState'));
  assert.ok(codes(top({ assets: '0' })).includes('ZeroAmount'));
  assert.ok(codes(top({ reads: { vaultViewOk: false } })).includes('VaultCallFailed'));
  assert.ok(codes(top({ reads: { vaultAsset: F } })).includes('AssetMismatch'));
  assert.ok(codes(top({ bond: { shares: MAX_AMOUNT } })).includes('AmountTooLarge'));
  assert.ok(codes(top({ reads: { balance: 1n } })).includes('InsufficientBalance'));
  assert.ok(codes(preflightTopUp({ bond: null, assets: '1' })).includes('BadInput'));
});

test('topUp: gift, changed verifier and unread skim are warnings', () => {
  assert.ok(warns(top({ reads: { from: F } })).includes('GiftToClaimant'));
  assert.ok(warns(top({ reads: { verifierCode: '0x6002' } })).includes('VerifierChanged'));
  assert.ok(top({ reads: { vaultViewOk: null } }).facts.notChecked.some((n) => /skim/.test(n)));
});

test('the sibling-owned exports this module depends on still exist, and it says nothing overconfident', () => {
  for (const f of [validateCreateBondInput, decodeClaim, claimCaveat, claimKindForCodehash, hashCode]) assert.equal(typeof f, 'function');
  assert.equal(validateCreateBondInput(input(), {}).ok, true);
  const src = readFileSync(new URL('../js/preflight.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /will succeed|risk-free|production-ready|\baudited\b/i);
});

/* ------------------------------------------------------------------ vault deposit cap and shared limits */

test('the limits in use are the ones claimant.js owns: no local copy', () => {
  assert.equal(preflight.MAX_AMOUNT, claimant.MAX_AMOUNT);
  assert.equal(preflight.MAX_CLAIM_PARAMS, claimant.MAX_CLAIM_PARAMS);
  const src = readFileSync(new URL('../js/preflight.js', import.meta.url), 'utf8');
  assert.match(src, /import \{[^}]*\bMAX_AMOUNT\b[^}]*\bMAX_CLAIM_PARAMS\b[^}]*\} from '\.\/claimant\.js'/);
  assert.doesNotMatch(src, /const (?:MAX_AMOUNT|MAX_CLAIM_PARAMS)\b/);
});

test('maxDeposit: an amount above the vault cap is a blocker naming the cap, on create and topUp; the cap itself passes', () => {
  for (const r of [run({}, { maxDeposit: 999_999n }), top({ reads: { maxDeposit: 999_999n } }), run({}, { maxDeposit: 0n })]) {
    assert.deepEqual(codes(r), ['DepositCapExceeded']);
    assert.match(r.blockers[0].message, /vault\.maxDeposit/);
    assert.ok(r.blockers[0].message.includes(String(r.facts.maxDeposit)), r.blockers[0].message);
  }
  for (const r of [run({}, { maxDeposit: 1_000_000n }), top({ reads: { maxDeposit: 1_000_000n } })]) {
    assert.deepEqual(codes(r), []);
    assert.equal(r.facts.maxDeposit, 1_000_000n);
    assert.deepEqual(r.facts.notChecked, []);
  }
});

test('maxDeposit reverted or not supplied: a "cap was not checked" warning, never a pass or a crash', () => {
  for (const maxDeposit of ['revert', null, undefined]) {
    for (const r of [run({}, { maxDeposit }), top({ reads: { maxDeposit } })]) {
      assert.deepEqual(codes(r), []);
      assert.equal(r.facts.maxDeposit, undefined);
      assert.equal(r.facts.notChecked.filter((n) => /deposit cap/.test(n)).length, 1);
      assert.ok(r.warnings.some((w) => w.code === 'NotChecked' && /deposit cap/.test(w.message)));
    }
  }
  // a caller written before the read existed (no key at all)
  const { maxDeposit, ...old } = reads();
  const r = preflightCreate({ input: input(), reads: old, constants, tiers });
  assert.deepEqual(codes(r), []);
  assert.ok(r.facts.notChecked.some((n) => /deposit cap/.test(n)));
});

test('maxDeposit that is not an unsigned integer is not checked, never a silent pass', () => {
  for (const maxDeposit of ['garbage', '', NaN, true, {}, -1n, '0x01']) {
    for (const r of [run({}, { maxDeposit }), top({ reads: { maxDeposit } })]) {
      assert.deepEqual(codes(r), [], String(maxDeposit));
      assert.equal(r.facts.maxDeposit, undefined, String(maxDeposit));
      assert.ok(r.facts.notChecked.some((n) => /deposit cap/.test(n)), String(maxDeposit));
    }
  }
  assert.deepEqual(codes(run({}, { maxDeposit: '999999' })), ['DepositCapExceeded']); // a cap that went through JSON still counts
});
