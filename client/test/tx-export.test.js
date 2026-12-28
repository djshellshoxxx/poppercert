// tx-export.test.js - unsigned transaction and Safe batch export: calldata against the compiled contract, validation,
// secrets, and the Transaction Builder checksum.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildUnsignedTx, txFromDueAction, buildSafeBatch, safeChecksum, WRITE_ABI, ACTION_GAS, TxError } from '../js/tx-export.js';
import { EFFECT_EVENTS } from '../js/tx-status.js';
import { selector, signature, decode, encodeCall } from '../js/abi.js';
import { keccak256Hex } from '../js/keccak.js';
import { utf8ToBytes } from '../js/bytes.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const artifact = join(root, 'out', 'PopperRegistry.sol', 'PopperRegistry.json');
const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const H = '0x' + 'ab'.repeat(32);
const base = { chainId: 31337n, registry: REG };
const make = (action, params) => buildUnsignedTx({ ...base, action, params });
const input = { vault: A, verifier: B, specHash: H, unbondingDays: '30', commitDepositWei: '1000', assets: '500' };

test('every registry signature matches the compiled contract', { skip: !existsSync(artifact) && !process.env.CI_REQUIRE_BUILD && 'run forge build first' }, () => {
  const abi = JSON.parse(readFileSync(artifact, 'utf8')).abi;
  const writes = abi.filter((i) => i.type === 'function' && !['view', 'pure'].includes(i.stateMutability));
  const ours = Object.entries(WRITE_ABI).filter(([n]) => n !== 'approve').map(([, f]) => f);
  assert.deepEqual(ours.map(signature).sort(), writes.map(signature).sort());
  for (const f of ours) assert.equal(f.stateMutability, writes.find((w) => w.name === f.name).stateMutability, f.name);
});

test('all actions export chain, target, value, data and gas', () => {
  const cases = {
    createBond: { input },
    approve: { token: A, amount: '5' },
    topUp: { bondId: '1', assets: '10' },
    harvestYield: { bondId: '1' },
    skimYield: { bondId: 1n },
    initiateUnbond: { bondId: '1' },
    settle: { bondId: '1' },
    withdrawShares: { vault: A, to: B, amount: '3' },
    withdrawEth: { to: B, amount: '3' },
    sweepFees: { vault: A },
    commitChallenge: { bondId: '1', commitHash: H, depositWei: '10000' },
    resolveCommit: { bondId: '1', hunter: A, commitHash: H },
    revealAndFalsify: { bondId: '1', proof: '0x1234', salt: H },
  };
  assert.deepEqual(Object.keys(cases).sort(), Object.keys(WRITE_ABI).sort());
  for (const [action, params] of Object.entries(cases)) {
    const t = make(action, params);
    assert.equal(t.chainId, '31337', action);
    assert.equal(t.to, action === 'approve' ? A : REG, action);
    assert.equal(t.value, action === 'commitChallenge' ? '10000' : '0', action);
    assert.equal(t.data.slice(0, 10), selector(WRITE_ABI[action]), action);
    assert.equal(t.gas, String(ACTION_GAS[action]), action);
    assert.equal(t.secret, action === 'revealAndFalsify', action);
    assert.ok(t.description.length > 0, action);
  }
  assert.deepEqual(decode(WRITE_ABI.approve.inputs, '0x' + make('approve', cases.approve).data.slice(10)), [REG.toLowerCase(), 5n]);
  // without the bond's claimParams the limit covers the longest claim; with them it is the exact one
  assert.equal(make('revealAndFalsify', cases.revealAndFalsify).gas, '642000');
  assert.equal(make('revealAndFalsify', { ...cases.revealAndFalsify, claimParams: H }).gas, '500000');
  assert.throws(() => make('revealAndFalsify', { ...cases.revealAndFalsify, claimParams: 'x' }), TxError);
  assert.ok(make('revealAndFalsify', cases.revealAndFalsify).warnings.some((w) => /private mempool/.test(w)));
  // the browser's lookup and popper-tx both show these: when a reveal is accepted, and that a failed one is public all the same
  assert.ok(make('revealAndFalsify', cases.revealAndFalsify).warnings.some((w) => /600 s after the commit.*24 h.*reverts.*still publishes the proof and the salt/.test(w)));
});

test('invalid input fails closed', () => {
  const bad = [
    ['nope', {}], ['constructor', {}],
    ['settle', { bondId: '0' }], ['settle', { bondId: '-1' }], ['settle', {}],
    ['approve', { token: '0x' + '0'.repeat(40), amount: '1' }], ['approve', { token: A, amount: (1n << 256n).toString() }],
    ['topUp', { bondId: '1', assets: '0' }], ['topUp', { bondId: '1', assets: (1n << 128n).toString() }],
    ['withdrawEth', { to: A, amount: '1.5' }], ['withdrawEth', { to: A.slice(0, -1) + '9', amount: '1' }],
    ['commitChallenge', { bondId: '1', commitHash: '0x12', depositWei: '1' }], ['commitChallenge', { bondId: '1', commitHash: H, depositWei: '0' }],
    ['revealAndFalsify', { bondId: '1', proof: '0x1', salt: H }], ['revealAndFalsify', { bondId: '1', proof: '0x' + '00'.repeat(70_000), salt: H }],
    ['createBond', { input: { ...input, assets: '0' } }], ['createBond', { input: { ...input, unbondingDays: '366' } }],
  ];
  for (const [action, params] of bad) assert.throws(() => make(action, params), TxError, `${action} ${JSON.stringify(params).slice(0, 80)}`);
  assert.throws(() => buildUnsignedTx({ action: 'settle', chainId: 0n, registry: REG, params: { bondId: '1' } }), TxError);
  assert.throws(() => buildUnsignedTx({ action: 'settle', chainId: 1n, registry: 'x', params: { bondId: '1' } }), TxError);
});

test('actions.js entries map to the same calldata', () => {
  const t = txFromDueAction({ action: 'withdrawShares', args: [A, B, '7'] }, base);
  assert.equal(t.data, encodeCall(WRITE_ABI.withdrawShares, [A, B, 7n]));
  assert.equal(txFromDueAction({ action: 'withdrawEth', args: [B, '7'] }, base).data, encodeCall(WRITE_ABI.withdrawEth, [B, 7n]));
  assert.equal(txFromDueAction({ action: 'resolveCommit', args: ['2', A, H] }, base).data, encodeCall(WRITE_ABI.resolveCommit, [2n, A, H]));
  assert.equal(txFromDueAction({ action: 'sweepFees', args: [A] }, base).data, encodeCall(WRITE_ABI.sweepFees, [A]));
  assert.equal(txFromDueAction({ action: 'settle', args: ['2'] }, base).data, encodeCall(WRITE_ABI.settle, [2n]));
});

test('Safe batch: Transaction Builder 1.0 shape and checksum; never for a reveal', () => {
  const txs = [make('approve', { token: A, amount: '5' }), make('topUp', { bondId: '1', assets: '5' })];
  const batch = buildSafeBatch(txs, { createdAt: 1700000000000, safeAddress: A, name: 'x' });
  assert.equal(batch.version, '1.0');
  assert.equal(batch.chainId, '31337');
  assert.deepEqual(batch.transactions, txs.map((t) => ({ to: t.to, value: t.value, data: t.data })));
  assert.equal(batch.meta.checksum, safeChecksum(batch));
  // the serialisation of lib/checksum.ts, written out for a small object: sorted keys, then each value and a comma, name nulled
  const tiny = { version: '1.0', meta: { name: 'anything' }, a: [1] };
  assert.equal(safeChecksum(tiny), keccak256Hex(utf8ToBytes('{["a","meta","version"][1],{["name"]null,},"1.0",}')));
  assert.throws(() => buildSafeBatch([make('revealAndFalsify', { bondId: '1', proof: '0x12', salt: H })]), /proof and salt/);
  assert.throws(() => buildSafeBatch([]), TxError);
  assert.throws(() => buildSafeBatch([txs[0], { ...txs[1], chainId: '1' }]), /same chain/);
});

test('effect events match the compiled contract', { skip: !existsSync(artifact) && !process.env.CI_REQUIRE_BUILD && 'run forge build first' }, () => {
  const events = JSON.parse(readFileSync(artifact, 'utf8')).abi.filter((i) => i.type === 'event');
  for (const [name, e] of Object.entries(EFFECT_EVENTS)) {
    if (name !== 'Approval') assert.equal(signature(e), signature(events.find((x) => x.name === name)), name);
  }
});

test('a large reveal gets a gas limit that carries its calldata', () => {
  const reveal = (n, claimParams = H) => make('revealAndFalsify', { bondId: '1', proof: '0x' + 'aa'.repeat(n), salt: H, claimParams });
  assert.equal(reveal(1024).gas, '500000');
  assert.ok(Number(reveal(1024, '0x' + 'ab'.repeat(2048)).gas) >= 640_000, 'a long claim is copied from storage and needs more');
  let last = 500_000;
  for (const n of [1025, 10_000, 32_000, 65_536]) {
    const t = reveal(n);
    const tokens = [...t.data.slice(2).match(/../g)].reduce((s, b) => s + (b === '00' ? 1 : 4), 0);
    assert.ok(Number(t.gas) >= 21_000 + 10 * tokens && Number(t.gas) > last, `${n}: ${t.gas}`);
    assert.ok(t.warnings.some((w) => /do not use an automatic wallet estimate/.test(w)), String(n));
    last = Number(t.gas);
  }
  assert.ok(last < 16_000_000);
});

test('commitChallenge says that a Safe which commits is also the one that has to reveal', () => {
  const tx = make('commitChallenge', { bondId: '1', commitHash: H, depositWei: '10000' });
  assert.match(tx.warnings.join(' '), /Only the signer of this commit can reveal it\. No Safe batch is made for a reveal/);
});

test('a commit export names the settlement race, and shares sent to the vault itself are called out', () => {
  const commit = make('commitChallenge', { bondId: '1', commitHash: H, depositWei: '10000' });
  assert.ok(commit.warnings.some((w) => /UNBONDING.*at or after its unbondReadyAt does not hold settlement open/.test(w)), commit.warnings.join('\n'));
  const lost = /recipient is the vault contract itself/;
  assert.ok(make('withdrawShares', { vault: A, to: A, amount: '3' }).warnings.some((w) => lost.test(w)));
  assert.ok(make('withdrawShares', { vault: A, to: A.toLowerCase(), amount: '3' }).warnings.some((w) => lost.test(w)), 'also without a checksum');
  assert.ok(!make('withdrawShares', { vault: A, to: B, amount: '3' }).warnings.some((w) => lost.test(w)));
});
