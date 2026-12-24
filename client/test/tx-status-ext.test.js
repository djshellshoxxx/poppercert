// tx-status-ext.test.js - extension calls in tx-status.js: named by selector, never taken for registry calls, and a reveal
// sent through a pool gets the same proof-exposure warnings as a direct one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTransaction, decodeTransaction, EFFECT_EVENTS, EXTENSION_KIND, MEANING } from '../js/tx-status.js';
import { buildExtensionTx, HUNT_ESCROW_ABI, extFunction } from '../js/ext-tx-export.js';
import { buildUnsignedTx, WRITE_ABI } from '../js/tx-export.js';
import { HUNT_POOL_ABI, CO_POOL_ABI, ERC20_ABI, EXTENSION_ERRORS } from '../js/extensions-abi.js';
import { encodeCall, selector, topic0 } from '../js/abi.js';
import { RpcError } from '../js/rpc.js';

const REG = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
const ME = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const POOL = '0x90f79bf6eb2c4f870365e785982e1f101e93b906';
const SAFE = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc';
const HASH = '0x' + '11'.repeat(32);
const BLOCK = '0x' + 'bb'.repeat(32);
const NONCE = '0x' + '77'.repeat(32);
const PROOF = '0x' + 'de'.repeat(9);
const SALT = '0x' + 'ef'.repeat(32);
const q = (n) => '0x' + BigInt(n).toString(16);
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const ext = (action, params) => buildExtensionTx({ action, chainId: 31337n, contract: POOL, params }).data;
// Product code never builds a reveal (pools tool only); this test encodes one itself to check that it is recognised.
const reveal = encodeCall(extFunction(HUNT_POOL_ABI, 'revealAndFalsify'), [NONCE, PROOF, SALT]);
const pledge = ext('hunt.pledge', { amount: '5' });
const falsified = (id, from = REG) => ({ address: from, topics: [topic0(EFFECT_EVENTS.BondFalsified), word(id), word(POOL)] });

function node({ tx = {}, mined = {}, canonical = BLOCK, callError = null } = {}) {
  const t = tx && { hash: HASH, from: ME, to: POOL, value: '0x0', gas: '0x2dc6c0', input: reveal, chainId: q(31337), ...tx };
  const r = mined && t && { transactionHash: HASH, status: '0x1', blockNumber: q(100), blockHash: BLOCK, from: t.from, to: t.to, gasUsed: '0x5208', logs: [], ...mined };
  return {
    chainId: async () => 31337n,
    async request(method, params) {
      if (method === 'eth_getTransactionReceipt') return r;
      if (method === 'eth_getTransactionByHash') return t;
      if (method === 'eth_getBlockByNumber') return params[0] === 'latest' ? { number: q(200) } : { hash: canonical };
      if (method === 'eth_call') {
        if (callError) throw callError;
        return '0x';
      }
      throw new Error('unexpected ' + method);
    },
  };
}
const check = (n, extra = {}) => checkTransaction({ clients: [n], hash: HASH, registry: REG, chainId: 31337n, ...extra });
const EXEC = { type: 'function', name: 'execTransaction', inputs: ['address', 'uint256', 'bytes', 'uint8', 'uint256', 'uint256', 'uint256', 'address', 'address', 'bytes'].map((type) => ({ type })) };
const ZERO = '0x' + '0'.repeat(40);
const exec = (to, data, op = 0) => encodeCall(EXEC, [to, 0n, data, BigInt(op), 0n, 0n, 0n, ZERO, ZERO, '0x']);
const safeOk = { address: SAFE, topics: [topic0({ name: 'ExecutionSuccess', inputs: [{ type: 'bytes32' }, { type: 'uint256' }] })] };

test('every state-changing HuntPool and escrow call is named, as unverified, with its public arguments', () => {
  const sample = { uint256: 7n, bytes32: NONCE, address: ME, bytes: PROOF };
  for (const [contract, abi] of [['HuntPool', HUNT_POOL_ABI], ['HuntCommitEscrow', HUNT_ESCROW_ABI]]) {
    const writes = abi.filter((i) => i.stateMutability !== 'view');
    assert.ok(writes.length >= 4, contract);
    for (const f of writes) {
      const c = decodeTransaction({ to: POOL, input: encodeCall(f, f.inputs.map((i) => sample[i.type])), value: 0n }, REG).calls[0];
      assert.deepEqual([c.name, c.kind, c.toRegistry], [`${contract}.${f.name}`, EXTENSION_KIND, false]);
      assert.deepEqual(Object.keys(c.args), f.inputs.filter((i) => i.name !== 'salt').map((i) => (i.name === 'proof' ? 'proofBytes' : i.name)));
      assert.equal(MEANING[c.name], undefined, 'no meaning is claimed for an unverified contract');
    }
    for (const f of abi.filter((i) => i.stateMutability === 'view')) {
      const c = decodeTransaction({ to: POOL, input: selector(f), value: 0n }, REG).calls[0];
      assert.equal(c.name, null, `${f.name} is a view`);
    }
  }
});

test('every state-changing co-pool call is named, as unverified, and its views are not', () => {
  const sample = { uint256: 7n, bytes32: NONCE, address: ME, bytes: '0x1234', string: 'ipfs://spec' };
  const shown = (f) => f.inputs.flatMap((i) => (i.name === 'claimParams' ? ['claimParams', 'claimParamsBytes'] : i.type === 'string' ? ['metadataRef'] : [i.name]));
  const writes = CO_POOL_ABI.filter((i) => i.stateMutability !== 'view');
  assert.equal(writes.length, 9);
  for (const f of writes) {
    const c = decodeTransaction({ to: POOL, input: encodeCall(f, f.inputs.map((i) => sample[i.type])), value: 0n }, REG).calls[0];
    assert.deepEqual([c.name, c.kind, c.toRegistry], [`CoUnderwritingPool.${f.name}`, EXTENSION_KIND, false]);
    assert.deepEqual(Object.keys(c.args), shown(f));
    assert.equal(MEANING[c.name], undefined, 'no meaning is claimed for an unverified contract');
  }
  for (const f of CO_POOL_ABI.filter((i) => i.stateMutability === 'view')) {
    assert.equal(decodeTransaction({ to: POOL, input: selector(f), value: 0n }, REG).calls[0].name, null, f.name);
  }
});

test('no co-pool selector is shared with the registry, the hunt contracts or an ERC-20', () => {
  const others = new Set([...Object.values(WRITE_ABI), ...HUNT_POOL_ABI, ...HUNT_ESCROW_ABI, ...ERC20_ABI].filter((i) => i.stateMutability !== 'view').map(selector));
  assert.deepEqual(CO_POOL_ABI.filter((i) => i.stateMutability !== 'view' && others.has(selector(i))).map((i) => i.name), []);
});

test('a co-pool launch: hostile text from the chain is cut and sanitised, and nothing is said about a bond', async () => {
  const launch = extFunction(CO_POOL_ABI, 'launchBond');
  const input = encodeCall(launch, [ME, '0x' + '11'.repeat(2048), NONCE, 'a\n\u001b[31mcall: fake\u202e' + 'x'.repeat(5000), 1n, 2n]);
  const r = await check(node({ tx: { input } }));
  const { args, name } = r.calls[0];
  assert.equal(name, 'CoUnderwritingPool.launchBond');
  assert.ok(!/[\u0000-\u001f\u007f\u202e]/.test(args.metadataRef), 'no control or direction characters');
  assert.ok(args.metadataRef.length <= 201 && args.claimParams.length < 1100);
  assert.deepEqual([args.claimParamsBytes, args.minShares, args.minUnderwritten], ['2048', '1', '2']);
  assert.deepEqual([r.state, r.bondId, r.meaning], ['succeeded', null, []]);
  assert.match(r.notes.join(), /selector only.*does not verify/);
});

test('a reverted co-pool call names the error of the pool', async () => {
  for (const name of ['InsufficientUnderwriting', 'InsufficientStake', 'UnauthorizedOrTermActive']) {
    assert.ok(EXTENSION_ERRORS.some((e) => e.name === name), name);
    const callError = new RpcError('revert', 'execution reverted', { data: selector({ name, inputs: [] }) });
    const r = await check(node({ tx: { input: ext('co.underwrite', { assets: '5' }) }, mined: { status: '0x0' }, callError }));
    assert.deepEqual([r.state, r.calls[0].name, r.revertReason], ['reverted', 'CoUnderwritingPool.underwrite', name]);
  }
});

test('a pledge: named, no registry meaning, and the status is not about a bond', async () => {
  const r = await check(node({ tx: { input: pledge } }));
  assert.deepEqual([r.state, r.calls[0].name, r.calls[0].args.amount, r.meaning, r.bondId], ['succeeded', 'HuntPool.pledge', '5', [], null]);
  assert.match(r.notes.join(), /selector only.*does not verify.*anything about a bond/);
  assert.match(r.next, /Read the pool or escrow itself/);
  assert.ok(!/now public/.test(r.notes.join()));
});

test('a pool selector sent to the registry is not an extension call, and a registry call keeps its own name', async () => {
  const wrong = decodeTransaction({ to: REG, input: pledge, value: 0n }, REG).calls[0];
  assert.deepEqual([wrong.name, wrong.kind], [null, 'unknown-registry-call']);
  const own = buildUnsignedTx({ action: 'withdrawEth', chainId: 1n, registry: REG, params: { to: ME, amount: '1' } }).data;
  assert.equal(decodeTransaction({ to: REG, input: own, value: 0n }, REG).calls[0].name, 'withdrawEth');
  const other = await check(node({ tx: { input: own } }));
  assert.equal(other.calls[0].name, 'HuntCommitEscrow.withdrawEth');
  assert.match(other.notes.join(), /another registry/);
  assert.deepEqual(other.meaning, []);
});

test('withdrawShares also shares its selector with a registry, and the note says so', async () => {
  const own = buildUnsignedTx({ action: 'withdrawShares', chainId: 1n, registry: REG, params: { vault: SAFE, to: ME, amount: '1' } }).data;
  const r = await check(node({ tx: { input: own } }));
  assert.equal(r.calls[0].name, 'HuntCommitEscrow.withdrawShares');
  assert.match(r.notes.join(), /withdrawShares with the same selector.*another registry/);
  assert.ok(!/another registry/.test((await check(node({ tx: { input: pledge } }))).notes.join()));
});

test('a pool reveal warns about exposure: pending, reverted, reorged, and later vanished', async () => {
  const pending = await check(node({ mined: null }));
  assert.match(pending.notes.join(), /mempool/);
  const reverted = await check(node({ mined: { status: '0x0' } }));
  assert.match(reverted.notes.join(), /now public.*reveal again immediately/);
  assert.match((await check(node({ canonical: '0x' + 'cc'.repeat(32) }))).notes.join(), /now public/);
  const first = await check(node({ mined: { logs: [falsified(3)] } }));
  const gone = await check(node({ tx: null, mined: null }), { previous: first });
  assert.equal(gone.state, 'reorged');
  assert.match(gone.notes.join(), /now public/);
  for (const r of [pending, reverted, first, gone]) assert.ok(!/dededede|efefefef/.test(JSON.stringify(r)), 'no proof or salt in the result');
  assert.equal(reverted.calls[0].args.proofBytes, '9');
});

test('an accepted pool reveal is a falsification only when the configured registry says so', async () => {
  const real = await check(node({ mined: { logs: [falsified(3)] } }));
  assert.equal(real.unconfirmed, false);
  assert.match(real.notes.join(), /configured registry reports bond #3 as FALSIFIED/);
  assert.ok(!/now public/.test(real.notes.join()));
  for (const logs of [[], [falsified(3, POOL)]]) {
    const fake = await check(node({ mined: { logs } }));
    assert.deepEqual([fake.state, fake.unconfirmed, fake.meaning], ['succeeded', true, []]);
    assert.match(fake.notes.join(), /do not treat this as a win/);
    assert.match(fake.notes.join(), /now public/);
  }
});

test('inside a Safe: named, exposed when unproven, and one event does not answer for two reveals', async () => {
  const run = (to, data, logs) => check(node({ tx: { to: SAFE, input: exec(to, data) }, mined: { logs: [...logs, safeOk] } }));
  const ok = await run(POOL, reveal, [falsified(3)]);
  assert.deepEqual([ok.via, ok.calls[0].name, ok.unconfirmed], ['safe', 'HuntPool.revealAndFalsify', false]);
  assert.match((await run(POOL, reveal, [])).notes.join(), /now public/);
  const plain = await run(POOL, pledge, []);
  assert.deepEqual([plain.unconfirmed, plain.meaning], [false, []]);
  const direct = buildUnsignedTx({ action: 'revealAndFalsify', chainId: 1n, registry: REG, params: { bondId: '3', proof: PROOF, salt: SALT } }).data;
  const pack = (to, data) => '00' + to.slice(2) + '0'.repeat(64) + ((data.length - 2) / 2).toString(16).padStart(64, '0') + data.slice(2);
  const multi = encodeCall({ type: 'function', name: 'multiSend', inputs: [{ type: 'bytes' }] }, ['0x' + pack(REG, direct) + pack(POOL, reveal)]);
  const log = { address: REG, topics: [topic0(EFFECT_EVENTS.BondFalsified), word(3), word(SAFE)] };
  const both = await check(node({ tx: { to: SAFE, input: exec('0x' + '9'.repeat(40), multi, 1) }, mined: { logs: [log, safeOk] } }));
  assert.equal(both.meaning.length, 1);
  assert.equal(both.unconfirmed, true);
  assert.match(both.notes.join(), /HuntPool\.revealAndFalsify was accepted but/);
});

test('unreadable arguments: other calls lose their name, a reveal still warns', async () => {
  const cut = await check(node({ tx: { input: pledge.slice(0, 20) } }));
  assert.deepEqual([cut.calls[0].name, cut.calls[0].kind], [null, 'undecodable']);
  assert.match(cut.notes.join(), /Not a call this client recognises/);
  const broken = await check(node({ tx: { input: reveal.slice(0, 140) }, mined: { status: '0x0' } }));
  assert.deepEqual([broken.calls[0].name, broken.calls[0].args], ['HuntPool.revealAndFalsify', {}]);
  assert.match(broken.notes.join(), /now public/);
});

test('a direct call to the escrow reveal always reverts, and is still an exposure', async () => {
  const data = encodeCall(extFunction(HUNT_ESCROW_ABI, 'revealAndFalsify'), [PROOF, SALT]);
  const r = await check(node({ tx: { input: data }, mined: { status: '0x0' } }));
  assert.equal(r.calls[0].name, 'HuntCommitEscrow.revealAndFalsify');
  assert.match(r.notes.join(), /now public/);
});

test('extension reverts are named only for extension calls', async () => {
  const callError = new RpcError('revert', 'execution reverted', { data: selector({ name: 'RefundNotAvailable', inputs: [] }) });
  const refund = await check(node({ tx: { input: ext('hunt.refund', { to: ME }) }, mined: { status: '0x0' }, callError }));
  assert.equal(refund.revertReason, 'RefundNotAvailable');
  for (const name of ['Unauthorized', 'AlreadyCommitted']) {
    const escrowError = new RpcError('revert', 'execution reverted', { data: selector({ name, inputs: [] }) });
    const r = await check(node({ tx: { input: encodeCall(extFunction(HUNT_ESCROW_ABI, 'withdrawEth'), [ME, 1n]) }, mined: { status: '0x0' }, callError: escrowError }));
    assert.equal(r.revertReason, name);
  }
  const unknown = await check(node({ tx: { input: '0x12345678' }, mined: { status: '0x0' }, callError }));
  assert.match(unknown.revertReason, /unknown error/);
});
