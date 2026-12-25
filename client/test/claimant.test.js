// claimant.test.js - unit tests for pure read-only claimant & keeper cast CLI helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GAS_CREATE_OR_VAULT,
  GAS_UNBOND,
  GAS_WITHDRAW_SHARES,
  GAS_WITHDRAW_ETH,
  GAS_REVEAL,
  revealGasLimit,
  buildBondActionCommands,
  validateCreateBondInput,
  buildCreateBondCommands,
  buildPullWithdrawCommands,
  MAX_AMOUNT,
  shellQuote,
} from '../js/claimant.js';
import { toChecksumAddress } from '../js/address.js';
import { STATE } from '../js/metrics.js';
import { renderClaimant } from '../js/views.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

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

test('validateCreateBondInput refuses what createBond reverts on: over 365 days, over uint128 assets, over a uint96 deposit', () => {
  const base = { vault: VAULT, verifier: VERIFIER, specHash: SPEC_HASH, unbondingDays: '30', commitDepositWei: '5000000000000000', assets: '1' };
  const check = (over) => validateCreateBondInput({ ...base, ...over });
  assert.equal(check({ unbondingDays: '365' }).ok, true);
  assert.match(check({ unbondingDays: '366' }).error, /at most 365 days \(MAX_UNBONDING\)/);
  assert.match(check({ unbondingDays: String(1n << 60n) }).error, /at most 365 days/);
  assert.equal(check({ assets: String(MAX_AMOUNT) }).ok, true);
  assert.match(check({ assets: String(MAX_AMOUNT + 1n) }).error, /exceed MAX_AMOUNT \(uint128 max\)/);
  assert.equal(check({ commitDepositWei: String((1n << 96n) - 1n) }).ok, true);
  assert.match(check({ commitDepositWei: String(1n << 96n) }).error, /exceeds uint96 max/);
});

test('shellQuote: bare only when every character is inert in a shell, else one single-quoted word', () => {
  for (const s of ['a.json', '/tmp/x-1/b_2.json', '0xab']) assert.equal(shellQuote(s), s);
  assert.equal(shellQuote(''), "''");
  assert.equal(shellQuote('a b'), "'a b'");
  assert.equal(shellQuote("it's $(id) `x`"), "'it'\\''s $(id) `x`'");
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

/* ------------------------------------------------------------------ chain id (CLI-2) */

test('every printed cast send carries --chain when the chain id is known, and the text is unchanged when it is not', () => {
  const v = validateCreateBondInput({
    vault: VAULT, verifier: VERIFIER, claimParams: '0x', specHash: SPEC_HASH, metadataRef: 'x', unbondingDays: '14', trancheBps: '0', commitDepositWei: '1', assets: '1',
  }).value;
  const bond = (state) => ({ registry: REG, bondId: 7n, bond: { state, vault: VAULT, asset: ASSET } });
  const all = (chainId) => [
    ...[STATE.ACTIVE, STATE.UNBONDING, STATE.WITHDRAWN, STATE.FALSIFIED].flatMap((s) => buildBondActionCommands({ ...bond(s), chainId }).map((c) => c.command)),
    ...Object.values(buildPullWithdrawCommands({ registry: REG, vault: VAULT, chainId })),
    ...(({ approveCmd, createCmd }) => [approveCmd, createCmd])(buildCreateBondCommands({ registry: REG, validated: v, chainId })),
  ];
  const lines = (cmds) => cmds.join('\n').split('\n');
  const plain = all(undefined);
  assert.ok(plain.length > 15 && !plain.join().includes('--chain'));
  assert.deepEqual(all(null), plain);
  for (const chainId of [8453n, 8453]) {
    const pinned = all(chainId);
    for (const l of lines(pinned)) {
      if (l.startsWith('cast send')) assert.ok(l.endsWith(' --rpc-url https://rpc.example.org --account <keystore> --chain 8453'), l);
      else assert.ok(!l.includes('--chain'), 'reads and comments stay as they are: ' + l);
    }
    assert.deepEqual(pinned.map((c) => c.replaceAll(' --chain 8453', '')), plain);
  }
  for (const bad of ['1; rm -rf /', -1n, 0n, 1.5, {}]) assert.throws(() => all(bad), TypeError, String(bad));
});

/* ------------------------------------------------------------------ reveal gas */

// Smallest gas limit with which a direct reveal succeeded on anvil 1.5.1 (binary search over eth_call): a verifier that burns its whole
// 300,000 cap, tranche 1500 bps, every credit slot fresh. [claimParams bytes, proof bytes, proof byte, minimum].
// client/test/reveal-gas.anvil.test.js repeats the corners against the live registry.
const MEASURED_REVEALS = [
  [0, 0, 0xaa, 463742], [0, 1024, 0xaa, 480727], [32, 32, 0xaa, 466512], [32, 1024, 0xaa, 482948], [32, 1056, 0xaa, 483496],
  [64, 65, 0xaa, 469373], [256, 1024, 0xaa, 498228], [512, 256, 0xaa, 502946], [512, 12288, 0xaa, 703498], [1024, 0, 0xaa, 533596],
  [1024, 1024, 0xaa, 550611], [1024, 4096, 0, 552498], [1024, 12288, 0xaa, 738471], [1024, 65536, 0, 866370], [2048, 0, 0xaa, 603451],
  [2048, 1024, 0xaa, 620435], [2048, 4096, 0, 622352], [2048, 12288, 0xaa, 808417], [2048, 12288, 0, 660947],
  [2048, 32768, 0xaa, 1334223], [2048, 32768, 0, 761908], [2048, 65536, 0xaa, 2644953], [2048, 65536, 0, 936710],
];

test('revealGasLimit covers every measured minimum, with room, and stays at GAS_REVEAL for a short claim and proof', () => {
  assert.equal(GAS_REVEAL, 500_000);
  for (const [claim, proof, byte, min] of MEASURED_REVEALS) {
    const gas = revealGasLimit({ proof: new Uint8Array(proof).fill(byte), claimParams: '0x' + 'ab'.repeat(claim) });
    // the calldata floor is exact, so there the limit only has to reach it; everywhere else keep at least 15,000 spare
    const floor = 21_000 + 10 * proof * (byte ? 4 : 1);
    assert.ok(gas >= (min > floor + 10_000 ? min + 15_000 : min), `claim ${claim}, proof ${proof} x ${byte}: ${gas} < ${min}`);
    assert.ok(gas < 1.35 * min, `claim ${claim}, proof ${proof}: ${gas} is far above ${min}`);
    assert.equal(gas % 1000, 0);
  }
  for (const claim of [0, 1, 32]) for (const proof of [0, 65, 1024]) assert.equal(revealGasLimit({ proof, claimParams: claim }), GAS_REVEAL);
  assert.ok(revealGasLimit({ proof: 65, claimParams: 33 }) > GAS_REVEAL);
  assert.ok(revealGasLimit({ proof: 1025, claimParams: 32 }) > GAS_REVEAL);
});

test('revealGasLimit: hex, bytes and a length agree; an unknown claim counts as the longest one, an unknown proof as 1 KiB of non-zero bytes', () => {
  const proof = new Uint8Array(3000).fill(0xaa);
  const hex = '0x' + 'aa'.repeat(3000);
  assert.equal(revealGasLimit({ proof, claimParams: 64 }), revealGasLimit({ proof: hex, claimParams: '0x' + '00'.repeat(64) }));
  assert.equal(revealGasLimit({ proof: 3000, claimParams: 64 }), revealGasLimit({ proof: hex, claimParams: 64 }));
  assert.equal(revealGasLimit({ proof }), revealGasLimit({ proof, claimParams: 2048 }));
  assert.equal(revealGasLimit({ proof, claimParams: null }), revealGasLimit({ proof, claimParams: undefined }));
  assert.equal(revealGasLimit({ claimParams: 32 }), GAS_REVEAL);
  assert.equal(revealGasLimit(), revealGasLimit({ proof: 1024, claimParams: 2048 }));
  assert.equal(revealGasLimit(), 642_000);
  let last = 0;
  for (let n = 0; n <= 65_536; n += 512) {
    const g = revealGasLimit({ proof: n, claimParams: 2048 });
    assert.ok(g >= last, `monotone at ${n}`);
    last = g;
  }
  assert.ok(last < 16_000_000, 'below the EIP-7825 transaction cap');
  for (const bad of [{ proof: '0x1' }, { proof: 'text' }, { proof: -1 }, { claimParams: 1.5 }, { claimParams: {} }]) assert.throws(() => revealGasLimit(bad), TypeError);
});

test('claimant form: commands pin the connected chain, the createBond transaction is exported, and an edit removes both (CJ-6)', async () => {
  await withFakeDom(() => {
    const root = renderClaimant({ info: { chainId: 31337n }, settings: { registry: REG.toLowerCase(), chainId: 31337n } });
    const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
    const form = findAll(root, (n) => n.attrs.class === 'claimant-form')[0];
    const out = byId('c-out');
    fire(form, 'input');
    assert.equal(textOf(out), '', 'nothing was generated: typing says nothing');
    const values = { 'c-vault': VAULT, 'c-verifier': VERIFIER, 'c-claim': '0x' + '01'.repeat(32), 'c-spec': SPEC_HASH, 'c-deposit': '10000000000000000', 'c-assets': '5000000' };
    for (const [id, v] of Object.entries(values)) byId(id).value = v;
    for (const event of ['input', 'change']) {
      fire(form, 'submit');
      const t = textOf(out);
      assert.equal(t.match(/ --chain 31337/g).length, 2, 'approve and createBond');
      assert.match(t, /Unsigned transaction: createBond/);
      assert.match(t, /collateral must be approved first/);
      assert.match(t, /did not read the code at the vault and verifier addresses.*EIP-7702.*popper-cli\.mjs claimant create --rpc <url>/, 'what was not checked, and what checks it');
      assert.ok(!/Registry has no EIP-55 checksum/.test(t));
      const data = findAll(out, (n) => n.attrs.class === 'mono wrap tx-data')[0].text;
      assert.ok(data.includes(VAULT.slice(2).toLowerCase()) && data.includes(SPEC_HASH.slice(2)));
      byId('c-vault').value = VERIFIER;
      fire(form, event);
      assert.equal(textOf(out), 'The inputs changed: generate the commands again.');
      byId('c-vault').value = VAULT;
    }
    // the pull commands below the form pin the chain as well
    assert.equal(textOf(root).match(/"withdraw(?:Shares|Eth)\([^\n]*? --chain 31337/g).length, 2);
    byId('c-vault').value = 'nonsense';
    fire(form, 'submit');
    assert.ok(!/cast send|Unsigned/.test(textOf(out)));
  });
});
