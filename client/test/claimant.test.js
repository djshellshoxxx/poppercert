// claimant.test.js - unit tests for pure read-only claimant & keeper cast CLI helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GAS_CREATE_OR_VAULT,
  GAS_UNBOND,
  GAS_WITHDRAW_SHARES,
  GAS_WITHDRAW_ETH,
  buildBondActionCommands,
  validateCreateBondInput,
  buildCreateBondCommands,
  buildPullWithdrawCommands,
} from '../js/claimant.js';
import { toChecksumAddress } from '../js/address.js';
import { STATE } from '../js/metrics.js';

const REG = toChecksumAddress('0x1111111111111111111111111111111111111111');
const VAULT = toChecksumAddress('0x2222222222222222222222222222222222222222');
const VERIFIER = toChecksumAddress('0x3333333333333333333333333333333333333333');
const ASSET = toChecksumAddress('0x4444444444444444444444444444444444444444');
const SPEC_HASH = '0x' + 'ab'.repeat(32);

test('buildBondActionCommands covers ACTIVE, UNBONDING, WITHDRAWN, and FALSIFIED with expected gas limits', () => {
  const baseBond = { vault: VAULT, asset: ASSET, state: STATE.ACTIVE };
  const active = buildBondActionCommands({ registry: REG, bondId: 7n, bond: baseBond });
  assert.ok(active.some((c) => c.command.includes('topUp') && c.command.includes(`--gas-limit ${GAS_CREATE_OR_VAULT}`)));
  assert.ok(active.some((c) => c.command.includes('"harvestYield(uint256)" ')));
  assert.ok(!active.some((c) => c.command.includes('harvestYield(uint256,uint256)')));
  assert.ok(active.some((c) => c.command.includes('skimYield')));
  assert.ok(active.some((c) => c.command.includes('initiateUnbond') && c.command.includes(`--gas-limit ${GAS_UNBOND}`)));

  const unbondingWait = buildBondActionCommands({ registry: REG, bondId: 7n, bond: { ...baseBond, state: STATE.UNBONDING }, settleReady: false });
  assert.match(unbondingWait.find((c) => c.command.includes('settle')).note, /NOT ready yet/);

  const unbondingReady = buildBondActionCommands({ registry: REG, bondId: 7n, bond: { ...baseBond, state: STATE.UNBONDING }, settleReady: true });
  assert.match(unbondingReady.find((c) => c.command.includes('settle')).note, /Appears ready/);

  const withdrawn = buildBondActionCommands({ registry: REG, bondId: 7n, bond: { ...baseBond, state: STATE.WITHDRAWN } });
  assert.ok(withdrawn.some((c) => c.command.includes(`withdrawShares`) && c.command.includes(`--gas-limit ${GAS_WITHDRAW_SHARES}`)));
  assert.ok(withdrawn.some((c) => c.command.includes(`withdrawEth`) && c.command.includes(`--gas-limit ${GAS_WITHDRAW_ETH}`)));
  assert.ok(withdrawn.some((c) => c.command.includes(`sweepFees`)));

  const falsified = buildBondActionCommands({ registry: REG, bondId: 7n, bond: { ...baseBond, state: STATE.FALSIFIED } });
  assert.ok(falsified.some((c) => c.command.includes('withdrawShares')));
  assert.ok(falsified.some((c) => c.command.includes('sweepFees')));

  assert.deepEqual(buildBondActionCommands({ registry: REG, bondId: 7n, bond: { ...baseBond, state: STATE.NONE } }), []);
});

test('validateCreateBondInput accepts valid parameters and enforces bounds', () => {
  const bounds = { minCommitDeposit: 5_000_000_000_000_000n, maxCommitDeposit: 1_000_000_000_000_000_000n, maxTrancheBps: 1500n };
  const ok = validateCreateBondInput({
    vault: VAULT,
    verifier: VERIFIER,
    claimParams: '0x' + '01'.repeat(32),
    specHash: SPEC_HASH,
    metadataRef: 'ipfs://popper-example',
    unbondingDays: '30',
    trancheBps: '500',
    commitDepositWei: '5000000000000000',
    assets: '1000000',
    minSharesOut: '0',
  }, bounds);
  assert.equal(ok.ok, true);
  assert.equal(ok.value.unbondingPeriod, 30n * 86_400n);
  assert.equal(ok.value.trancheBps, 500n);
  assert.equal(ok.value.metadataRef, 'ipfs://popper-example');

  assert.equal(validateCreateBondInput({ vault: '0x0000000000000000000000000000000000000000', verifier: VERIFIER, specHash: SPEC_HASH, unbondingDays: '30', commitDepositWei: '5000000000000000', assets: '1' }, bounds).ok, false);
  assert.equal(validateCreateBondInput({ vault: VAULT, verifier: VERIFIER, specHash: SPEC_HASH, unbondingDays: '13', commitDepositWei: '5000000000000000', assets: '1' }, bounds).ok, false);
  assert.equal(validateCreateBondInput({ vault: VAULT, verifier: VERIFIER, specHash: SPEC_HASH, unbondingDays: '30', trancheBps: '1501', commitDepositWei: '5000000000000000', assets: '1' }, bounds).ok, false);
  assert.equal(validateCreateBondInput({ vault: VAULT, verifier: VERIFIER, specHash: SPEC_HASH, unbondingDays: '30', commitDepositWei: '1', assets: '1' }, bounds).ok, false);
  assert.equal(validateCreateBondInput({ vault: VAULT, verifier: VERIFIER, specHash: SPEC_HASH, unbondingDays: '30', commitDepositWei: '2000000000000000000', assets: '1' }, bounds).ok, false);
  assert.equal(validateCreateBondInput({ vault: VAULT, verifier: VERIFIER, specHash: '0x1234', unbondingDays: '30', commitDepositWei: '5000000000000000', assets: '1' }, bounds).ok, false);
  assert.equal(validateCreateBondInput({ vault: VAULT, verifier: VERIFIER, claimParams: '0x' + 'aa'.repeat(2049), specHash: SPEC_HASH, unbondingDays: '30', commitDepositWei: '5000000000000000', assets: '1' }, bounds).ok, false);
  assert.equal(validateCreateBondInput({ vault: VAULT, verifier: VERIFIER, metadataRef: 'bad\nline', specHash: SPEC_HASH, unbondingDays: '30', commitDepositWei: '5000000000000000', assets: '1' }, bounds).ok, false);
});

test('validateCreateBondInput warns on unchecksummed lowercase addresses', () => {
  const res = validateCreateBondInput({
    vault: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
    verifier: '0x1234567890abcdef1234567890abcdef12345678',
    claimParams: '',
    specHash: SPEC_HASH,
    unbondingDays: '14',
    trancheBps: '0',
    commitDepositWei: '100',
    assets: '1000',
  });
  assert.equal(res.ok, true);
  assert.equal(res.warnings.length, 2);
});

test('validateCreateBondInput: metadata refs that the printed `cast` tuple literal cannot carry are rejected up front', () => {
  const base = { vault: VAULT, verifier: VERIFIER, specHash: SPEC_HASH, unbondingDays: '30', commitDepositWei: '5000000000000000', assets: '1' };
  // `,` `(` `)` are tuple syntax, `"` and wrapping `'` are stripped by cast, `\\` is an escape: a command built from them either
  // fails after the approve was sent or stores a different string than the claimant typed.
  for (const bad of ['a,b', 'a(b', 'a)b', 'say "hi"', "'wrapped'", "trailing'", "'leading", 'a\\b']) {
    const res = validateCreateBondInput({ ...base, metadataRef: bad });
    assert.equal(res.ok, false, `${JSON.stringify(bad)} must be rejected`);
    assert.match(res.error, /percent-encode/i);
  }
  for (const good of ['ipfs://bafy/x?y=1&z=2', 'https://example.org/a b', "team's bond", 'caf\u00e9', '', 'a%2Cb']) {
    assert.equal(validateCreateBondInput({ ...base, metadataRef: good }).ok, true, `${JSON.stringify(good)} must stay accepted`);
  }
});

test('buildCreateBondCommands: an empty (optional) metadata ref is printed as an empty string literal, never as an empty tuple slot', () => {
  const parsed = validateCreateBondInput({
    vault: VAULT, verifier: VERIFIER, claimParams: '0x', specHash: SPEC_HASH, metadataRef: '',
    unbondingDays: '14', trancheBps: '0', commitDepositWei: '5000000000000000', assets: '1',
  });
  assert.equal(parsed.ok, true);
  const { createCmd } = buildCreateBondCommands({ registry: REG, validated: parsed.value });
  // `cast` cannot parse `a,,b` ("parser error") after the approve was already sent; an empty string must be spelled `""`.
  assert.ok(!/,,/.test(createCmd), 'no empty tuple slot');
  assert.ok(createCmd.includes(`${SPEC_HASH},"",1209600,`), 'the empty string is spelled "" in the string slot');
});

test('buildCreateBondCommands and buildPullWithdrawCommands use safe placeholders and no private keys', () => {
  const parsed = validateCreateBondInput({
    vault: VAULT,
    verifier: VERIFIER,
    claimParams: '0x' + '00'.repeat(32),
    specHash: SPEC_HASH,
    metadataRef: "team's bond",
    unbondingDays: '30',
    trancheBps: '0',
    commitDepositWei: '5000000000000000',
    assets: '1000000',
  });
  assert.equal(parsed.ok, true);
  const cmds = buildCreateBondCommands({ registry: REG, validated: parsed.value });
  assert.match(cmds.approveCmd, /approve\(address,uint256\)/);
  assert.match(cmds.createCmd, /createBond\(/);
  assert.match(cmds.createCmd, /--gas-limit 3000000/);
  assert.match(cmds.createCmd, /--account <keystore>/);
  assert.ok(!cmds.createCmd.includes('--private-key'));
  assert.ok(cmds.createCmd.includes("'\\''"));

  const pull = buildPullWithdrawCommands({ registry: REG, vault: VAULT });
  assert.match(pull.withdrawShares, /withdrawShares/);
  assert.match(pull.withdrawEth, /withdrawEth/);
  assert.match(pull.sweepFees, /sweepFees/);
});
