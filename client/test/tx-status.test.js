// tx-status.test.js - every transaction state over a mocked RPC: single and dual endpoint, reorg, Safe wrappers, reverts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { checkTransaction, EFFECT_EVENTS, parseConfirmations, parseTxHash, decodeTransaction, MAX_CONFIRMATIONS, DEFAULT_CONFIRMATIONS, TxStatusError } from '../js/tx-status.js';
import { buildUnsignedTx, WRITE_ABI } from '../js/tx-export.js';
import { RpcError } from '../js/rpc.js';
import { encodeCall, topic0, selector } from '../js/abi.js';

const REG = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
const ME = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const SAFE = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc';
const HASH = '0x' + '11'.repeat(32);
const BLOCK = '0x' + 'bb'.repeat(32);
const q = (n) => '0x' + BigInt(n).toString(16);
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const TOPIC = (name) => topic0(EFFECT_EVENTS[name]);
const unsigned = (action, params) => buildUnsignedTx({ action, chainId: 31337n, registry: REG, params });
const settle = unsigned('settle', { bondId: '4' });

/** The log a real registry emits for `name`: numbers and addresses become the indexed topics. */
const emitted = (name, topics, address = REG) => ({ address, topics: [TOPIC(name), ...topics.map(word)] });
const WITHDRAWN = emitted('BondWithdrawn', [4]);

/** A mocked endpoint. `mined` null = no receipt; `tx` null = unknown hash. The default is a settle of bond 4 with its event. */
function node({ chain = 31337n, tx = {}, mined = {}, head = 111, canonical = BLOCK, callError = null, fail = null } = {}) {
  const calls = [];
  const t = tx && { hash: HASH, from: ME, to: REG, value: '0x0', gas: '0x2dc6c0', input: settle.data, chainId: q(chain), ...tx };
  const r = mined && t && {
    transactionHash: HASH, status: '0x1', blockNumber: q(100), blockHash: BLOCK, from: t.from, to: t.to, gasUsed: '0x5208', logs: [WITHDRAWN], ...mined,
  };
  return {
    calls,
    chainId: async () => {
      if (fail) throw fail;
      return chain;
    },
    async request(method, params) {
      calls.push(method);
      if (method === 'eth_getTransactionReceipt') return r;
      if (method === 'eth_getTransactionByHash') return t;
      if (method === 'eth_getBlockByNumber') return params[0] === 'latest' ? { number: q(head) } : canonical && { hash: canonical };
      if (method === 'eth_call') {
        if (callError) throw callError;
        return '0x';
      }
      throw new Error('unexpected ' + method);
    },
  };
}
const check = (clients, extra = {}) => checkTransaction({ clients, hash: HASH, registry: REG, chainId: 31337n, ...extra });

test('input parsing and the capped confirmation target', async () => {
  assert.equal(parseTxHash(' ' + HASH.toUpperCase().replace('0X', '0x') + ' '), HASH);
  assert.equal(parseTxHash('0x12'), null);
  assert.equal(parseConfirmations(''), DEFAULT_CONFIRMATIONS);
  assert.equal(parseConfirmations('100000'), MAX_CONFIRMATIONS);
  assert.equal(parseConfirmations('0'), null);
  assert.equal(parseConfirmations('1.5'), null);
  await assert.rejects(checkTransaction({ clients: [node()], hash: 'zz', registry: REG, chainId: 1n }), TxStatusError);
});

test('not found and pending, with a next step', async () => {
  const nf = await check([node({ tx: null, mined: null })]);
  assert.equal(nf.state, 'not-found');
  assert.equal(nf.final, false);
  assert.match(nf.next, /private relay/);
  const p = await check([node({ mined: null })]);
  assert.equal(p.state, 'pending');
  assert.equal(p.calls[0].name, 'settle');
  assert.equal(p.calls[0].args.bondId, '4');
  assert.deepEqual(p.meaning, []);
  const one = await check([node({ mined: null }), node({ tx: null, mined: null })]);
  assert.equal(one.state, 'pending');
  assert.match(one.notes.join(), /Only one of the two/);
});

test('succeeded: confirmations against the target, final only when reached, lower of two endpoints', async () => {
  const early = await check([node({ head: 101 })]);
  assert.deepEqual([early.state, early.confirmations, early.final], ['succeeded', '2', false]);
  const done = await check([node({ head: 111 })]);
  assert.deepEqual([done.state, done.confirmations, done.final, done.crossChecked], ['succeeded', '12', true, false]);
  assert.match(done.meaning[0], /closed/);
  const two = await check([node({ head: 130 }), node({ head: 105 })]);
  assert.deepEqual([two.confirmations, two.final, two.crossChecked], ['6', false, true]);
  assert.equal((await check([node({ head: 100 })], { confirmations: 1 })).final, true);
  assert.equal((await check([node({ head: 99, canonical: null })])).confirmations, '0');
});

test('meaning: a commit is not a falsification, a created bond is not a true claim', async () => {
  const commit = unsigned('commitChallenge', { bondId: '1', commitHash: '0x' + 'cc'.repeat(32), depositWei: '5' });
  const c = await check([node({ tx: { input: commit.data, value: '0x5' }, mined: { logs: [emitted('ChallengeCommitted', [1, ME])] } })]);
  assert.match(c.meaning[0], /NOT a falsification/);
  const create = unsigned('createBond', { input: { vault: ME, verifier: SAFE, specHash: HASH, unbondingDays: '30', commitDepositWei: '1', assets: '9' } });
  const logs = [emitted('BondCreated', [12, ME, ME]), emitted('BondMetadata', [12])];
  const b = await check([node({ tx: { input: create.data }, mined: { logs } })]);
  assert.match(b.meaning[0], /bond exists.*does not mean its claim is true/);
  assert.equal(b.bondId, '12');
  assert.equal(b.calls[0].args.assets, '9');
});

test('a reveal never reproduces the proof or salt, and warns while pending', async () => {
  const reveal = unsigned('revealAndFalsify', { bondId: '1', proof: '0x' + 'de'.repeat(9), salt: '0x' + 'ef'.repeat(32) });
  const r = await check([node({ tx: { input: reveal.data }, mined: null })]);
  assert.equal(r.calls[0].args.proofBytes, '9');
  assert.ok(!/dededede|efefefef/.test(JSON.stringify(r)));
  assert.match(r.notes.join(), /mempool/);
});

test('reverted: reason from the node, from a replay, or said to be unavailable', async () => {
  const data = encodeCall({ type: 'function', name: 'Error', inputs: [{ type: 'string' }] }, ['nope']);
  const own = await check([node({ mined: { status: '0x0', revertReason: data } })]);
  assert.equal(own.state, 'reverted');
  assert.match(own.revertReason, /nope/);
  const custom = new RpcError('revert', 'execution reverted', { data: selector({ name: 'NotYetWithdrawable', inputs: [] }) });
  const replay = await check([node({ mined: { status: '0x0' }, callError: custom })]);
  assert.equal(replay.revertReason, 'NotYetWithdrawable');
  assert.match(replay.notes.join(), /replaying/);
  assert.equal(replay.final, true);
  assert.deepEqual(replay.meaning, []);
  const none = await check([node({ mined: { status: '0x0', gasUsed: '0x2dc6c0' } })]);
  assert.equal(none.revertReason, null);
  assert.match(none.notes.join(), /not available/);
  assert.match(none.notes.join(), /out of gas/);
});

test('reorged: block no longer canonical, or a mined transaction that vanished', async () => {
  const moved = await check([node({ canonical: '0x' + 'cc'.repeat(32) })]);
  assert.deepEqual([moved.state, moved.final, moved.meaning.length], ['reorged', false, 0]);
  // no block at that height is what a lagging backend answers too: not evidence of a reorg
  const lag = await check([node({ canonical: null })]);
  assert.deepEqual([lag.state, lag.final, lag.confirmations], ['succeeded', false, '12']);
  assert.match(lag.notes.join(), /could not return block 100/);
  assert.equal((await check([node({ head: 200 }), node({ canonical: null })])).final, false);
  const first = await check([node({ head: 101 })]);
  const gone = await check([node({ mined: null })], { previous: first });
  assert.deepEqual([gone.state, gone.blockNumber], ['reorged', '100']);
  assert.equal((await check([node({ mined: null })], { previous: gone })).state, 'reorged');
});

test('endpoints disagree: state, block or calldata; never final', async () => {
  const other = unsigned('settle', { bondId: '5' }).data;
  for (const second of [
    node({ mined: null }), node({ tx: null, mined: null }), node({ mined: { status: '0x0' } }),
    node({ mined: { blockHash: '0x' + 'cc'.repeat(32) }, canonical: '0x' + 'cc'.repeat(32) }), node({ tx: { input: other } }),
    node({ canonical: '0x' + 'cc'.repeat(32) }),
  ]) {
    const r = await check([node({ head: 200 }), second]);
    assert.deepEqual([r.state, r.final, r.crossChecked], ['disagree', false, false]);
    assert.deepEqual(r.meaning, []);
    assert.equal(r.calls.length, 0);
  }
});

test('one dead endpoint is reported and never final; two dead endpoints throw; wrong chain is its own state', async () => {
  const dead = node({ fail: new RpcError('network', 'could not reach the RPC') });
  const r = await check([dead, node({ head: 200 })]);
  assert.deepEqual([r.state, r.final, r.crossChecked], ['succeeded', false, false]);
  assert.match(r.notes.join(), /Endpoint 1 could not be read/);
  await assert.rejects(check([dead, dead]), /could not reach/);
  const wrong = await check([node(), node({ chain: 1n })]);
  assert.equal(wrong.state, 'wrong-chain');
  assert.match(wrong.summary, /chain 1, expected 31337/);
});

test('malformed or mismatched RPC data fails closed', async () => {
  for (const bad of [
    { mined: { transactionHash: '0x' + '22'.repeat(32) } }, { tx: { hash: '0x' + '22'.repeat(32) } }, { mined: { status: '0x2' } },
    { mined: { to: SAFE } }, { tx: { input: '0x1' } }, { mined: { logs: 'x' } },
  ]) await assert.rejects(check([node(bad)]), (e) => e instanceof RpcError && e.kind === 'shape', JSON.stringify(bad));
});

test('other targets are not described as registry actions', async () => {
  const r = await check([node({ tx: { to: SAFE } })]);
  assert.equal(r.calls[0].name, null);
  assert.deepEqual(r.meaning, []);
  assert.match(r.notes.join(), /configured registry/);
  const approve = unsigned('approve', { token: SAFE, amount: '5' });
  const a = await check([node({ tx: { to: SAFE, input: approve.data }, mined: { logs: [emitted('Approval', [ME, REG], SAFE)] } })]);
  assert.equal(a.calls[0].name, 'approve');
  assert.match(a.meaning[0], /may now pull/);
});

const EXEC = { type: 'function', name: 'execTransaction', inputs: ['address', 'uint256', 'bytes', 'uint8', 'uint256', 'uint256', 'uint256', 'address', 'address', 'bytes'].map((type) => ({ type })) };
const ZERO = '0x' + '0'.repeat(40);
const exec = (to, data, op = 0) => encodeCall(EXEC, [to, 0n, data, BigInt(op), 0n, 0n, 0n, ZERO, ZERO, '0x']);
const safeEvent = (name) => [{ address: SAFE, topics: [topic0({ name, inputs: [{ type: 'bytes32' }, { type: 'uint256' }] })] }];
const safeNode = (input, logs) => node({ tx: { to: SAFE, input }, mined: { logs } });

test('Safe: outer success with a failed inner call is reverted; success needs the Safe event', async () => {
  const input = exec(REG, settle.data);
  const ok = await check([safeNode(input, [WITHDRAWN, ...safeEvent('ExecutionSuccess')])]);
  assert.deepEqual([ok.state, ok.via, ok.calls[0].name], ['succeeded', 'safe', 'settle']);
  assert.equal(ok.meaning.length, 1);
  const failed = await check([safeNode(input, safeEvent('ExecutionFailure'))]);
  assert.equal(failed.state, 'reverted');
  assert.match(failed.revertReason, /ExecutionFailure/);
  assert.deepEqual(failed.meaning, []);
  const silent = await check([safeNode(input, [])]);
  assert.match(silent.summary, /did not report/);
  assert.deepEqual(silent.meaning, []);
});

test('Safe MultiSend batch is unpacked; delegatecalls are never read as registry calls', () => {
  const approve = unsigned('approve', { token: ME, amount: '5' });
  const pack = (to, data) => '00' + to.slice(2) + '0'.repeat(64) + ((data.length - 2) / 2).toString(16).padStart(64, '0') + data.slice(2);
  const multi = encodeCall({ type: 'function', name: 'multiSend', inputs: [{ type: 'bytes' }] }, ['0x' + pack(ME, approve.data) + pack(REG, settle.data)]);
  const d = decodeTransaction({ to: SAFE, input: exec('0x' + '9'.repeat(40), multi, 1), value: 0n }, REG);
  assert.equal(d.via, 'safe-multisend');
  assert.deepEqual(d.calls.map((c) => c.name), ['approve', 'settle']);
  const dc = decodeTransaction({ to: SAFE, input: exec(REG, settle.data, 1), value: 0n }, REG);
  assert.equal(dc.calls[0].kind, 'delegatecall');
  assert.equal(dc.calls[0].name, null);
});

test('two endpoints: receipt logs are compared, so neither can rewrite the outcome or the bond id', async () => {
  const input = exec(REG, settle.data);
  const good = safeNode(input, [WITHDRAWN, ...safeEvent('ExecutionSuccess')]);
  const bad = safeNode(input, safeEvent('ExecutionFailure'));
  const create = unsigned('createBond', { input: { vault: ME, verifier: SAFE, specHash: HASH, unbondingDays: '30', commitDepositWei: '1', assets: '9' } });
  const made = (id) => node({ tx: { input: create.data }, mined: { logs: [emitted('BondCreated', [id, ME, ME]), emitted('BondMetadata', [id])] } });
  for (const pair of [[good, bad], [bad, good], [made(999), made(12)]]) {
    const r = await check(pair);
    assert.deepEqual([r.state, r.final, r.crossChecked, r.bondId, r.meaning.length], ['disagree', false, false, null, 0]);
  }
});

test('a transaction body returned by one endpoint only is not cross-checked and not final', async () => {
  const reveal = unsigned('revealAndFalsify', { bondId: '1', proof: '0x1234', salt: '0x' + 'ef'.repeat(32) });
  const mined = { logs: [emitted('BondFalsified', [1, ME])] };
  const r = await check([node({ tx: { input: reveal.data } }), node({ tx: null, mined: {} , head: 111 })]);
  const lone = node({ tx: { input: reveal.data }, mined });
  const bare = node({ tx: { input: reveal.data }, mined });
  const request = bare.request;
  bare.request = async (m, p) => (m === 'eth_getTransactionByHash' ? null : request(m, p));
  for (const pair of [[lone, bare], [bare, lone]]) {
    const x = await check(pair);
    assert.deepEqual([x.state, x.final, x.crossChecked, x.meaning.length], ['succeeded', false, false, 0]);
    assert.match(x.notes.join(), /not cross-checked/);
  }
  assert.equal(r.state, 'disagree');
});

test('a wrapper that reports success without the registry event is not called a registry action', async () => {
  const reveal = unsigned('revealAndFalsify', { bondId: '1', proof: '0x1234', salt: '0x' + 'ef'.repeat(32) });
  const run = (logs, data = reveal.data) => check([safeNode(exec(REG, data), [...logs, ...safeEvent('ExecutionSuccess')])]);
  const falsified = (id, hunter, from = REG) => ({ address: from, topics: [TOPIC('BondFalsified'), word(id), word(hunter)] });
  for (const logs of [[], [falsified(2, SAFE)], [falsified(1, ME)], [falsified(1, SAFE, ME)]]) {
    const r = await run(logs);
    assert.deepEqual([r.state, r.unconfirmed, r.meaning], ['succeeded', true, []]);
    assert.match(r.notes.join(), /do not treat this as a registry action/);
    assert.match(r.notes.join(), /now public/);
    assert.match(r.next, /Check the bond/);
  }
  const real = await run([falsified(1, SAFE)]);
  assert.deepEqual([real.unconfirmed, real.summary], [false, 'Succeeded, 12 of 12 confirmations.']);
  assert.match(real.meaning[0], /FALSIFIED/);
  const skim = await run([], unsigned('skimYield', { bondId: '1' }).data);
  assert.match(skim.notes.join(), /effect is unconfirmed/);
  assert.deepEqual(skim.meaning, []);
});

test('one event proves one call: two equal calls in a batch need two events', async () => {
  const topUp = unsigned('topUp', { bondId: '4', assets: '10' }).data;
  const part = '00' + REG.slice(2) + '0'.repeat(64) + ((topUp.length - 2) / 2).toString(16).padStart(64, '0') + topUp.slice(2);
  const batch = encodeCall({ name: 'multiSend', inputs: [{ type: 'bytes' }] }, ['0x' + part + part]);
  const event = () => emitted('ToppedUp', [4, SAFE]);
  const send = (logs) => check([safeNode(exec(ME, batch, 1), [...logs, ...safeEvent('ExecutionSuccess')])]);
  const one = await send([event()]);
  assert.deepEqual([one.via, one.calls.length, one.unconfirmed, one.meaning.length], ['safe-multisend', 2, true, 1]);
  assert.match(one.summary, /effect of 1 of its calls is not shown/);
  const two = await send([event(), event()]);
  assert.deepEqual([two.unconfirmed, two.meaning.length], [false, 2]);
});

/** Every registry call and the token approve: parameters, and the indexed topics of the event the contract emits for it. */
const DIRECT = {
  createBond: [{ input: { vault: SAFE, verifier: ME, specHash: HASH, unbondingDays: '30', commitDepositWei: '1', assets: '9' } }, 'BondCreated', [12, ME, SAFE]],
  approve: [{ token: SAFE, amount: '5' }, 'Approval', [ME, REG]],
  topUp: [{ bondId: '4', assets: '10' }, 'ToppedUp', [4, ME]],
  harvestYield: [{ bondId: '4' }, 'YieldHarvested', [4]],
  skimYield: [{ bondId: '4' }, 'YieldSkimmed', [4]],
  initiateUnbond: [{ bondId: '4' }, 'UnbondingStarted', [4]],
  settle: [{ bondId: '4' }, 'BondWithdrawn', [4]],
  withdrawShares: [{ vault: SAFE, to: ME, amount: '3' }, 'SharesWithdrawn', [SAFE, ME]],
  withdrawEth: [{ to: SAFE, amount: '3' }, 'EthWithdrawn', [ME]],
  sweepFees: [{ vault: SAFE }, 'SharesWithdrawn', [SAFE, '0x' + '77'.repeat(20)]],
  commitChallenge: [{ bondId: '4', commitHash: HASH, depositWei: '5' }, 'ChallengeCommitted', [4, ME]],
  resolveCommit: [{ bondId: '4', hunter: SAFE, commitHash: HASH }, 'CommitRefunded', [4, SAFE]],
  revealAndFalsify: [{ bondId: '4', proof: '0x' + 'de'.repeat(9), salt: '0x' + 'ef'.repeat(32) }, 'BondFalsified', [4, ME]],
};
const direct = (action, logs) => {
  const t = unsigned(action, DIRECT[action][0]);
  return check([node({ tx: { to: t.to.toLowerCase(), input: t.data, value: q(t.value) }, mined: { logs } })]);
};

test('a direct call is confirmed by its own event only: no log, another emitter, event or indexed argument does not count', async () => {
  assert.deepEqual(Object.keys(DIRECT).sort(), Object.keys(WRITE_ABI).sort());
  for (const [action, [, name, topics]] of Object.entries(DIRECT)) {
    const emitter = action === 'approve' ? SAFE : REG;
    const good = emitted(name, topics, emitter);
    const ok = await direct(action, [emitted('BondMetadata', [99]), good]);
    assert.deepEqual([ok.unconfirmed, ok.summary, ok.meaning.length, ok.bondId], [false, 'Succeeded, 12 of 12 confirmations.', 1, action === 'createBond' ? '12' : null], action);
    // the free topics: the new bond id, and the fee sink a sweep pays (no read of FEE_SINK is made here)
    const free = action === 'createBond' ? 0 : action === 'sweepFees' ? 1 : -1;
    const wrong = [
      [], [{ ...good, address: ME }], [{ ...good, topics: [] }], [{ ...good, topics: good.topics.slice(0, 1) }], [{ ...good, topics: [TOPIC('BondMetadata'), ...good.topics.slice(1)] }],
      ...topics.map((_, i) => i).filter((i) => i !== free).map((i) => [{ ...good, topics: good.topics.map((t, j) => (j === i + 1 ? word(0xbad) : t)) }]),
    ];
    for (const logs of wrong) {
      const r = await direct(action, logs);
      assert.deepEqual([r.state, r.final, r.unconfirmed, r.meaning, r.bondId], ['succeeded', true, true, [], null], `${action} ${JSON.stringify(logs)}`);
      assert.match(r.summary, /not shown by any event/);
      assert.ok(!/wrapper/.test(r.notes.join()), 'a direct call has no wrapper');
      assert.ok(!/dededede|efefefef/.test(JSON.stringify(r)));
    }
  }
  assert.equal((await direct('resolveCommit', [emitted('CommitForfeited', [4, SAFE])])).unconfirmed, false);
});

test('an unconfirmed direct call says what is missing; a silent skim is not called a failure', async () => {
  const reveal = await direct('revealAndFalsify', []);
  assert.match(reveal.notes.join(), /registry .* emitted nothing matching revealAndFalsify.*do not treat this as a registry action/i);
  assert.match(reveal.notes.join(), /now public/);
  assert.ok(!/FALSIFIED/.test(JSON.stringify(reveal)));
  assert.match(reveal.next, /Check the bond/);
  assert.match((await direct('approve', [])).notes.join(), /token emitted no matching Approval.*do not treat this as an allowance/);
  const skim = await direct('skimYield', []);
  assert.match(skim.notes.join(), /successful skim can be silent.*effect is unconfirmed/);
  assert.ok(!/do not treat/.test(skim.notes.join()));
});

const artifact = (path) => new URL(`../../out/${path}`, import.meta.url);
const REGISTRY_JSON = artifact('PopperRegistry.sol/PopperRegistry.json');
const TOKEN_JSON = artifact('IERC20.sol/IERC20.json');
test('the topics asked for are the indexed arguments of the compiled events', { skip: !(existsSync(REGISTRY_JSON) && existsSync(TOKEN_JSON)) && !process.env.CI_REQUIRE_BUILD && 'run forge build first' }, () => {
  const abi = [REGISTRY_JSON, TOKEN_JSON].flatMap((f) => JSON.parse(readFileSync(f, 'utf8')).abi).filter((i) => i.type === 'event');
  for (const [action, [, name, topics]] of Object.entries(DIRECT)) {
    const e = abi.find((x) => x.name === name);
    assert.equal(topic0(e), TOPIC(name), action);
    assert.equal(e.inputs.filter((i) => i.indexed).length, topics.length, `${action}: ${name} has another number of indexed arguments`);
  }
});

test('a mined reveal that did not succeed says the proof and salt are public', async () => {
  const reveal = unsigned('revealAndFalsify', { bondId: '1', proof: '0x1234', salt: '0x' + 'ef'.repeat(32) });
  const reverted = await check([node({ tx: { input: reveal.data }, mined: { status: '0x0' } })]);
  assert.match(reverted.notes.join(), /now public.*reveal again immediately/);
  const moved = await check([node({ tx: { input: reveal.data }, canonical: '0x' + 'cc'.repeat(32) })]);
  assert.match(moved.notes.join(), /now public/);
  const first = await check([node({ tx: { input: reveal.data } })]);
  const gone = await check([node({ tx: null, mined: null })], { previous: first });
  assert.match(gone.notes.join(), /now public/);
  assert.ok(!/now public/.test((await check([node({ mined: { status: '0x0' } })])).notes.join()));
});

test('the mined block is remembered through a disagreement', async () => {
  const first = await check([node(), node()]);
  const split = await check([node(), node({ mined: null })], { previous: first });
  assert.equal(split.state, 'disagree');
  const gone = () => node({ tx: null, mined: null });
  const r = await check([gone(), gone()], { previous: split });
  assert.deepEqual([r.state, r.blockNumber], ['reorged', '100']);
});

test('an undecodable call claims nothing; createBond shows the claim parameters, reference and minimum shares', async () => {
  const r = await check([node({ tx: { to: SAFE, input: '0x095ea7b3' } })]);
  assert.deepEqual([r.calls[0].name, r.meaning], [null, []]);
  const create = unsigned('createBond', {
    input: { vault: ME, verifier: SAFE, specHash: HASH, unbondingDays: '30', commitDepositWei: '1', assets: '9', claimParams: '0xdeadbeef', metadataRef: 'ipfs://z', minSharesOut: '7' },
  });
  const a = (await check([node({ tx: { input: create.data } })])).calls[0].args;
  assert.deepEqual([a.claimParams, a.claimParamsBytes, a.metadataRef, a.minShares], ['0xdeadbeef', '4', 'ipfs://z', '7']);
  const long = unsigned('createBond', { input: { vault: ME, verifier: SAFE, specHash: HASH, unbondingDays: '30', commitDepositWei: '1', assets: '9', claimParams: '0x' + 'ab'.repeat(200) } });
  const b = decodeTransaction({ to: REG, input: long.data, value: 0n }, REG).calls[0].args;
  assert.deepEqual([b.claimParamsBytes, b.claimParams.endsWith('(truncated)')], ['200', true]);
});

/* ------------------------------------------------------------------ what was not read is never reported as good */

/** The same endpoint, but it does not return the transaction itself. */
const withoutBody = (n) => ({ ...n, request: async (m, p) => (m === 'eth_getTransactionByHash' ? null : n.request(m, p)) });
const oneAndTwo = (make) => [[make()], [make(), make()]];

test('a mined transaction whose body no endpoint returned is unconfirmed, and nothing is said to be done', async () => {
  for (const clients of oneAndTwo(() => withoutBody(node()))) {
    const r = await check(clients);
    assert.deepEqual([r.state, r.final, r.unconfirmed, r.unconfirmedReason, r.via, r.calls, r.meaning, r.bondId], ['succeeded', true, true, 'transaction-not-returned', null, [], [], null]);
    assert.match(r.summary, /status success, 12 of 12 confirmations, but .*what it did could not be read/);
    assert.match(r.next, /Do not rely on it: try another RPC endpoint, or check the bond itself/);
    assert.ok(!/Nothing else to do|ExecutionFailure/.test(JSON.stringify(r)));
  }
  const early = await check([withoutBody(node({ head: 101 }))]);
  assert.deepEqual([early.final, early.unconfirmed], [false, true]);
  assert.match(early.next, /Wait for more confirmations/);
  const reverted = await check([withoutBody(node({ mined: { status: '0x0' } }))]);
  assert.deepEqual([reverted.state, reverted.unconfirmed, reverted.unconfirmedReason], ['reverted', false, null]);
});

test('without the body, a Safe ExecutionFailure counts only when the target of the receipt emitted it', async () => {
  const run = (logs) => oneAndTwo(() => withoutBody(node({ tx: { to: SAFE }, mined: { logs } })));
  for (const clients of run(safeEvent('ExecutionFailure'))) {
    const r = await check(clients);
    assert.deepEqual([r.state, r.final, r.unconfirmed], ['succeeded', true, true]);
    assert.match(r.summary, /emitted ExecutionFailure: if it is a Safe, the call inside failed/);
  }
  for (const logs of [safeEvent('ExecutionSuccess'), [{ ...safeEvent('ExecutionFailure')[0], address: ME }], [{ address: SAFE, topics: [] }]]) {
    for (const clients of run(logs)) {
      const r = await check(clients);
      assert.equal(r.unconfirmed, true);
      assert.ok(!/ExecutionFailure/.test(JSON.stringify(r)));
    }
  }
});

test('a reveal seen before whose body is gone now still says that the proof is public', async () => {
  const reveal = unsigned('revealAndFalsify', { bondId: '1', proof: '0x1234', salt: '0x' + 'ef'.repeat(32) });
  const full = node({ tx: { input: reveal.data }, mined: { logs: [emitted('BondFalsified', [1, ME])] } });
  const later = await check([withoutBody(full)], { previous: await check([full]) });
  assert.equal(later.unconfirmed, true);
  assert.match(later.notes.join(), /now public/);
});

test('a transaction the endpoint reports for another chain contradicts the configured chain: unconfirmed, no meaning', async () => {
  const wrong = (over = {}) => node({ tx: { chainId: '0x1' }, ...over });
  for (const clients of [...oneAndTwo(wrong), [node(), wrong()], [wrong(), node()]]) {
    const r = await check(clients);
    assert.deepEqual([r.state, r.final, r.unconfirmed, r.unconfirmedReason, r.meaning, r.bondId], ['succeeded', true, true, 'chain-mismatch', [], null]);
    assert.equal(r.calls[0].name, 'settle');
    assert.match(r.summary, /contradicts the configured chain/);
    assert.match(r.notes.join(), /reports this transaction for chain 1, not 31337/);
    assert.match(r.next, /another RPC endpoint.*chain id/);
    assert.ok(!/Nothing else to do/.test(r.next));
  }
  const create = unsigned('createBond', { input: { vault: ME, verifier: SAFE, specHash: HASH, unbondingDays: '30', commitDepositWei: '1', assets: '9' } });
  const made = await check([node({ tx: { input: create.data, chainId: '0x1' }, mined: { logs: [emitted('BondCreated', [12, ME, ME])] } })]);
  assert.deepEqual([made.unconfirmed, made.bondId], [true, null]);
  // waiting does not cure it, and neither does fixing a revert
  for (const over of [{ mined: null }, { head: 101 }, { mined: { status: '0x0' } }]) {
    const r = await check([wrong(over)]);
    assert.equal(r.unconfirmed, true);
    assert.match(r.summary, /contradicts the configured chain/);
    assert.match(r.next, /Do not rely on this answer/);
  }
  // a transaction without a chain id (before EIP-155) contradicts nothing
  assert.equal((await check([node({ tx: { chainId: null } })])).unconfirmed, false);
});

test('a call this client does not recognise: the advice sends nobody to a bond, and `unconfirmed` stays as it was', async () => {
  const cases = [{ input: '0x12345678' }, { input: '0x' }, { to: SAFE }, { to: SAFE, input: '0x095ea7b3' }, { to: null, input: '0x6000' }];
  for (const tx of cases) {
    for (const clients of oneAndTwo(() => node({ tx, mined: { logs: [] } }))) {
      const r = await check(clients);
      assert.deepEqual([r.state, r.final, r.unconfirmed, r.unconfirmedReason, r.summary], ['succeeded', true, false, null, 'Succeeded, 12 of 12 confirmations.'], JSON.stringify(tx));
      assert.match(r.notes.join(), /Do not read its status as anything about a bond/);
      assert.match(r.next, /not recognise.*only that it did not revert.*says nothing about a bond/);
      assert.ok(!/Nothing else to do|Reload the bond/.test(r.next));
    }
  }
  const created = await check([node({ tx: { to: null, input: '0x6000' }, mined: { logs: [] } })]);
  assert.match(created.next, /Check the contract it created/);
  assert.ok(!/sent to/.test(created.next), 'a contract creation was not sent to any contract');
  assert.equal((await check([node()])).next, 'Nothing else to do for this transaction. Reload the bond to see its current state.');
});

test('a batch with one unrecognised call beside a confirmed one does not say that nothing is left', async () => {
  const pack = (to, data) => '00' + to.slice(2) + '0'.repeat(64) + ((data.length - 2) / 2).toString(16).padStart(64, '0') + data.slice(2);
  const batch = encodeCall({ name: 'multiSend', inputs: [{ type: 'bytes' }] }, ['0x' + pack(REG, settle.data) + pack(ME, '0x12345678')]);
  const r = await check([safeNode(exec(ME, batch, 1), [WITHDRAWN, ...safeEvent('ExecutionSuccess')])]);
  assert.deepEqual([r.calls.length, r.unconfirmed, r.meaning.length], [2, false, 1]);
  assert.match(r.next, /does not recognise 1 of its calls: check the contract/);
});

test('unconfirmedReason names why: no event, or a silent Safe', async () => {
  assert.equal((await direct('settle', [])).unconfirmedReason, 'no-event');
  assert.equal((await check([safeNode(exec(REG, settle.data), [])])).unconfirmedReason, 'safe-silent');
  assert.equal((await check([node({ mined: null })])).unconfirmedReason, null);
});
