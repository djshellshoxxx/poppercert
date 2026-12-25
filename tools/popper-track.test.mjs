// popper-track.test.mjs - every state path of `popper-track wait` over a scripted fake node, with an injected clock and sleep:
// reorganisation between polls, timeouts, disagreement, wrong chain, unreadable RPC, usage errors.
// Run: node --test tools/popper-track.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, stateOf, verdict, USAGE, SCHEMA } from './popper-track.mjs';
import { buildUnsignedTx } from '../client/js/tx-export.js';
import { RpcError } from '../client/js/rpc.js';
import { topic0, encodeCall } from '../client/js/abi.js';
import { EFFECT_EVENTS, EXTENSION_EVENTS, DEFAULT_CONFIRMATIONS } from '../client/js/tx-status.js';
import { extFunction, HUNT_ESCROW_ABI } from '../client/js/ext-tx-export.js';
import { HUNT_POOL_ABI } from '../client/js/extensions-abi.js';

const CLI = fileURLToPath(new URL('./popper-track.mjs', import.meta.url));
const REG = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
const ME = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const SAFE = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc';
const HASH = '0x' + '11'.repeat(32);
const BLOCK = '0x' + 'bb'.repeat(32);
const q = (n) => '0x' + BigInt(n).toString(16);
const unsigned = (action, params) => buildUnsignedTx({ action, chainId: 31337n, registry: REG, params });
const settle = unsigned('settle', { bondId: '4' });
const READS = new Set(['eth_chainId', 'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getBlockByNumber', 'eth_call']);

const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const log = (name, topics, address = REG) => ({ address, topics: [topic0(EFFECT_EVENTS[name]), ...topics.map(word)] });
/** What the registry emits when bond 4 is settled. */
const WITHDRAWN = log('BondWithdrawn', [4]);

const receipt = (over = {}) => ({ transactionHash: HASH, status: '0x1', blockNumber: q(100), blockHash: BLOCK, from: ME, to: REG, gasUsed: '0x5208', logs: [WITHDRAWN], ...over });
const transaction = (over = {}) => ({ hash: HASH, from: ME, to: REG, value: '0x0', gas: '0x2dc6c0', input: settle.data, chainId: q(31337), ...over });

// One step = what the node says during one poll.
const NOT_FOUND = {};
const PENDING = { tx: transaction() };
const mined = (head, over = {}, canonical = BLOCK) => ({ tx: transaction(), receipt: receipt(over), head, canonical });
const DOWN = { fail: new RpcError('network', 'could not reach the RPC (network error)') };

/** A node that moves one step each time the tool sleeps; the last step repeats. */
function rig(scripts, { chain = 31337n } = {}) {
  const t = { poll: 0, ms: 0, sleeps: [], methods: [] };
  const clients = scripts.map((steps) => {
    const step = () => steps[Math.min(t.poll, steps.length - 1)];
    return {
      chainId: async () => {
        t.methods.push('eth_chainId');
        if (step().fail) throw step().fail;
        return step().chain ?? chain;
      },
      async request(method, params) {
        t.methods.push(method);
        const s = step();
        if (method === 'eth_getTransactionReceipt') return s.receipt ?? null;
        if (method === 'eth_getTransactionByHash') return s.tx ?? null;
        if (method === 'eth_getBlockByNumber') return params[0] === 'latest' ? { number: q(s.head) } : s.canonical && { hash: s.canonical };
        if (method === 'eth_call') return '0x';
        throw new Error('unexpected ' + method);
      },
    };
  });
  return { t, clients };
}

async function run(scripts, extra = [], opts = {}) {
  const { t, clients } = rig(scripts, opts);
  const out = [];
  const err = [];
  let i = 0;
  const args = ['wait', HASH, '--registry', REG, '--rpc', 'http://127.0.0.1:1', ...(scripts.length === 2 ? ['--rpc2', 'http://localhost:2'] : []),
    ...(opts.noChain ? [] : ['--chain', '31337']), '--poll-ms', '1000', '--timeout-s', '10', ...extra];
  const code = await main(args, {
    writeOut: (l) => out.push(l),
    writeErr: (l) => err.push(l),
    mkClient: () => clients[i++],
    now: () => t.ms,
    sleep: async (ms) => {
      t.sleeps.push(ms);
      t.ms += ms;
      t.poll++;
    },
  });
  assert.ok(t.methods.every((m) => READS.has(m)), 'only read methods are ever sent');
  return { code, out, err, text: out.join('\n'), t };
}
const json = async (scripts, extra = [], opts = {}) => {
  const r = await run(scripts, [...extra, '--json'], opts);
  const lines = r.out.map((l) => JSON.parse(l));
  return { ...r, lines, states: lines.filter((l) => l.event === 'state').map((l) => l.state), last: lines.at(-1) };
};

test('pending, mined, final: each change printed once, exit 0 only at the end', async () => {
  const r = await json([[NOT_FOUND, PENDING, PENDING, mined(100), mined(101), mined(105), mined(111)]]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.states, ['not-found', 'pending', 'mined', 'final']);
  assert.deepEqual([r.last.event, r.last.ok, r.last.exit, r.last.state, r.last.timedOut, r.last.chainFrom], ['result', true, 0, 'final', false, 'flag']);
  assert.equal(r.last.status.confirmations, String(DEFAULT_CONFIRMATIONS));
  assert.ok(r.lines.every((l) => l.schema === SCHEMA));
  assert.equal(r.t.sleeps.length, 6);
});

test('human output names the states, the decoded call and what it means', async () => {
  const r = await run([[PENDING, mined(111)]]);
  assert.equal(r.code, 0);
  assert.match(r.text, /^PENDING: /);
  assert.match(r.text, /FINAL: Succeeded, 12 of 12 confirmations\./);
  assert.match(r.text, /call: settle .*bondId=4/);
  assert.match(r.text, /does not prove the claim was true/);
  assert.match(r.text, /RESULT: succeeded and final \(exit 0\)$/);
});

test('reverted and final exits 1, with the reason; a reverted reveal carries the proof-exposure note and the pointer', async () => {
  const data = encodeCall({ type: 'function', name: 'Error', inputs: [{ type: 'string' }] }, ['nope']);
  const reveal = unsigned('revealAndFalsify', { bondId: '1', proof: '0x' + 'de'.repeat(9), salt: '0x' + 'ef'.repeat(32) });
  const step = { ...mined(111, { status: '0x0', revertReason: data }), tx: transaction({ input: reveal.data }) };
  const r = await run([[step]]);
  assert.equal(r.code, 1);
  assert.match(r.text, /REVERTED: Reverted/);
  assert.match(r.text, /reason: .*nope/);
  assert.match(r.text, /proof and salt in this transaction are now public/);
  assert.match(r.text, /popper-cli\.mjs hunter reveal/);
  assert.match(r.text, /RESULT: reverted \(exit 1\)$/);
  assert.ok(!/dededede|efefefef/.test(r.text));
  const j = await json([[step]]);
  assert.ok(!/dededede|efefefef/.test(j.out.join()));
});

test('reorganised out between polls: reported, never a pass', async () => {
  const r = await json([[mined(101), PENDING]]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.states, ['mined', 'reorged']);
  assert.match(r.last.reason, /timed out: reorganised out/);
  assert.equal(r.last.status.blockNumber, '100');
  const gone = await json([[mined(101), NOT_FOUND]]);
  assert.deepEqual([gone.code, gone.states], [1, ['mined', 'reorged']]);
  const moved = await json([[mined(101), mined(101, {}, '0x' + 'cc'.repeat(32))]]);
  assert.deepEqual([moved.code, moved.states.at(-1)], [1, 'reorged']);
});

test('reorganised out, then mined again in another block: followed to final', async () => {
  const other = '0x' + 'dd'.repeat(32);
  const r = await json([[mined(101), PENDING, mined(102, { blockNumber: q(102), blockHash: other }, other), mined(113, { blockNumber: q(102), blockHash: other }, other)]]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.states, ['mined', 'reorged', 'mined', 'final']);
});

test('timeouts: not found, pending and too few confirmations all exit 1', async () => {
  for (const [steps, state, reason] of [[[NOT_FOUND], 'not-found', 'not found'], [[PENDING], 'pending', 'still pending'], [[mined(101)], 'mined', 'not yet final']]) {
    const r = await json([steps]);
    assert.equal(r.code, 1);
    assert.deepEqual([r.last.state, r.last.timedOut, r.last.ok], [state, true, false]);
    assert.match(r.last.reason, new RegExp(reason));
    assert.equal(r.t.ms, 10_000);
  }
  const text = await run([[PENDING]]);
  assert.match(text.text, /Nothing was resent, sped up or signed/);
  // the last sleep is cut to what is left
  const t = { ms: 0, sleeps: [] };
  const { clients } = rig([[PENDING]]);
  const code = await main(['wait', HASH, '--registry', REG, '--chain', '31337', '--rpc', 'http://127.0.0.1:1', '--timeout-s', '10', '--poll-ms', '4000'], {
    writeOut: () => {}, writeErr: () => {}, mkClient: () => clients[0], now: () => t.ms, sleep: async (ms) => { t.sleeps.push(ms); t.ms += ms; },
  });
  assert.deepEqual([code, t.sleeps], [1, [4000, 4000, 2000]]);
});

test('two endpoints: both needed for final; a lasting disagreement exits 1, a passing one does not', async () => {
  const ok = await json([[mined(111)], [mined(111)]]);
  assert.deepEqual([ok.code, ok.last.status.crossChecked], [0, true]);
  const bad = await json([[mined(111)], [mined(111, { status: '0x0' })]]);
  assert.deepEqual([bad.code, bad.last.state, bad.states], [1, 'disagree', ['disagree']]);
  assert.match(bad.last.reason, /disagree/);
  const lag = await json([[mined(111)], [PENDING, mined(111)]]);
  assert.deepEqual([lag.code, lag.states], [0, ['disagree', 'final']]);
  const half = await json([[mined(111)], [DOWN]]);
  assert.deepEqual([half.code, half.last.state, half.last.status.final], [1, 'mined', false]);
});

test('wrong chain stops at once with exit 1', async () => {
  const r = await json([[mined(111)]], [], { chain: 1n });
  assert.deepEqual([r.code, r.last.state, r.last.timedOut, r.t.sleeps.length], [1, 'wrong-chain', false, 0]);
});

test('unreadable RPC is not checked, never a pass; it recovers if the endpoint does', async () => {
  const dead = await json([[DOWN]]);
  assert.deepEqual([dead.code, dead.last.state, dead.states], [1, 'not-checked', ['not-checked']]);
  assert.match(dead.last.reason, /could not reach/);
  const back = await json([[DOWN, mined(111)]]);
  assert.deepEqual([back.code, back.states], [0, ['not-checked', 'final']]);
  // it was seen final-less and then the node died: the earlier answer does not count
  const lost = await json([[mined(101), DOWN]]);
  assert.deepEqual([lost.code, lost.last.state], [1, 'not-checked']);
  const junk = await json([[mined(111, { status: '0x2' })]]);
  assert.deepEqual([junk.code, junk.last.state], [1, 'not-checked']);
});

test('without --chain the id comes from the RPC, with a warning; two different ids are an error', async () => {
  const r = await json([[mined(111)]], [], { noChain: true });
  assert.equal(r.code, 0);
  assert.equal(r.last.chainFrom, 'rpc');
  assert.match(r.err.join(), /no --chain/);
  const split = await json([[mined(111)], [{ ...mined(111), chain: 1n }]], [], { noChain: true });
  assert.equal(split.code, 1);
  assert.match(split.last.reason, /different chain ids/);
});

test('a Safe success that no event backs is final but exits 1', async () => {
  const EXEC = { type: 'function', name: 'execTransaction', inputs: ['address', 'uint256', 'bytes', 'uint8', 'uint256', 'uint256', 'uint256', 'address', 'address', 'bytes'].map((type) => ({ type })) };
  const zero = '0x' + '0'.repeat(40);
  const input = encodeCall(EXEC, [REG, 0n, settle.data, 0n, 0n, 0n, 0n, zero, zero, '0x']);
  const event = (name) => ({ address: SAFE, topics: [topic0({ name, inputs: [{ type: 'bytes32' }, { type: 'uint256' }] })] });
  const safe = (logs) => ({ ...mined(111, { to: SAFE, logs }), tx: transaction({ to: SAFE, input }) });
  const silent = await json([[safe([])]]);
  assert.deepEqual([silent.code, silent.last.state], [1, 'final']);
  assert.match(silent.last.reason, /not confirmed by any event/);
  const failed = await json([[safe([event('ExecutionFailure')])]]);
  assert.deepEqual([failed.code, failed.last.state], [1, 'reverted']);
  assert.equal((await run([[safe([WITHDRAWN, event('ExecutionSuccess')])]])).code, 0);
});

test('a direct call whose event is missing is final but exits 1, and claims nothing', async () => {
  const cases = [
    ['settle', { bondId: '4' }, [WITHDRAWN]],
    ['commitChallenge', { bondId: '4', commitHash: HASH, depositWei: '5' }, [log('ChallengeCommitted', [4, ME])]],
    ['revealAndFalsify', { bondId: '4', proof: '0x' + 'de'.repeat(9), salt: '0x' + 'ef'.repeat(32) }, [log('BondFalsified', [4, ME])]],
    ['approve', { token: SAFE, amount: '5' }, [log('Approval', [ME, REG], SAFE)]],
    ['skimYield', { bondId: '4' }, [log('YieldSkimmed', [4])]],
  ];
  for (const [action, params, logs] of cases) {
    const t = unsigned(action, params);
    const step = (l) => ({ ...mined(111, { to: t.to.toLowerCase(), logs: l }), tx: transaction({ to: t.to.toLowerCase(), input: t.data, value: q(t.value) }) });
    const ok = await json([[step(logs)]]);
    assert.deepEqual([ok.code, ok.last.reason, ok.last.status.meaning.length], [0, 'succeeded and final', 1], action);
    const elsewhere = logs.map((l) => ({ ...l, topics: [l.topics[0], word(5), ...l.topics.slice(2)] }));
    for (const l of [[], elsewhere, logs.map((x) => ({ ...x, address: ME }))]) {
      const r = await json([[step(l)]]);
      assert.deepEqual([r.code, r.last.ok, r.last.state, r.last.timedOut, r.last.status.meaning], [1, false, 'final', false, []], action);
      assert.match(r.last.reason, /not confirmed by any event/);
      const { text } = await run([[step(l)]]);
      assert.ok(!/FALSIFIED|commitment was posted|bond is closed|may now pull|dededede|efefefef/.test(text), text);
      assert.match(text, /RESULT: mined and final, but what it did is not confirmed by any event \(exit 1\)$/);
    }
  }
});

test('stateOf and verdict: 0 for exactly one combination', () => {
  const states = ['not-found', 'pending', 'succeeded', 'reverted', 'reorged', 'disagree', 'wrong-chain', 'something-new'];
  for (const state of states) {
    for (const final of [true, false]) {
      for (const unconfirmed of [true, false]) {
        const r = { state, final, unconfirmed };
        assert.equal(verdict(r).exit, state === 'succeeded' && final && !unconfirmed ? 0 : 1, JSON.stringify(r));
      }
    }
  }
  assert.equal(stateOf({ state: 'succeeded', final: false }), 'mined');
  assert.equal(stateOf({ state: 'reverted', final: true }), 'reverted');
});

test('usage errors exit 2 and never echo an argument value', async () => {
  const secret = '0x' + 'ab'.repeat(32);
  const base = ['wait', HASH, '--registry', REG, '--rpc', 'http://127.0.0.1:1'];
  const cases = [
    [], ['status', HASH], ['wait'], ['wait', 'zz', '--registry', REG, '--rpc', 'http://127.0.0.1:1'], [...base, 'extra'],
    ['wait', HASH, '--rpc', 'http://127.0.0.1:1'], ['wait', HASH, '--registry', REG], [...base, '--private-key', secret],
    [...base, '--private-key=' + secret], [...base, '--rpc', 'http://127.0.0.1:3'], ['wait', HASH, '--registry', REG, '--rpc', 'https://example.com/a', '--rpc2', 'https://example.com/b'],
    [...base, '--rpc2', ''], [...base, '--chain', '0'], [...base, '--chain', secret + 'x'], [...base, '--timeout-s', '0'],
    [...base, '--timeout-s', '86401'], [...base, '--timeout-s', '1.5'], [...base, '--poll-ms', '99'], [...base, '--poll-ms', secret],
    ['wait', HASH, '--registry', REG, '--rpc', 'http://user:hunter2@example.com'],
  ];
  for (const argv of cases) {
    const out = [];
    const err = [];
    const code = await main([...argv, '--json'], { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), mkClient: () => assert.fail('no network on a usage error') });
    assert.equal(code, 2, argv.join(' '));
    const e = JSON.parse(out[0]);
    assert.equal(e.ok, false);
    assert.ok(!(out.join() + err.join()).includes('abababab') && !(out.join() + err.join()).includes('hunter2'));
  }
});

test('--help from the real process says what it will not do and ends with the audit note', () => {
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, USAGE + '\n');
  assert.match(r.stdout, /never resends, speeds up, cancels or signs/);
  assert.ok(r.stdout.trimEnd().endsWith('In no audit wave: needs an owner decision before real use.'));
  assert.equal(spawnSync(process.execPath, [CLI, 'wait'], { encoding: 'utf8' }).status, 2);
});

test('run through a symlinked path it still runs: never a silent exit 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-track-'));
  try {
    symlinkSync(CLI, join(dir, 'popper-track.mjs'));
    symlinkSync(dirname(CLI), join(dir, 'tools'));
    for (const path of [join(dir, 'popper-track.mjs'), join(dir, 'tools', 'popper-track.mjs')]) {
      const r = spawnSync(process.execPath, [path, 'wait'], { encoding: 'utf8' });
      assert.equal(r.status, 2, path);
      assert.match(r.stderr, /transaction hash/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a final success without the transaction itself is not a pass: a failed Safe call could hide behind it', async () => {
  const failure = { address: SAFE, topics: [topic0({ name: 'ExecutionFailure', inputs: [{ type: 'bytes32' }, { type: 'uint256' }] })] };
  const bare = { receipt: receipt({ to: SAFE, logs: [failure] }), head: 111, canonical: BLOCK };
  const r = await json([[bare]]);
  assert.deepEqual([r.code, r.last.state, r.last.timedOut, r.t.ms], [1, 'final', true, 10_000]);
  assert.match(r.last.reason, /did not return the transaction/);
  const text = (await run([[bare]])).text;
  assert.match(text, /next: Do not rely on it/);
  assert.doesNotMatch(text, /Nothing else to do/);
  // it keeps looking, and judges the transaction once the endpoint returns it
  const later = await json([[{ ...bare, receipt: receipt() }, mined(111)]]);
  assert.deepEqual([later.code, later.lines.filter((l) => l.event === 'state').length, later.last.status.calls[0].name], [0, 2, 'settle']);
});

test('a transaction the endpoint reports for another chain is final but exits 1, with one endpoint and with two', async () => {
  const other = { ...mined(111), tx: transaction({ chainId: '0x1' }) };
  for (const scripts of [[[other]], [[other], [other]], [[mined(111)], [other]]]) {
    const r = await json(scripts);
    assert.deepEqual([r.code, r.last.state, r.last.timedOut, r.last.status.unconfirmedReason, r.last.status.meaning], [1, 'final', false, 'chain-mismatch', []]);
    assert.match(r.last.reason, /reports the transaction for another chain/);
  }
  assert.match((await run([[other]])).text, /next: Do not rely on this answer/);
});

test('a call this client does not recognise keeps exit 0 on its status alone (open owner decision), and 1 when it reverted', async () => {
  const cases = [
    { input: '0x12345678' }, { input: '0x' }, { to: SAFE }, { to: SAFE, input: '0x095ea7b3' },
    { to: SAFE, input: unsigned('approve', { token: SAFE, amount: '5' }).data.replace(REG.slice(2), ME.slice(2)) }, // an approve for another spender
  ];
  for (const over of cases) {
    const step = (mine = {}) => ({ ...mined(111, { to: over.to ?? REG, logs: [], ...mine }), tx: transaction(over) });
    for (const scripts of [[[step()]], [[step()], [step()]]]) {
      const r = await json(scripts);
      assert.deepEqual([r.code, r.last.ok, r.last.state, r.last.reason, r.last.status.unconfirmed], [0, true, 'final', 'succeeded and final', false], JSON.stringify(over));
      assert.equal(r.last.status.calls[0].name, null);
      assert.match(r.last.status.next, /says nothing about a bond/);
    }
    assert.equal((await json([[step({ status: '0x0' })]])).code, 1);
  }
});

test('a pool call exits 0 only with its event from the called address; an escrow call has no event and keeps exit 0', async () => {
  const pledge = encodeCall(extFunction(HUNT_POOL_ABI, 'pledge'), [5n]);
  const pledged = (address) => ({ address, topics: [topic0(EXTENSION_EVENTS.HuntPool.Pledged), word(ME)] });
  const step = (input, logs) => ({ ...mined(111, { to: SAFE, logs }), tx: transaction({ to: SAFE, input }) });
  for (const [logs, exit] of [[[pledged(SAFE)], 0], [[], 1], [[pledged(REG)], 1]]) {
    for (const scripts of [[[step(pledge, logs)]], [[step(pledge, logs)], [step(pledge, logs)]]]) {
      const r = await json(scripts);
      assert.deepEqual([r.code, r.last.state, r.last.timedOut, r.last.status.calls[0].name], [exit, 'final', false, 'HuntPool.pledge']);
      if (exit) assert.match(r.last.reason, /not confirmed by any event/);
    }
  }
  // the help must not let "that event" read as the event an escrow call does not have
  const at = (re) => USAGE.split('\n').findIndex((l) => re.test(l));
  assert.equal(at(/^Without that event the result is final but unconfirmed, and exits 1/), at(/^So does a HuntPool or CoUnderwritingPool call/) + 1);
  assert.ok(at(/^An escrow call emits no event/) > at(/^So does a success whose transaction/));
  const escrow = await run([[step(encodeCall(extFunction(HUNT_ESCROW_ABI, 'withdrawEth'), [ME, 1n]), [])]]);
  assert.equal(escrow.code, 0);
  assert.match(escrow.text, /there is no event to check/);
});

test('moved to another block between two looks: the reorganisation is said out loud', async () => {
  const other = '0x' + 'dd'.repeat(32);
  const r = await run([[mined(101), mined(103, { blockNumber: q(102), blockHash: other }, other), mined(113, { blockNumber: q(102), blockHash: other }, other)]]);
  assert.equal(r.code, 0);
  assert.equal(r.text.match(/Reorganised: it was in block 100 before and is now in block 102/g).length, 1);
});

test('a timeout on a mined transaction does not say it may still be mined', async () => {
  for (const steps of [[mined(101)], [mined(101), DOWN]]) {
    const r = await run([steps]);
    assert.equal(r.code, 1);
    assert.match(r.text, /Nothing was resent, sped up or signed/);
    assert.doesNotMatch(r.text, /may still be mined/);
  }
  assert.match((await run([[PENDING]])).text, /may still be mined later/);
});

test('an aborted signal stops the polling at once, without another line and without a pass', async () => {
  const stop = new AbortController();
  const { t, clients } = rig([[PENDING, mined(111)]]);
  const out = [];
  const code = await main(['wait', HASH, '--registry', REG, '--chain', '31337', '--rpc', 'http://127.0.0.1:1', '--json'], {
    writeOut: (l) => out.push(l), writeErr: () => {}, mkClient: () => clients[0], now: () => t.ms, signal: stop.signal,
    sleep: async () => { t.poll++; stop.abort(); },
  });
  assert.deepEqual([code, out.length, JSON.parse(out[0]).state], [1, 1, 'pending']);
});

/** The real program against a fake node over HTTP. Its stdout is closed after the first line; then the node moves on to `next`. */
async function closedAfterFirstLine(next) {
  let step = PENDING;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      const { id, method, params } = JSON.parse(body);
      const block = params[0] === 'latest' ? { number: q(step.head) } : { hash: BLOCK };
      const result = { eth_chainId: q(31337), eth_getTransactionReceipt: step.receipt ?? null, eth_getTransactionByHash: step.tx, eth_getBlockByNumber: block }[method];
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, [CLI, 'wait', HASH, '--registry', REG, '--chain', '31337', '--rpc', `http://127.0.0.1:${server.address().port}`,
    '--poll-ms', '100', '--timeout-s', '60', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const closed = new Promise((r) => child.on('close', (code, signal) => r({ code, signal, stderr })));
    const first = await new Promise((r, no) => {
      child.stdout.once('data', (d) => r(String(d)));
      child.once('exit', () => no(new Error('ended before the first line: ' + stderr)));
    });
    assert.equal(JSON.parse(first.split('\n')[0]).state, 'pending');
    child.stdout.destroy();
    step = next; // the next poll has something to print, into a pipe nobody reads
    const started = performance.now();
    const end = await closed;
    assert.ok(performance.now() - started < 30_000, 'the polling stopped long before its own timeout');
    return end;
  } finally {
    child.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
  }
}

test('the reader closes the output after the first line: no EPIPE text, the polling ends, and never a pass without an answer', async () => {
  // not final yet: nothing was established, so not 0
  assert.deepEqual(await closedAfterFirstLine(mined(101)), { code: 1, signal: null, stderr: '' });
  // the poll that meets the closed pipe is also the one that settles it: the tool keeps its own answer
  assert.deepEqual(await closedAfterFirstLine(mined(111)), { code: 0, signal: null, stderr: '' });
  assert.deepEqual(await closedAfterFirstLine(mined(111, { logs: [] })), { code: 1, signal: null, stderr: '' });
});
