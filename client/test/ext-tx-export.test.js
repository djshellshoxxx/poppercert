// ext-tx-export.test.js - unsigned extension transactions: calldata against the compiled contracts, the buildUnsignedTx shape,
// input validation, that no reveal can be produced, and the gas numbers tools/popper-pools.mjs prints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildExtensionTx, EXTENSION_ACTIONS, EXTENSION_GAS, HUNT_ESCROW_ABI, HUNT_ESCROW_ERRORS, HUNT_MAX_AMOUNT, extFunction, EXTENSION_FIELDS, RevealNotExportedError, REVEAL_NOT_EXPORTED, isRevealAction } from '../js/ext-tx-export.js';
import * as extTx from '../js/ext-tx-export.js';
import { HUNT_POOL_ABI, ERC20_ABI, EXTENSION_ERRORS } from '../js/extensions-abi.js';
import { buildUnsignedTx, buildSafeBatch, TxError } from '../js/tx-export.js';
import { decode, selector, signature } from '../js/abi.js';
import { GAS as POOLS_GAS } from '../../tools/popper-pools.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const artifact = (name) => join(root, 'out-extensions', `${name}.sol`, `${name}.json`);
const skip = !['HuntPool', 'HuntCommitEscrow'].every((n) => existsSync(artifact(n))) && !process.env.CI_REQUIRE_BUILD && 'run FOUNDRY_PROFILE=extensions forge build first';
const POOL = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const N = '0x' + '77'.repeat(32);
const H = '0x' + 'ab'.repeat(32);
const make = (action, params, more = {}) => buildExtensionTx({ action, chainId: 31337n, contract: POOL, params, ...more });

const CASES = {
  'hunt.approve': [{ token: A, amount: '5' }, 'approve(address,uint256)', [POOL.toLowerCase(), 5n]],
  'hunt.pledge': [{ amount: 5n }, 'pledge(uint256)', [5n]],
  'hunt.commit': [{ commitNonce: N, commitHash: H, depositWei: '10000' }, 'commitChallenge(bytes32,bytes32)', [N, H]],
  'hunt.resolve': [{ committer: A, commitNonce: N }, 'resolveCommit(address,bytes32)', [A.toLowerCase(), N]],
  'hunt.claimBounty': [{ to: B }, 'claimBounty(address)', [B.toLowerCase()]],
  'hunt.claimShares': [{ to: B, amount: '3' }, 'claimRegistryShares(address,uint256)', [B.toLowerCase(), 3n]],
  'hunt.withdrawEth': [{ commitNonce: N, to: B, amount: '3' }, 'withdrawEth(bytes32,address,uint256)', [N, B.toLowerCase(), 3n]],
  'hunt.refund': [{ to: B }, 'refundPledge(address)', [B.toLowerCase()]],
  'escrow.withdrawEth': [{ to: B, amount: '3' }, 'withdrawEth(address,uint256)', [B.toLowerCase(), 3n]],
};
const itemOf = (action) => {
  const abi = action === 'hunt.approve' ? ERC20_ABI : action.startsWith('escrow.') ? HUNT_ESCROW_ABI : HUNT_POOL_ABI;
  return extFunction(abi, CASES[action][1].split('(')[0]);
};

test('every action: exact target, value, selector, argument order and gas', () => {
  assert.deepEqual(Object.keys(CASES), [...EXTENSION_ACTIONS]);
  assert.deepEqual(Object.keys(EXTENSION_GAS), [...EXTENSION_ACTIONS]);
  for (const [action, [params, sig, args]] of Object.entries(CASES)) {
    const t = make(action, params);
    const item = itemOf(action);
    assert.equal(signature(item), sig, action);
    assert.equal(t.data.slice(0, 10), selector(item), action);
    assert.deepEqual(decode(item.inputs, '0x' + t.data.slice(10)), args, action);
    assert.equal(t.to, action === 'hunt.approve' ? A : POOL, action);
    assert.equal(t.value, action === 'hunt.commit' ? '10000' : '0', action);
    assert.equal(t.gas, String(EXTENSION_GAS[action]), action);
    assert.equal(t.secret, false, action);
    assert.deepEqual([...EXTENSION_FIELDS[action]].sort(), Object.keys(params).sort(), action);
    assert.equal(t.chainId, '31337', action);
    assert.ok(t.warnings.some((w) => /no audit wave/.test(w) && /does not verify/.test(w)), action);
  }
});

test('the result has exactly the shape and types of buildUnsignedTx', () => {
  const ref = buildUnsignedTx({ action: 'sweepFees', chainId: 1n, registry: REG, params: { vault: A } });
  for (const [action, [params]] of Object.entries(CASES)) {
    const t = make(action, params);
    assert.deepEqual(Object.keys(t), Object.keys(ref), action);
    for (const k of Object.keys(ref)) assert.equal(typeof t[k], typeof ref[k], `${action} ${k}`);
  }
});

test('signatures match the compiled contracts, and every pool write except the reveal has an action', { skip }, () => {
  const load = (n) => JSON.parse(readFileSync(artifact(n), 'utf8')).abi.filter((i) => i.type === 'function');
  const shape = (f) => [signature(f), f.stateMutability, f.outputs.map((o) => o.type).join()].join(' ');
  assert.deepEqual(HUNT_ESCROW_ABI.map(shape).sort(), load('HuntCommitEscrow').map(shape).sort());
  const errors = JSON.parse(readFileSync(artifact('HuntCommitEscrow'), 'utf8')).abi.filter((i) => i.type === 'error').map(signature);
  const named = new Set([...EXTENSION_ERRORS, ...HUNT_ESCROW_ERRORS].map(signature));
  assert.deepEqual(errors.filter((e) => !named.has(e)), []);
  assert.deepEqual(HUNT_ESCROW_ERRORS.map(signature).filter((e) => !errors.includes(e)), []);
  const writes = load('HuntPool').filter((f) => !['view', 'pure'].includes(f.stateMutability)).map(signature).filter((s) => !s.startsWith('revealAndFalsify(')).sort();
  assert.deepEqual(EXTENSION_ACTIONS.filter((a) => a.startsWith('hunt.') && a !== 'hunt.approve').map((a) => CASES[a][1]).sort(), writes);
});

test('gas limits are the ones popper-pools prints', () => {
  const same = { approve: 'APPROVE', pledge: 'PLEDGE', commit: 'COMMIT', resolve: 'RESOLVE', claimBounty: 'CLAIM_TOKEN', claimShares: 'CLAIM_SHARES', withdrawEth: 'WITHDRAW_ETH', refund: 'REFUND' };
  for (const [ours, theirs] of Object.entries(same)) assert.equal(EXTENSION_GAS['hunt.' + ours], POOLS_GAS[theirs], ours);
});

const REVEAL_SELECTORS = [HUNT_POOL_ABI, HUNT_ESCROW_ABI].map((abi) => selector(extFunction(abi, 'revealAndFalsify')));

test('a reveal can not be produced: every spelling throws the typed error that names the pools tool', () => {
  const params = { commitNonce: N, proof: '0x1234', salt: H };
  for (const action of ['hunt.reveal', 'reveal', 'hunt.revealAndFalsify', 'revealAndFalsify', 'escrow.revealAndFalsify', 'escrow.reveal', 'HUNT.REVEAL', 'co.reveal', ' hunt.reveal ']) {
    assert.equal(isRevealAction(action), true, action);
    for (const p of [params, {}, undefined]) {
      assert.throws(() => make(action, p), (e) => e instanceof RevealNotExportedError && e instanceof TxError && e.code === 'REVEAL_NOT_EXPORTED' && e.message === REVEAL_NOT_EXPORTED, action);
    }
  }
  assert.match(REVEAL_NOT_EXPORTED, /tools\/popper-pools\.mjs hunt reveal/);
  assert.ok(EXTENSION_ACTIONS.every((a) => !isRevealAction(a)));
  assert.equal(extTx.huntRevealGas, undefined);
  assert.equal(EXTENSION_GAS['hunt.reveal'], undefined);
});

test('no action produces reveal calldata, also when the input tries to smuggle it in', () => {
  const smuggle = REVEAL_SELECTORS[0] + N.slice(2);
  for (const [action, [params]] of Object.entries(CASES)) {
    assert.ok(!REVEAL_SELECTORS.includes(make(action, params).data.slice(0, 10)), action);
    for (const extra of [{ data: smuggle }, { action: 'hunt.reveal' }, { proof: '0x12' }, { salt: H }]) assert.throws(() => make(action, { ...params, ...extra }), TxError, action);
    const t = buildExtensionTx({ action, chainId: 1n, contract: POOL, params, data: smuggle, name: 'revealAndFalsify' });
    assert.ok(!REVEAL_SELECTORS.includes(t.data.slice(0, 10)), action);
  }
  const batch = buildSafeBatch([make('hunt.approve', { token: A, amount: '5' }), make('hunt.pledge', { amount: '5' })], { createdAt: 1 });
  assert.deepEqual(batch.transactions.map((x) => x.to), [A, POOL]);
});

test('invalid input fails closed', () => {
  const zero = '0x' + '0'.repeat(40);
  const bad = [
    ['nope', {}], ['constructor', {}], ['co.underwrite', { amount: '1' }], [undefined, {}], [Symbol('x'), {}], [['hunt.pledge'], { amount: '1' }],
    ['hunt.pledge', { amount: '0' }], ['hunt.pledge', { amount: '-1' }], ['hunt.pledge', { amount: '1e3' }], ['hunt.pledge', { amount: '0x10' }], ['hunt.pledge', { amount: 5 }],
    ['hunt.pledge', { amount: HUNT_MAX_AMOUNT + 1n }], ['hunt.pledge', {}], ['hunt.pledge', { amount: '1', extra: 1 }], ['hunt.pledge', null], ['hunt.pledge', []],
    ['hunt.approve', { token: zero, amount: '1' }], ['hunt.approve', { token: POOL, amount: '1' }], ['hunt.approve', { token: A, amount: 1n << 256n }],
    ['hunt.commit', { commitNonce: '0x12', commitHash: H, depositWei: '1' }], ['hunt.commit', { commitNonce: N, commitHash: H, depositWei: '0' }],
    ['hunt.commit', { commitNonce: N, commitHash: H, depositWei: 1n << 96n }], ['hunt.commit', { commitNonce: N, commitHash: H }],
    ['hunt.resolve', { committer: zero, commitNonce: N }], ['hunt.claimBounty', { to: zero }], ['hunt.claimBounty', { to: POOL }], ['hunt.refund', { to: POOL.toLowerCase() }],
    ['hunt.claimBounty', { to: A.slice(0, -1) + '9' }], ['hunt.claimShares', { to: B, amount: '0' }], ['hunt.withdrawEth', { commitNonce: N, to: B, amount: 1n << 96n }],
    ['escrow.withdrawEth', { to: POOL, amount: '1' }],
  ];
  for (const [action, params] of bad) assert.throws(() => make(action, params), TxError, `${String(action)} ${Object.keys(params || {})}`);
  for (const more of [{ chainId: 0n }, { chainId: '0x1' }, { chainId: 1.5 }, { chainId: undefined }, { chainId: 1n << 64n }, { contract: zero }, { contract: 'x' }, { contract: undefined }]) {
    assert.throws(() => make('hunt.pledge', { amount: '1' }, more), TxError);
  }
  assert.throws(() => buildExtensionTx(), TxError);
});

test('known addresses only make the checks stricter', () => {
  const known = { registry: REG, escrow: A, token: B, pool: null };
  assert.throws(() => make('hunt.claimBounty', { to: REG }, { known }), /registry/);
  assert.throws(() => make('hunt.claimShares', { to: A, amount: '1' }, { known }), /escrow/);
  assert.throws(() => make('escrow.withdrawEth', { to: REG, amount: '1' }, { known: { pool: REG } }), /pool/);
  assert.throws(() => make('hunt.approve', { token: A, amount: '1' }, { known }), /BOUNTY_TOKEN/);
  assert.throws(() => make('hunt.pledge', { amount: '1' }, { contract: REG, known }), /registry address/);
  assert.throws(() => make('hunt.pledge', { amount: '1' }, { known: { registri: REG } }), TxError);
  assert.throws(() => make('hunt.pledge', { amount: '1' }, { known: { registry: 'x' } }), TxError);
  assert.ok(make('hunt.refund', { to: B }, { known }).warnings.some((w) => /token or vault contract itself/.test(w)));
  assert.ok(make('hunt.refund', { to: B.toLowerCase() }).warnings.some((w) => /no EIP-55 checksum/.test(w)));
});

test('errors never repeat a value', () => {
  const secret = 'f00dfacef00dface';
  const tries = [
    ['hunt.reveal', { commitNonce: N, proof: '0x' + secret, salt: H }], [`reveal ${secret}`, {}],
    ['hunt.commit', { commitNonce: N, commitHash: '0x' + secret, depositWei: '1' }], ['hunt.pledge', { amount: '1', [secret]: 1 }],
    ['hunt.pledge', { amount: secret }], [secret, {}], ['hunt.refund', { to: secret }],
  ];
  for (const [action, params] of tries) assert.throws(() => make(action, params), (e) => e instanceof TxError && !e.message.includes(secret));
});

test('a function missing from the ABI is a loud error', () => {
  assert.throws(() => extFunction(HUNT_POOL_ABI, 'pledgeAll'), /missing or ambiguous: pledgeAll/);
  assert.throws(() => extFunction([...ERC20_ABI, ...ERC20_ABI], 'approve'), /ambiguous/);
});
