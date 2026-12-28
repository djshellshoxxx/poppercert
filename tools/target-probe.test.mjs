// target-probe.test.mjs - mocked-RPC and live Anvil tests for tools/target-probe.mjs.
// Run: node --test tools/target-probe.test.mjs (needs `forge build` output in out/ and `anvil` on PATH). Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runProbe, formatReport, parseCli, staticcallProbe, headroomLimit, PRECOMPILE_CASES, OPERATOR_ITEMS,
  CONTROL_PROBE, PUSH0_PROBE, BASELINE_PROBE, L1_BLOCK_PREDEPLOY, main, InputError, itemsConfirmed,
} from './target-probe.mjs';
import { RpcClient } from '../client/js/rpc.js';
import { encode } from '../client/js/abi.js';
import { bytesToHex } from '../client/js/bytes.js';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, 'target-probe.mjs');
const A = 'https://a.example/v3/SECRETKEYAAAAAAAA';
const B = 'https://b.example/rpc?apikey=SECRETKEYBBBBBBBB';

const w = (n) => BigInt(n).toString(16).padStart(64, '0');
const HASH = '0x' + 'ab'.repeat(32);
const EMPTY_HASH = 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';

/* ------------------------------------------------------------------ mocked chain */

/** Answers of an honest Ethereum-schedule chain, keyed by the probe init code. */
const PRECOMPILE_ANSWERS = new Map(PRECOMPILE_CASES.map((c) => {
  const e = c.expect;
  const out = e.out ?? (e.notOut ? w(5) : '');
  const size = e.size ?? out.length / 2;
  const delta = (c.schedule ?? 1000) + (c.cap ? 120 : 119);
  return [staticcallProbe(c.to, c.input, { gasCap: c.cap ?? null }), '0x' + w(e.ok) + w(size) + w(delta) + out.padEnd(256, '0')];
}));

/** Honest mock. `override(method, params)` may return {result} | {error} | undefined. */
function answer(method, params, chainId) {
  if (method === 'eth_chainId') return { result: '0x' + chainId.toString(16) };
  if (method === 'eth_getBlockByNumber') {
    const n = params[0] === 'latest' ? 100 : Number(params[0]);
    return { result: { number: '0x' + n.toString(16), hash: HASH, timestamp: '0x' + (1000 + 2 * n).toString(16) } };
  }
  if (method === 'eth_getCode') return { result: '0x' };
  if (method === 'eth_call') {
    const d = params[0].data;
    if (d === CONTROL_PROBE || d === PUSH0_PROBE) return { result: '0x' + w(1) };
    if (d === BASELINE_PROBE) return { result: '0x' + w(16) + w(2) + w(chainId) + EMPTY_HASH + w(32) };
    if (PRECOMPILE_ANSWERS.has(d)) return { result: PRECOMPILE_ANSWERS.get(d) };
  }
  return { error: { code: -32601, message: 'unhandled in mock' } };
}

/** mkClient that serves each URL from the mock through the real RpcClient, so its size, shape and timeout limits apply. */
function mocks({ a = null, b = null, chainId = 31337, timeoutMs = 200 } = {}) {
  const calls = [];
  const mkClient = (url) => {
    const override = url.startsWith('https://a.') ? a : b;
    const fetch = async (_u, init) => {
      const req = JSON.parse(init.body);
      calls.push({ url, method: req.method, params: req.params });
      let o = override?.(req.method, req.params);
      if (o === 'hang') {
        return new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
      }
      if (o?.raw !== undefined) return new Response(o.raw, { status: o.status ?? 200 });
      o ??= answer(req.method, req.params, chainId);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, ...o }));
    };
    return new RpcClient(url, { fetch, timeoutMs, maxResponseBytes: 64 * 1024 });
  };
  return { mkClient, calls };
}

const run = (m, extra = {}) => runProbe({ rpc: A, rpc2: B, window: 8, mkClient: m.mkClient, ...extra });
const byId = (r, id) => r.items.find((i) => i.id === id);
const is = (r, id, status, result) => {
  const it = byId(r, id);
  assert.ok(it, `item ${id} present`);
  assert.deepEqual([it.status, it.result], [status, result], `${id}: ${it.detail}`);
  return it;
};
const onData = (data, o) => (method, params) => (method === 'eth_call' && params[0].data === data ? o : undefined);
const case_ = (id) => PRECOMPILE_CASES.find((c) => c.id === id);
const caseData = (id) => staticcallProbe(case_(id).to, case_(id).input, { gasCap: case_(id).cap ?? null });

test('two agreeing endpoints: confirmed, exit 0, evidence carries block and hash, no URL secrets', async () => {
  const m = mocks();
  const r = await run(m, { chain: '31337' });
  assert.equal(r.exitCode, 0, formatReport(r));
  for (const id of ['rpc.pin', 'rpc.chain-id', 'opcode.push0', 'opcode.baseline', 'precompile.ecrecover.valid', 'gas.bn254-budget']) {
    is(r, id, 'confirmed', 'pass');
  }
  assert.equal(byId(r, 'precompile.pairing.4-pair-true').gas, 181000);
  assert.equal(byId(r, 'gas.bn254-budget').gas, 181000 + 5 * (6000 + 150));
  assert.deepEqual(byId(r, 'opcode.push0').readings.map((x) => [x.block, x.blockHash]), [['100', HASH], ['100', HASH]]);
  is(r, 'opstack.l1block', 'unsupported', 'info');
  for (const [id] of OPERATOR_ITEMS) is(r, id, 'needs-operator', 'open');
  for (const id of ['inclusion.reveal-window', 'registry.code', 'vault.view-gas']) is(r, id, 'needs-operator', 'open');
  const text = JSON.stringify(r) + formatReport(r);
  assert.ok(!text.includes('SECRETKEY'));
  assert.match(text, /https:\/\/a\.example\/\.\.\./);
  // Read-only: nothing but the allowed methods, every eth_call pinned to the common block.
  const allowed = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call', 'eth_getStorageAt', 'eth_getBalance']);
  assert.ok(m.calls.every((c) => allowed.has(c.method)));
  assert.ok(m.calls.filter((c) => c.method === 'eth_call').every((c) => c.params[1] === '0x64' && c.params[0].to === undefined));
});

test('one endpoint, or two URLs on one host, is single source', async () => {
  const one = await runProbe({ rpc: A, window: 4, mkClient: mocks().mkClient });
  is(one, 'opcode.push0', 'single-source', 'pass');
  const same = await runProbe({ rpc: A, rpc2: 'https://a.example/other-key', window: 4, mkClient: mocks().mkClient });
  is(same, 'opcode.push0', 'single-source', 'pass');
  assert.equal(same.independentSources, false);
});

test('disagreement fails: precompile output, block hash, chain id, expected chain', async () => {
  const wrong = '0x' + w(1) + w(32) + w(3119) + w(123).padEnd(256, '0');
  const r = await run(mocks({ b: onData(caseData('ecrecover.valid'), { result: wrong }) }));
  is(r, 'precompile.ecrecover.valid', 'disagree', 'fail');
  assert.equal(r.exitCode, 1);

  const forked = (method, params) => (method === 'eth_getBlockByNumber'
    ? { result: { number: params[0] === 'latest' ? '0x64' : params[0], hash: '0x' + 'cd'.repeat(32), timestamp: '0x1' } } : undefined);
  const h = await run(mocks({ b: forked }));
  is(h, 'rpc.pin', 'disagree', 'fail');
  for (const id of ['opcode.push0', 'precompile.ecadd.valid', 'time.block-cadence']) is(h, id, 'needs-operator', 'open');
  assert.equal(h.exitCode, 1);

  is(await run(mocks({ b: (method) => (method === 'eth_chainId' ? { result: '0x1' } : undefined) })), 'rpc.pin', 'disagree', 'fail');
  is(await run(mocks(), { chain: '8453' }), 'rpc.chain-id', 'confirmed', 'fail');
});

test('wrong precompile output agreed by both endpoints still fails', async () => {
  const bad = onData(caseData('pairing.4-pair-false'), { result: '0x' + w(1) + w(32) + w(181119) + w(1).padEnd(256, '0') });
  const r = await run(mocks({ a: bad, b: bad }));
  is(r, 'precompile.pairing.4-pair-false', 'confirmed', 'fail');
});

test('pairing gas above the headroom limit fails the budget', async () => {
  const c = case_('pairing.4-pair-true');
  const dear = onData(caseData(c.id), { result: '0x' + w(1) + w(32) + w(260000 + 119) + w(1).padEnd(256, '0') });
  const r = await run(mocks({ a: dear, b: dear }));
  is(r, 'gas.bn254-budget', 'confirmed', 'fail');
  assert.equal(headroomLimit(300000), 240000);
});

test('malformed and hostile replies fail closed without crashing', async () => {
  const both = (o) => ({ a: o, b: o });
  for (const reply of [{ result: '0x1234' }, { result: 'nonsense' }, { result: '0x' + w(1n << 200n) }, { result: null },
    { raw: 'not json' }, { raw: 'x'.repeat(200_000) }, { result: '0x' + '00'.repeat(20_000) }, { raw: '{}', status: 500 }]) {
    const r = await run(mocks(both(onData(PUSH0_PROBE, reply))));
    const it = byId(r, 'opcode.push0');
    assert.equal(it.result, 'fail', JSON.stringify(reply).slice(0, 60));
    assert.equal(r.exitCode, 1);
    assert.ok(it.detail.length < 500);
  }
  const header = (method) => (method === 'eth_getBlockByNumber' ? { result: { number: '0x64', hash: 'zz', timestamp: 7 } } : undefined);
  const r = await run(mocks(both(header)));
  is(r, 'rpc.pin', 'needs-operator', 'fail');
  assert.equal(r.block, null);
  const echo = () => ({ error: { code: -32000, message: `bad ${A} key SECRETKEYAAAAAAAA\n\u001b[31mforged` } });
  const e = await run(mocks({ a: echo }));
  assert.ok(!JSON.stringify(e).includes('SECRETKEY'));
  assert.ok(!formatReport(e).includes('\u001b'));
});

test('unsupported PUSH0 is reported as unsupported and fails; control failure blocks the init-code checks', async () => {
  const no = onData(PUSH0_PROBE, { error: { code: -32000, message: 'invalid opcode: PUSH0' } });
  const r = await run(mocks({ a: no, b: no }));
  is(r, 'opcode.push0', 'unsupported', 'fail');
  assert.equal(r.exitCode, 1);
  is(await run(mocks({ b: no })), 'opcode.push0', 'disagree', 'fail');

  const noCreate = onData(CONTROL_PROBE, { error: { code: -32602, message: 'missing to' } });
  const c = await run(mocks({ a: noCreate, b: noCreate }));
  is(c, 'opcode.create-call', 'needs-operator', 'fail');
  is(c, 'opcode.push0', 'needs-operator', 'open');
  is(c, 'precompile.ecrecover.valid', 'needs-operator', 'open');
});

test('timeouts: one dead endpoint degrades to single source, two fail, and dead endpoints are not retried forever', async () => {
  const hang = () => 'hang';
  const m = mocks({ b: hang, timeoutMs: 100 });
  const r = await run(m);
  is(r, 'rpc.pin', 'single-source', 'pass');
  is(r, 'opcode.push0', 'single-source', 'pass');
  assert.ok(m.calls.filter((c) => c.url.startsWith('https://b.')).length <= 2);

  const slowLater = await run(mocks({ b: (method) => (method === 'eth_call' ? 'hang' : undefined), timeoutMs: 100 }));
  is(slowLater, 'opcode.push0', 'single-source', 'pass');

  const none = await run(mocks({ a: hang, b: hang, timeoutMs: 100 }));
  is(none, 'rpc.pin', 'needs-operator', 'fail');
  assert.equal(none.exitCode, 1);
});

test('L1Block: missing predeploy fails on an OP chain id; present predeploy is read', async () => {
  const op = await run(mocks({ chainId: 84532 }));
  is(op, 'opstack.l1block', 'unsupported', 'fail');
  const l1 = (method, params) => {
    if (method === 'eth_getCode' && params[0] === L1_BLOCK_PREDEPLOY) return { result: '0x6001' };
    if (method === 'eth_call' && params[0].to === L1_BLOCK_PREDEPLOY) return { result: '0x' + w(777) };
    return undefined;
  };
  const r = await run(mocks({ a: l1, b: l1, chainId: 84532 }));
  is(r, 'opstack.l1block', 'confirmed', 'info');
  assert.deepEqual(byId(r, 'opstack.l1block').value, { number: '777', timestamp: '777', sequenceNumber: '777' });
});

test('forced inclusion uses only the operator-supplied F and its source', async () => {
  const src = { forcedInclusionSource: 'rollup config, read today' };
  const ok = await run(mocks(), { forcedInclusionS: '43200', ...src });
  assert.match(is(ok, 'inclusion.reveal-window', 'single-source', 'pass').detail, /86400 >= F 43200 \+ 600 \+ margin 3600.*not verified/s);
  const edge = await run(mocks(), { forcedInclusionS: '82200', ...src });
  is(edge, 'inclusion.reveal-window', 'single-source', 'pass');
  const over = await run(mocks(), { forcedInclusionS: '82201', ...src });
  is(over, 'inclusion.reveal-window', 'single-source', 'fail');
  assert.equal(over.exitCode, 1);
  await assert.rejects(run(mocks(), { forcedInclusionS: '10' }), /given together/);
  await assert.rejects(run(mocks(), { forcedInclusionSource: 'x' }), /given together/);
});

test('input validation and CLI usage errors never echo the offending value', async () => {
  await assert.rejects(run(mocks(), { window: '100000' }), /--window/);
  await assert.rejects(run(mocks(), { vaults: ['0x12'] }), /--vault/);
  await assert.rejects(runProbe({ rpc: 'http://remote.example/' }), /https/);
  assert.throws(() => parseCli(['--rpc', 'x', '--rpc', 'y']), /twice/);
  assert.throws(() => parseCli(['--margin-s']), /needs a value/);
  for (const args of [['https://h.example/SECRETKEYCCCC'], ['--rpc', 'ftp://h.example/SECRETKEYCCCC'], []]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.ok(!(r.stdout + r.stderr).includes('SECRETKEY'));
  }
});

test('CLI exit codes: a thrown runtime error is 1, a rejected value is 2, both one JSON line under --json without URL secrets', async () => {
  const call = async (argv, io = {}) => {
    const out = [];
    const err = [];
    const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l), ...io });
    return { code, out, err };
  };
  const boom = { run: async () => { throw new Error(`socket closed for ${A}; key SECRETKEYAAAAAAAA`); } };
  const r = await call(['--rpc', A, '--json'], boom);
  assert.equal(r.code, 1);
  assert.equal(r.out.length, 1);
  assert.equal(JSON.parse(r.out[0]).ok, false);
  assert.doesNotMatch(r.out.join('') + r.err.join(''), /SECRETKEY|usage:/);
  const human = await call(['--rpc', A], boom);
  assert.deepEqual([human.code, human.out.length], [1, 0]);

  await assert.rejects(runProbe({ rpc: A, window: 'x' }), InputError);
  const bad = await call(['--rpc', A, '--chain', 'nope', '--json']);
  assert.equal(bad.code, 2);
  assert.equal(bad.out.length, 1);
  assert.equal(JSON.parse(bad.out[0]).ok, false);
  assert.doesNotMatch(bad.out.join('') + bad.err.join(''), /SECRETKEY|nope/);
});

test('a different answer from one endpoint is a disagreement, not a silent single source', async () => {
  for (const reply of [{ result: '0x' }, { result: '0x' + w(1) + w(1) }, { result: 'nonsense' },
    { error: { code: -32015, message: 'VM execution error. BadInstruction' } }, { error: { code: -32000, message: 'stack underflow' } }]) {
    const r = await run(mocks({ b: onData(PUSH0_PROBE, reply) }));
    is(r, 'opcode.push0', 'disagree', 'fail');
    assert.equal(r.exitCode, 1);
  }
  // Two different malformed answers are not an agreement either.
  const two = await run(mocks({ a: onData(PUSH0_PROBE, { result: '0x' }), b: onData(PUSH0_PROBE, { result: '0x12' }) }));
  is(two, 'opcode.push0', 'disagree', 'fail');
  // An endpoint that did not answer stays out of the comparison.
  for (const reply of [{ error: { code: -32005, message: 'limit exceeded' } }, { error: { code: -32000, message: 'header not found' } },
    { error: { code: -32000, message: 'rate limit reached, try again' } }, { raw: 'not json' }, { raw: '{}', status: 429 }]) {
    is(await run(mocks({ b: onData(PUSH0_PROBE, reply) })), 'opcode.push0', 'single-source', 'pass');
  }
});

const gasReply = (id, delta) => {
  const c = case_(id);
  const out = c.expect.out ?? '';
  return onData(caseData(id), { result: '0x' + w(1) + w(out.length / 2) + w(delta) + out.padEnd(256, '0') });
};
const chain = (...fs) => (method, params) => fs.reduce((o, f) => o ?? f(method, params), undefined);

test('gas readings that cannot be real fail and never feed the budgets', async () => {
  const flat = chain(...['ecrecover.valid', 'pairing.4-pair-true', 'ecadd.valid'].map((id) => gasReply(id, 0)), gasReply('ecmul.valid', 120));
  const r = await run(mocks({ a: flat, b: flat }));
  for (const id of ['ecrecover.valid', 'pairing.4-pair-true', 'ecadd.valid', 'ecmul.valid']) {
    const it = is(r, 'precompile.' + id, 'confirmed', 'fail');
    assert.match(it.detail, /does not meter/);
    assert.equal(it.gas, undefined);
  }
  for (const id of ['gas.ecrecover-budget', 'gas.bn254-budget']) is(r, id, 'needs-operator', 'fail');
});

test('vault view gas that cannot be real fails', async () => {
  const vault = '0x' + '11'.repeat(20);
  const asset = '0x' + '22'.repeat(20);
  const o = (method, params) => {
    if (method === 'eth_getCode' && params[0] === vault) return { result: '0x6001' };
    if (method === 'eth_getStorageAt') return { result: '0x' + w(0) };
    if (method !== 'eth_call') return undefined;
    const { to, data } = params[0];
    if (to === vault) return { result: '0x' + (data === '0x38d52e0f' ? w(BigInt(asset)) : w(6)) };
    if (to === asset) return { result: '0x' + w(6) };
    if (data.includes(vault.slice(2))) return { result: '0x' + w(1) + w(32) + w(0) + w(1).padEnd(256, '0') };
    return undefined;
  };
  const r = await run(mocks({ a: o, b: o }), { vaults: [vault] });
  const it = is(r, 'vault.0.gas.asset', 'confirmed', 'fail');
  assert.match(it.detail, /does not meter/);
  assert.equal(it.to, vault);
  assert.equal(it.input, '0x38d52e0f');
  assert.equal(it.gasCap, 500000);
});

test('BN254 budget uses the dearest ecMul and 4-pair readings', async () => {
  for (const [id, gas] of [['ecmul.order-minus-one', 100000], ['pairing.4-pair-false', 260000]]) {
    const dear = gasReply(id, gas + 119);
    const r = await run(mocks({ a: dear, b: dear }));
    is(r, 'gas.bn254-budget', 'confirmed', 'fail');
  }
});

test('evidence records the target and input of each precompile reading', async () => {
  const r = await run(mocks());
  for (const c of PRECOMPILE_CASES) {
    const it = byId(r, 'precompile.' + c.id);
    assert.deepEqual([it.to, it.input, it.gasCap], [c.to, '0x' + c.input, c.cap ?? null]);
  }
});

test('key material is scrubbed when cut by truncation or percent-encoded', async () => {
  for (const pad of [100, 122, 165, 172, 180]) {
    const long = () => ({ error: { code: -32000, message: 'x'.repeat(pad) + ' ' + A } });
    const r = await run(mocks({ a: long, b: long }));
    assert.ok(!(JSON.stringify(r) + formatReport(r)).includes('SECRETK'), 'pad ' + pad);
  }
  const url = 'https://a.example/x?key=AB%2FCDEFGHIJKLMN&n=1';
  for (const echoed of ['AB%2FCDEFGHIJKLMN', 'AB%2fCDEFGHIJKLMN', 'AB/CDEFGHIJKLMN', 'CDEFGHIJKL']) {
    const bad = () => ({ error: { code: -32000, message: 'bad key ' + echoed } });
    const r = await runProbe({ rpc: url, window: 2, mkClient: mocks({ a: bad }).mkClient });
    assert.ok(!JSON.stringify(r).includes('CDEFGHIJ'), echoed);
  }
});

test('a dead or dropped second endpoint is not reported as an independent source', async () => {
  for (const b of [() => 'hang', (method) => (method === 'eth_call' ? 'hang' : undefined)]) {
    const r = await run(mocks({ b, timeoutMs: 100 }));
    assert.equal(r.independentSources, false);
    assert.match(formatReport(r), /Sources: .*b\.example\/\.\.\. \(unusable\) \(single source\)/);
  }
  assert.equal((await run(mocks())).independentSources, true);
});

test('an endpoint that refuses eth_call is no second source, although it pins the same block', async () => {
  const refuses = (method) => (method === 'eth_call' ? { error: { code: -32601, message: 'method not found' } } : undefined);
  const r = await run(mocks({ b: refuses }), { chain: '31337' });
  assert.deepEqual([r.ok, r.exitCode], [true, 0], formatReport(r));
  is(r, 'rpc.pin', 'confirmed', 'pass');
  for (const id of ['opcode.push0', 'precompile.ecadd.valid', 'gas.bn254-budget']) is(r, id, 'single-source', 'pass');
  assert.equal(r.independentSources, false);
  assert.match(formatReport(r), /\(single source\)/);
  assert.match(formatReport(r), new RegExp(`${r.counts['single-source']} result\\(s\\) come from one endpoint only`));

  // One unanswered engine call is enough, and so is one unanswered read of an account or a registry.
  const rate = { error: { code: -32005, message: 'limit exceeded' } };
  assert.equal((await run(mocks({ b: onData(caseData('ecadd.valid'), rate) }))).independentSources, false);
  const target = '0x' + '33'.repeat(20);
  const noCode = (method, params) => (method === 'eth_getCode' && params[0] === target ? rate : undefined);
  const account = await run(mocks({ b: noCode }), { accounts: [target] });
  is(account, 'account.0.delegation', 'single-source', 'pass');
  assert.equal(account.independentSources, false);
  const code = (method, params) => (method === 'eth_getCode' && params[0] === target ? { result: '0x6001' } : undefined);
  const registry = await run(mocks({ a: code, b: noCode }), { registry: target });
  is(registry, 'registry.code', 'single-source', 'info');
  assert.equal(registry.independentSources, false);
  assert.equal((await run(mocks({ a: code, b: code }), { registry: target })).independentSources, true);
});

test('the operator value for the reveal window does not make a probe single-source', async () => {
  const r = await run(mocks(), { forcedInclusionS: '43200', forcedInclusionSource: 'rollup config' });
  is(r, 'inclusion.reveal-window', 'single-source', 'pass');
  assert.equal(r.independentSources, true);
  assert.doesNotMatch(formatReport(r), /single source|one endpoint only/);
  assert.equal(itemsConfirmed(r.items), true);
  assert.equal(itemsConfirmed([]), false);
  assert.equal(itemsConfirmed(r.items.map(({ status, ...i }) => i)), false);
});

test('a reorg of the pinned block during the run fails', async () => {
  const reorg = () => {
    let reads = 0;
    return (method, params) => {
      if (method !== 'eth_getBlockByNumber' || params[0] !== '0x64' || ++reads === 1) return undefined;
      return { result: { number: '0x64', hash: '0x' + 'cd'.repeat(32), timestamp: '0x' + (1200).toString(16) } };
    };
  };
  const r = await run(mocks({ a: reorg(), b: reorg() }));
  assert.match(is(r, 'rpc.block-stable', 'confirmed', 'fail').detail, /not tied to one block/);
  is(r, 'time.block-cadence', 'confirmed', 'fail');
  assert.equal(r.exitCode, 1);
  is(await run(mocks()), 'rpc.block-stable', 'confirmed', 'pass');
});

/* ------------------------------------------------------------------ live anvil */

const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
const freePort = () => new Promise((res, rej) => {
  const s = createServer();
  s.on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

async function startAnvil(t, hardfork) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn('anvil', ['--port', String(port), '--silent', '--hardfork', hardfork], { stdio: 'ignore', env: ENV });
  t.after(() => child.kill('SIGKILL'));
  const client = new RpcClient(url);
  for (let i = 0; ; i++) {
    try {
      await client.chainId();
      return { url, rpc: (method, params = []) => client.request(method, params) };
    } catch (e) {
      if (i > 150) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

async function deploy(node, name, args, types) {
  const art = JSON.parse(readFileSync(resolve(here, '..', 'out', `${name}.sol`, `${name}.json`), 'utf8'));
  const [from] = await node.rpc('eth_accounts');
  const data = art.bytecode.object + bytesToHex(encode(types.map((type) => ({ type })), args)).slice(2);
  const hash = await node.rpc('eth_sendTransaction', [{ from, data, gas: '0x5b8d80' }]);
  for (let i = 0; i < 100; i++) {
    const rc = await node.rpc('eth_getTransactionReceipt', [hash]);
    if (rc) return rc.contractAddress;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('deploy not mined');
}

/** Present one anvil as two hosts, so the two-endpoint path runs against a real engine. */
const twoHosts = (urlA, urlB) => (u) => new RpcClient(u.startsWith('https://a.') ? urlA : urlB);

test('live anvil: PUSH0, precompile outputs and schedule gas, L1Block stub, vault views, 7702 account', async (t) => {
  const node = await startAnvil(t, 'prague');
  const asset = await deploy(node, 'MockERC20', ['Asset', 'AST', 6n], ['string', 'string', 'uint8']);
  const vault = await deploy(node, 'MockVault', [asset, 6n], ['address', 'uint8']);
  await node.rpc('anvil_setCode', [L1_BLOCK_PREDEPLOY, '0x435f5260205ff3']); // returns block.number for every call
  const delegated = '0x' + '77'.repeat(20);
  await node.rpc('anvil_setCode', [delegated, '0xef0100' + '11'.repeat(20)]);
  await node.rpc('anvil_mine', ['0x8', '0x2']);
  // Anyone can fund the address an eth_call creation runs at (sender 0, nonce 0): the baseline must not depend on it.
  await node.rpc('anvil_setBalance', ['0xBd770416a3345F91E4B34576cb804a576fa48EB1', '0x1']);

  const r = await runProbe({
    rpc: A, rpc2: B, mkClient: twoHosts(node.url, node.url.replace('127.0.0.1', 'localhost')),
    chain: '31337', window: 6, vaults: [vault], accounts: [delegated, asset], registry: asset,
  });
  for (const i of r.items.filter((x) => x.result === 'fail')) assert.equal(i.id, 'account.0.delegation', i.detail);
  is(r, 'opcode.push0', 'confirmed', 'pass');
  is(r, 'opcode.baseline', 'confirmed', 'pass');
  for (const c of PRECOMPILE_CASES) {
    const it = is(r, 'precompile.' + c.id, 'confirmed', 'pass');
    if (c.schedule) assert.equal(it.gas, c.schedule, c.id);
  }
  const cadence = byId(r, 'time.block-cadence').value;
  assert.deepEqual([cadence.minS, cadence.maxS, cadence.equalPairs], [2, 2, 0]);
  is(r, 'opstack.l1block', 'confirmed', 'info');
  assert.equal(byId(r, 'vault.0.asset').value.asset, asset.toLowerCase());
  assert.equal(byId(r, 'vault.0.asset').value.decimals, 12);
  for (const name of ['asset', 'convertToAssets', 'convertToShares', 'previewWithdraw']) {
    const g = is(r, 'vault.0.gas.' + name, 'confirmed', 'pass').gas;
    assert.ok(g > 100 && g < 20_000, `${name} gas ${g}`);
  }
  is(r, 'vault.0.proxy-slots', 'confirmed', 'pass');
  is(r, 'registry.code', 'confirmed', 'info');
  is(r, 'account.0.delegation', 'confirmed', 'fail');
  is(r, 'account.1.delegation', 'confirmed', 'pass');
  assert.equal(r.exitCode, 1);

  // The measured view gas is the callee's own cost: it matches the node's call trace to the gas.
  const trace = await node.rpc('debug_traceCall', [{ to: vault, data: '0x38d52e0f' }, 'latest', { tracer: 'callTracer' }]);
  const intrinsic = 21000 + 4 * 16; // four non-zero calldata bytes
  assert.equal(byId(r, 'vault.0.gas.asset').gas, Number(BigInt(trace.gasUsed)) - intrinsic);
});

test('live anvil: a pre-Shanghai engine is reported as unsupported PUSH0, and disagrees with a Shanghai one', async (t) => {
  const [paris, shanghai] = await Promise.all([startAnvil(t, 'paris'), startAnvil(t, 'shanghai')]);
  const r = await runProbe({ rpc: paris.url, window: 2 });
  is(r, 'opcode.create-call', 'single-source', 'pass');
  is(r, 'opcode.push0', 'unsupported', 'fail');
  assert.equal(r.exitCode, 1);
  const cli = spawnSync(process.execPath, [CLI, '--rpc', shanghai.url, '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.equal(JSON.parse(cli.stdout).items.find((i) => i.id === 'opcode.push0').result, 'pass');
  // Same headers from both, but the second endpoint executes calls on the pre-Shanghai engine.
  const split = (u) => {
    const real = new RpcClient(shanghai.url);
    const old = new RpcClient(paris.url);
    return u.startsWith('https://a.') ? real : { request: (m, p) => (m === 'eth_call' ? old.request(m, [p[0], 'latest']) : real.request(m, p)) };
  };
  const d = await runProbe({ rpc: A, rpc2: B, window: 2, mkClient: split });
  is(d, 'opcode.push0', 'disagree', 'fail');
});

test('a repeated --json or --help is refused like any other duplicate option', async () => {
  for (const argv of [['--json', '--json'], ['--help', '--help'], ['-h', '--help']]) {
    assert.throws(() => parseCli(argv), /twice/);
    const out = [];
    let ran = false;
    const code = await main(['--rpc', A, ...argv], { out: (l) => out.push(l), err: () => {}, run: async () => { ran = true; } });
    assert.deepEqual([code, ran], [2, false], argv.join(' '));
    if (argv.includes('--json')) assert.equal(JSON.parse(out.join('')).ok, false);
  }
});
