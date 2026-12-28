// tx-status-ext.test.js - extension calls in tx-status.js: named by selector, never taken for registry calls, and a reveal
// sent through a pool gets the same proof-exposure warnings as a direct one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { checkTransaction, decodeTransaction, EFFECT_EVENTS, EXTENSION_EVENTS, EXTENSION_KIND, MEANING } from '../js/tx-status.js';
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
/** The log a real extension contract emits: `topics` are its indexed arguments. */
const emits = (contract, name, topics, address = POOL) => ({ address, topics: [topic0(EXTENSION_EVENTS[contract][name]), ...topics.map(word)] });
const PLEDGED = emits('HuntPool', 'Pledged', [ME]);
const won = (me = ME) => emits('HuntPool', 'PoolWon', [me, SAFE, NONCE]);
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
  const r = await check(node({ tx: { input: pledge }, mined: { logs: [PLEDGED] } }));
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
  const first = await check(node({ mined: { logs: [falsified(3), won()] } }));
  const gone = await check(node({ tx: null, mined: null }), { previous: first });
  assert.equal(gone.state, 'reorged');
  assert.match(gone.notes.join(), /now public/);
  for (const r of [pending, reverted, first, gone]) assert.ok(!/dededede|efefefef/.test(JSON.stringify(r)), 'no proof or salt in the result');
  assert.equal(reverted.calls[0].args.proofBytes, '9');
});

test('an accepted pool reveal is a falsification only when the configured registry says so', async () => {
  const real = await check(node({ mined: { logs: [falsified(3), won()] } }));
  assert.equal(real.unconfirmed, false);
  assert.match(real.notes.join(), /configured registry reports bond #3 as FALSIFIED/);
  assert.ok(!/now public/.test(real.notes.join()));
  for (const logs of [[], [won()], [falsified(3, POOL), won()]]) {
    const fake = await check(node({ mined: { logs } }));
    assert.deepEqual([fake.state, fake.unconfirmed, fake.meaning], ['succeeded', true, []]);
    assert.match(fake.notes.join(), /do not treat this as a win/);
    assert.match(fake.notes.join(), /now public/);
  }
});

test('inside a Safe: named, exposed when unproven, and one event does not answer for two reveals', async () => {
  const run = (to, data, logs) => check(node({ tx: { to: SAFE, input: exec(to, data) }, mined: { logs: [...logs, safeOk] } }));
  const ok = await run(POOL, reveal, [falsified(3), won(SAFE)]);
  assert.deepEqual([ok.via, ok.calls[0].name, ok.unconfirmed], ['safe', 'HuntPool.revealAndFalsify', false]);
  assert.match((await run(POOL, reveal, [])).notes.join(), /now public/);
  const plain = await run(POOL, pledge, []);
  assert.deepEqual([plain.unconfirmed, plain.meaning], [true, []]);
  assert.match(plain.notes.join(), /The wrapper reports success but .* emitted no matching Pledged/);
  // the pool saw the Safe as the sender, not the account that paid the gas
  assert.equal((await run(POOL, pledge, [PLEDGED])).unconfirmed, true);
  assert.equal((await run(POOL, pledge, [emits('HuntPool', 'Pledged', [SAFE])])).unconfirmed, false);
  const direct = buildUnsignedTx({ action: 'revealAndFalsify', chainId: 1n, registry: REG, params: { bondId: '3', proof: PROOF, salt: SALT } }).data;
  const pack = (to, data) => '00' + to.slice(2) + '0'.repeat(64) + ((data.length - 2) / 2).toString(16).padStart(64, '0') + data.slice(2);
  const multi = encodeCall({ type: 'function', name: 'multiSend', inputs: [{ type: 'bytes' }] }, ['0x' + pack(REG, direct) + pack(POOL, reveal)]);
  const log = { address: REG, topics: [topic0(EFFECT_EVENTS.BondFalsified), word(3), word(SAFE)] };
  const both = await check(node({ tx: { to: SAFE, input: exec('0x' + '9'.repeat(40), multi, 1) }, mined: { logs: [log, won(SAFE), safeOk] } }));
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

/** Every extension call that emits: its arguments, its event, and the indexed topics of that event (null: any value). */
const N = BigInt(NONCE);
const EMITTING = {
  'HuntPool.pledge': [[5n], 'Pledged', [ME]],
  'HuntPool.commitChallenge': [[NONCE, HASH], 'ChallengeCommitted', [null, ME, N]],
  'HuntPool.revealAndFalsify': [[NONCE, PROOF, SALT], 'PoolWon', [ME, null, N]],
  'HuntPool.resolveCommit': [[SAFE, NONCE], 'CommitResolved', [null, SAFE, N]],
  'HuntPool.claimBounty': [[SAFE], 'BountyClaimed', [ME, SAFE]],
  'HuntPool.claimRegistryShares': [[SAFE, 5n], 'RegistrySharesClaimed', [ME, SAFE]],
  'HuntPool.withdrawEth': [[NONCE, SAFE, 5n], 'EthWithdrawn', [ME, null, SAFE]],
  'HuntPool.refundPledge': [[SAFE], 'PledgeRefunded', [ME, SAFE]],
  'CoUnderwritingPool.fundSponsor': [[5n, 6n], 'SponsorFunded', []],
  'CoUnderwritingPool.underwrite': [[5n], 'Underwritten', [ME]],
  'CoUnderwritingPool.withdrawUnderwriting': [[5n, SAFE], 'UnderwritingWithdrawn', [ME, SAFE]],
  'CoUnderwritingPool.cancelFunding': [[], 'FundingCanceled', []],
  'CoUnderwritingPool.launchBond': [[SAFE, '0x12', HASH, 'ipfs://z', 1n, 2n], 'BondLaunched', [null]],
  'CoUnderwritingPool.initiateUnbond': [[], 'UnbondingInitiated', [null, ME]],
  'CoUnderwritingPool.finalize': [[], 'Finalized', [null]],
  'CoUnderwritingPool.claimUnderwriter': [[SAFE], 'UnderwriterClaimed', [ME, SAFE]],
  'CoUnderwritingPool.claimSponsor': [[SAFE], 'SponsorClaimed', [SAFE]],
};
const ABIS = { HuntPool: HUNT_POOL_ABI, HuntCommitEscrow: HUNT_ESCROW_ABI, CoUnderwritingPool: CO_POOL_ABI };
const writesOf = (contract) => ABIS[contract].filter((i) => i.type === 'function' && !['view', 'pure'].includes(i.stateMutability)).map((i) => `${contract}.${i.name}`);

test('a pool call is confirmed only by its own event from the called address', async () => {
  assert.deepEqual(Object.keys(EMITTING).sort(), [...writesOf('HuntPool'), ...writesOf('CoUnderwritingPool')].sort());
  for (const [name, [args, event, topics]] of Object.entries(EMITTING)) {
    const [contract, fn] = name.split('.');
    const input = encodeCall(extFunction(ABIS[contract], fn), args);
    const extra = fn === 'revealAndFalsify' ? [falsified(3)] : [];
    const good = emits(contract, event, topics.map((t) => t ?? 0x77n));
    for (const count of [1, 2]) {
      const run = (logs) => checkTransaction({ clients: Array.from({ length: count }, () => node({ tx: { input }, mined: { logs: [...extra, ...logs] } })), hash: HASH, registry: REG, chainId: 31337n });
      const ok = await run([good]);
      assert.deepEqual([ok.state, ok.final, ok.unconfirmed, ok.unconfirmedReason, ok.meaning, ok.bondId], ['succeeded', true, false, null, [], null], name);
      assert.match(ok.notes.join(), /selector only.*does not verify/);
      const bad = [
        [], [{ ...good, address: ME }], [{ ...good, address: REG }], [{ ...good, topics: [] }], [{ ...good, topics: [HASH, ...good.topics.slice(1)] }],
        ...topics.flatMap((t, i) => (t === null ? [] : [[{ ...good, topics: good.topics.map((x, j) => (j === i + 1 ? word(0xbad) : x)) }]])),
        ...(topics.length ? [[{ ...good, topics: good.topics.slice(0, -1) }]] : []),
      ];
      for (const logs of bad) {
        const r = await run(logs);
        assert.deepEqual([r.state, r.final, r.unconfirmed, r.unconfirmedReason, r.meaning, r.bondId], ['succeeded', true, true, 'no-event', [], null], `${name} ${JSON.stringify(logs)}`);
        assert.match(r.summary, /effect of 1 of its calls is not shown by any event/);
        assert.match(r.notes.join(), new RegExp(`emitted no matching ${event}.*address without code succeeds too`));
        assert.match(r.notes.join(), /selector only.*does not verify/);
        assert.match(r.next, fn === 'revealAndFalsify' ? /Check the bond itself/ : /Check the address, then read the pool or escrow itself/);
        assert.ok(!/dededede|efefefef/.test(JSON.stringify(r)));
      }
    }
  }
});

test('an escrow call emits nothing by design: it stays as it was, and says there is no event to check', async () => {
  const quiet = { commit: [HASH], withdrawShares: [SAFE, ME, 1n], withdrawEth: [ME, 1n] };
  assert.deepEqual([...Object.keys(quiet), 'revealAndFalsify'].map((n) => 'HuntCommitEscrow.' + n).sort(), writesOf('HuntCommitEscrow').sort());
  assert.equal(EXTENSION_EVENTS.HuntCommitEscrow, undefined);
  for (const [fn, args] of Object.entries(quiet)) {
    for (const count of [1, 2]) {
      const n = () => node({ tx: { input: encodeCall(extFunction(HUNT_ESCROW_ABI, fn), args) } });
      const r = await checkTransaction({ clients: Array.from({ length: count }, n), hash: HASH, registry: REG, chainId: 31337n });
      assert.deepEqual([r.state, r.final, r.unconfirmed, r.meaning], ['succeeded', true, false, []], fn);
      assert.match(r.notes.join(), new RegExp(`HuntCommitEscrow\\.${fn} emits no event: there is no event to check`));
      assert.match(r.next, /Read the pool or escrow itself/);
    }
  }
});

test('one pool event answers for one call: two equal pledges in a batch need two events', async () => {
  const part = '00' + POOL.slice(2) + '0'.repeat(64) + ((pledge.length - 2) / 2).toString(16).padStart(64, '0') + pledge.slice(2);
  const multi = encodeCall({ type: 'function', name: 'multiSend', inputs: [{ type: 'bytes' }] }, ['0x' + part + part]);
  const one = () => emits('HuntPool', 'Pledged', [SAFE]);
  const run = (logs) => check(node({ tx: { to: SAFE, input: exec('0x' + '9'.repeat(40), multi, 1) }, mined: { logs: [...logs, safeOk] } }));
  assert.equal((await run([one()])).unconfirmed, true);
  assert.equal((await run([one(), one()])).unconfirmed, false);
});

test('a pool that reports a win the configured registry does not show, and the other way round, is not a win', async () => {
  const fake = await check(node({ mined: { logs: [won()] } }));
  assert.match(fake.notes.join(), /registry reports no falsification: do not treat this as a win/);
  const silent = await check(node({ mined: { logs: [falsified(3)] } }));
  assert.equal(silent.unconfirmed, true);
  assert.match(silent.notes.join(), /emitted no matching PoolWon/);
  assert.match(silent.summary, /effect of 1 of its calls/);
});

test('a pool reveal with unreadable arguments is not confirmed by a PoolWon that lacks the commit nonce', async () => {
  const short = { address: POOL, topics: won().topics.slice(0, 3) };
  for (const logs of [[falsified(3), short], [falsified(3), won()]]) {
    const r = await check(node({ tx: { input: reveal.slice(0, 140) }, mined: { logs } }));
    assert.deepEqual([r.calls[0].name, r.calls[0].args, r.unconfirmed], ['HuntPool.revealAndFalsify', {}, true]);
  }
});

const artifact = (name) => new URL(`../../out-extensions/${name}.sol/${name}.json`, import.meta.url);
const built = Object.keys(ABIS).every((n) => existsSync(artifact(n)));
test('the extension events are those of the compiled contracts, and the escrow declares none', { skip: !built && !process.env.CI_REQUIRE_BUILD && 'run FOUNDRY_PROFILE=extensions forge build first' }, () => {
  const events = (name) => JSON.parse(readFileSync(artifact(name), 'utf8')).abi.filter((i) => i.type === 'event');
  assert.deepEqual(events('HuntCommitEscrow'), []);
  for (const contract of Object.keys(EXTENSION_EVENTS)) {
    const compiled = events(contract);
    for (const [name, e] of Object.entries(EXTENSION_EVENTS[contract])) {
      const c = compiled.find((x) => x.name === name);
      assert.ok(c, `${contract}.${name}`);
      assert.equal(topic0(e), topic0(c), `${contract}.${name}`);
      const row = Object.entries(EMITTING).find(([call, r]) => call.startsWith(contract + '.') && r[1] === name);
      assert.equal(c.inputs.filter((i) => i.indexed).length, row[1][2].length, `${contract}.${name}: another number of indexed arguments`);
    }
  }
});
