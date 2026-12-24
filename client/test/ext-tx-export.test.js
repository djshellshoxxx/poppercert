// ext-tx-export.test.js - unsigned extension transactions: calldata against the compiled contracts, the buildUnsignedTx shape,
// input validation, that no reveal can be produced, and the gas numbers tools/popper-pools.mjs prints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildExtensionTx, EXTENSION_ACTIONS, EXTENSION_GAS, HUNT_ESCROW_ABI, HUNT_ESCROW_ERRORS, HUNT_MAX_AMOUNT, extFunction, EXTENSION_FIELDS, EXTENSION_PULLS, buildApprovedExtensionTxs, RevealNotExportedError, REVEAL_NOT_EXPORTED, isRevealAction } from '../js/ext-tx-export.js';
import * as extTx from '../js/ext-tx-export.js';
import { HUNT_POOL_ABI, CO_POOL_ABI, TRUST_GATE_ABI, ERC20_ABI, EXTENSION_ERRORS } from '../js/extensions-abi.js';
import { buildUnsignedTx, buildSafeBatch, TxError } from '../js/tx-export.js';
import { decode, selector, signature } from '../js/abi.js';
import { MAX_AMOUNT, MAX_CLAIM_PARAMS } from '../js/claimant.js';
import { GAS as POOLS_GAS } from '../../tools/popper-pools.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const artifact = (name) => join(root, 'out-extensions', `${name}.sol`, `${name}.json`);
const skip = !['HuntPool', 'HuntCommitEscrow', 'CoUnderwritingPool'].every((n) => existsSync(artifact(n))) && !process.env.CI_REQUIRE_BUILD && 'run FOUNDRY_PROFILE=extensions forge build first';
const POOL = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const N = '0x' + '77'.repeat(32);
const H = '0x' + 'ab'.repeat(32);
const LAUNCH = { verifier: A, claimParams: '0xABcd', specHash: H, uri: 'ipfs://spec', minShares: '7', minUnderwritten: '9' };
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
  'co.approve': [{ token: A, amount: '5' }, 'approve(address,uint256)', [POOL.toLowerCase(), 5n]],
  'co.fundSponsor': [{ firstLoss: '5', premium: 2n }, 'fundSponsor(uint256,uint256)', [5n, 2n]],
  'co.underwrite': [{ assets: '5' }, 'underwrite(uint256)', [5n]],
  'co.withdrawUnderwriting': [{ assets: '5', to: B }, 'withdrawUnderwriting(uint256,address)', [5n, B.toLowerCase()]],
  'co.cancelFunding': [{}, 'cancelFunding()', []],
  'co.launchBond': [LAUNCH, 'launchBond(address,bytes,bytes32,string,uint256,uint256)', [A.toLowerCase(), '0xabcd', H, 'ipfs://spec', 7n, 9n]],
  'co.initiateUnbond': [{}, 'initiateUnbond()', []],
  'co.finalize': [{}, 'finalize()', []],
  'co.claimUnderwriter': [{ to: B }, 'claimUnderwriter(address)', [B.toLowerCase()]],
  'co.claimSponsor': [{ to: B }, 'claimSponsor(address)', [B.toLowerCase()]],
};
const itemOf = (action) => {
  const abi = action.endsWith('.approve') ? ERC20_ABI : action.startsWith('co.') ? CO_POOL_ABI : action.startsWith('escrow.') ? HUNT_ESCROW_ABI : HUNT_POOL_ABI;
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
    assert.equal(t.to, action.endsWith('.approve') ? A : POOL, action);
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
  const isWrite = (f) => !['view', 'pure'].includes(f.stateMutability);
  assert.deepEqual(EXTENSION_ACTIONS.filter((a) => a.startsWith('co.') && a !== 'co.approve').map((a) => CASES[a][1]).sort(), load('CoUnderwritingPool').filter(isWrite).map(signature).sort());
  assert.deepEqual(TRUST_GATE_ABI.filter((i) => i.type === 'function' && isWrite(i)), [], 'the trust gate has no write, so it has no action');
});

test('gas limits are the ones popper-pools prints', () => {
  const same = { approve: 'APPROVE', pledge: 'PLEDGE', commit: 'COMMIT', resolve: 'RESOLVE', claimBounty: 'CLAIM_TOKEN', claimShares: 'CLAIM_SHARES', withdrawEth: 'WITHDRAW_ETH', refund: 'REFUND' };
  for (const [ours, theirs] of Object.entries(same)) assert.equal(EXTENSION_GAS['hunt.' + ours], POOLS_GAS[theirs], ours);
  const co = {
    approve: 'APPROVE', fundSponsor: 'FUND', underwrite: 'FUND', withdrawUnderwriting: 'WITHDRAW_STAKE', cancelFunding: 'CANCEL',
    initiateUnbond: 'UNBOND', finalize: 'FINALIZE', claimUnderwriter: 'CLAIM_POOL', claimSponsor: 'CLAIM_POOL',
  };
  assert.deepEqual(Object.keys(co).map((a) => 'co.' + a), EXTENSION_ACTIONS.filter((a) => a.startsWith('co.') && a !== 'co.launchBond'));
  assert.ok(EXTENSION_GAS['co.launchBond'] >= Math.max(POOLS_GAS.LAUNCH, 4_000_000), 'room for the longest claimParams and a real vault');
  for (const [ours, theirs] of Object.entries(co)) assert.equal(EXTENSION_GAS['co.' + ours], POOLS_GAS[theirs], ours);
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

test('co-pool: every field and bound fails closed', () => {
  const zero = '0x' + '0'.repeat(40);
  const over = MAX_AMOUNT + 1n;
  const amounts = [undefined, '', '-1', '1.5', '1e3', '0x10', 5, null, 1n << 256n];
  const recipients = [undefined, '', zero, POOL, POOL.toLowerCase(), 'x', A.slice(0, -1) + '9'];
  const bad = [
    ...[...amounts, over].flatMap((v) => [['co.fundSponsor', { firstLoss: v, premium: '1' }], ['co.fundSponsor', { firstLoss: '1', premium: v }]]),
    ['co.fundSponsor', { firstLoss: '0', premium: '0' }],
    ...[...amounts, over, '0'].flatMap((v) => [['co.underwrite', { assets: v }], ['co.withdrawUnderwriting', { assets: v, to: B }]]),
    ...recipients.flatMap((to) => [['co.withdrawUnderwriting', { assets: '1', to }], ['co.claimUnderwriter', { to }], ['co.claimSponsor', { to }]]),
    ...[...amounts, 2n * MAX_AMOUNT + 1n, (1n << 256n) - 1n].map((amount) => ['co.approve', { token: A, amount }]),
    ...[undefined, zero, POOL, 'x'].map((token) => ['co.approve', { token, amount: '1' }]),
    ...[undefined, '', zero, 'x'].map((verifier) => ['co.launchBond', { ...LAUNCH, verifier }]),
    ...[undefined, '', ' ', '0x1', 'abcd', '0xzz', 5, '0x' + '11'.repeat(MAX_CLAIM_PARAMS + 1)].map((claimParams) => ['co.launchBond', { ...LAUNCH, claimParams }]),
    ...[undefined, '', '0x12', H + '00'].map((specHash) => ['co.launchBond', { ...LAUNCH, specHash }]),
    ...[5, null, 'a\nb', 'a\u0000b', 'a,b', 'a"b', 'x'.repeat(257)].map((ref) => ['co.launchBond', { ...LAUNCH, uri: ref }]),
    ...['', '-1', 'x', 5, 1n << 256n].map((minShares) => ['co.launchBond', { ...LAUNCH, minShares }]),
    ...[...amounts, over].map((minUnderwritten) => ['co.launchBond', { ...LAUNCH, minUnderwritten }]),
    ...['co.cancelFunding', 'co.initiateUnbond', 'co.finalize'].map((action) => [action, { to: B }]),
    ['co.underwrite', { amount: '1' }], ['co.claimSponsor', { to: B, amount: '1' }], ['co.launch', LAUNCH], ['gate.check', {}],
  ];
  for (const [i, [action, params]] of bad.entries()) assert.throws(() => make(action, params), TxError, `${i} ${action}`);
  // The bounds themselves are accepted.
  make('co.fundSponsor', { firstLoss: MAX_AMOUNT, premium: MAX_AMOUNT });
  make('co.fundSponsor', { firstLoss: '0', premium: '1' });
  make('co.underwrite', { assets: MAX_AMOUNT });
  make('co.approve', { token: A, amount: 2n * MAX_AMOUNT });
  make('co.launchBond', { ...LAUNCH, claimParams: '0x' + '11'.repeat(MAX_CLAIM_PARAMS), minUnderwritten: MAX_AMOUNT });
  assert.equal(HUNT_MAX_AMOUNT, MAX_AMOUNT);
});

test('co-pool launch: a bound of 0 is accepted with a warning; only minShares and the reference may be left out', () => {
  const warned = (params) => make('co.launchBond', params).warnings.filter((w) => /that bound is off/.test(w)).map((w) => w.split(' ')[0]);
  assert.deepEqual(warned(LAUNCH), []);
  assert.deepEqual(warned({ ...LAUNCH, minShares: '0' }), ['minShares']);
  assert.deepEqual(warned({ ...LAUNCH, minUnderwritten: '0' }), ['minUnderwritten']);
  const { uri: _u, minShares: _m, ...least } = LAUNCH;
  assert.equal(make('co.launchBond', least).data, make('co.launchBond', { ...LAUNCH, uri: '', minShares: '0' }).data);
  assert.deepEqual(warned(least), ['minShares']);
  assert.ok(make('co.launchBond', { ...LAUNCH, claimParams: '0x' }).data.length > 10);
});

test('co-pool: every description says in one line what can not be undone', () => {
  const words = { approve: /stays in force/, fundSponsor: /locked until the pool is canceled or finalized; after a launch the premium goes to the underwriters, if there are any, and a falsified bond takes the first loss/, underwrite: /only until the sponsor launches/, withdrawUnderwriting: /can not be undone/, cancelFunding: /final/, launchBond: /IRREVERSIBLE/, initiateUnbond: /IRREVERSIBLE/, finalize: /final/, claimUnderwriter: /works once/, claimSponsor: /works once/ };
  for (const [name, re] of Object.entries(words)) {
    const t = make('co.' + name, CASES['co.' + name][0]);
    assert.match(t.description, re);
    assert.ok(!t.description.includes('\n') && t.description.includes(POOL), name);
  }
});

test('co-pool: known addresses only make the checks stricter', () => {
  const known = { registry: REG, token: A, vault: B };
  assert.throws(() => make('co.approve', { token: B, amount: '1' }, { known }), /not its shares/);
  assert.throws(() => make('co.approve', { token: REG, amount: '1' }, { known }), /not the ASSET/);
  assert.throws(() => make('co.claimSponsor', { to: REG }, { known }), /registry/);
  assert.throws(() => make('co.finalize', {}, { contract: REG, known }), /CoUnderwritingPool must not be the registry/);
  assert.ok(make('co.withdrawUnderwriting', { assets: '1', to: B }, { known }).warnings.some((w) => /token or vault contract itself/.test(w)));
});

test('approve and call: the allowance is exactly what the call takes, and the pair makes a Safe batch', () => {
  const sums = { 'hunt.pledge': 5n, 'co.fundSponsor': 7n, 'co.underwrite': 5n };
  assert.deepEqual([...EXTENSION_PULLS], Object.keys(sums));
  for (const [action, sum] of Object.entries(sums)) {
    const req = { action, chainId: 1n, contract: POOL, params: CASES[action][0] };
    const [approve, call] = buildApprovedExtensionTxs({ ...req, token: A });
    assert.deepEqual(call, buildExtensionTx(req));
    assert.equal(approve.to, A);
    assert.deepEqual(decode(itemOf('co.approve').inputs, '0x' + approve.data.slice(10)), [POOL.toLowerCase(), sum], action);
    assert.deepEqual(buildSafeBatch([approve, call], { createdAt: 1 }).transactions.map((x) => x.to), [A, POOL]);
    assert.throws(() => buildApprovedExtensionTxs(req), TxError);
    assert.throws(() => buildApprovedExtensionTxs({ ...req, token: A, params: undefined }), TxError);
  }
  for (const action of EXTENSION_ACTIONS.filter((a) => !EXTENSION_PULLS.includes(a))) {
    assert.throws(() => buildApprovedExtensionTxs({ action, chainId: 1n, contract: POOL, params: CASES[action][0], token: A }), /takes no tokens/, action);
  }
  assert.throws(() => buildApprovedExtensionTxs({ action: 'hunt.reveal' }), RevealNotExportedError);
  assert.throws(() => buildApprovedExtensionTxs(), TxError);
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
    ['co.launchBond', { ...LAUNCH, claimParams: secret }], ['co.launchBond', { ...LAUNCH, uri: secret + ',' }], ['co.launchBond', { ...LAUNCH, specHash: secret }],
    ['co.launchBond', { ...LAUNCH, verifier: secret }], ['co.launchBond', { ...LAUNCH, minUnderwritten: secret }], ['co.underwrite', { assets: secret }],
  ];
  for (const [action, params] of tries) assert.throws(() => make(action, params), (e) => e instanceof TxError && !e.message.includes(secret));
});

test('a function missing from the ABI is a loud error', () => {
  assert.throws(() => extFunction(HUNT_POOL_ABI, 'pledgeAll'), /missing or ambiguous: pledgeAll/);
  assert.throws(() => extFunction([...ERC20_ABI, ...ERC20_ABI], 'approve'), /ambiguous/);
});
