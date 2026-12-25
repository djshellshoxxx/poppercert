// popper-verify-current.test.mjs - the CLI against a fake RPC over the reference trie. The live round trip is in the e2e file.
// Run: node --test tools/popper-verify-current.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { encode, selector } from '../client/js/abi.js';
import { bigintToBytes, bytesToHex } from '../client/js/bytes.js';
import { RpcClient } from '../client/js/rpc.js';
import { CLAIM_STATEMENT, buildCertificate, canonicalJson, certificateSlots, survivalAt } from '../client/js/certificate.js';
import { REGISTRY, VAULT, VERIFIER, makeBond, makeChain } from '../client/test/helpers/fake-chain.js';
import * as cert from './popper-cert.mjs';
import { main, USAGE } from './popper-verify-current.mjs';

const CLI = fileURLToPath(new URL('./popper-verify-current.mjs', import.meta.url));
const RPC = 'https://rpc-one.example.org/v1/SECRETKEY';
const RPC2 = 'https://rpc-two.example.net/SECRETKEY2';
const fn = (name) => REGISTRY_ABI.find((i) => i.name === name);
const quantity = (n) => '0x' + n.toString(16);

const chainAt = (number, over = {}, timestamp = 2_000n) => makeChain({ bonds: { 1: makeBond(over) }, number, timestamp });
const OLD = chainAt(100n);
const certText = (() => {
  const keys = certificateSlots(1n, 32).map((s) => bytesToHex(bigintToBytes(s, 32)));
  return canonicalJson(buildCertificate({
    chainId: 31337n, registry: REGISTRY, bondId: 1n, block: OLD.block, registryProof: OLD.getProof(REGISTRY, keys),
    verifier: VERIFIER, verifierProof: OLD.getProof(VERIFIER), vault: VAULT, vaultProof: OLD.getProof(VAULT),
  }));
})();

/** A node whose present is `now` and which still knows the header of OLD. */
function node(now, { chainId = 31337n, lie = (_m, _p, r) => r, log = [] } = {}) {
  const number = BigInt(now.block.number);
  const answer = (method, params) => {
    if (method === 'eth_chainId') return quantity(chainId);
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === 'latest') return { ...now.block, number: quantity(number + 5n), hash: '0x' + '0f'.repeat(32) };
      const n = BigInt(params[0]);
      return n === number ? now.block : n === 100n ? OLD.block : { ...now.block, number: quantity(n), hash: '0x' + '0f'.repeat(32) };
    }
    if (method === 'eth_getProof') return now.getProof(params[0], params[1]);
    if (method === 'eth_call') {
      const [{ data }] = params;
      const bond = now.bonds[1];
      const name = ['getBond', 'survivalCapitalSeconds'].find((n) => data.startsWith(selector(fn(n))));
      return bytesToHex(encode(fn(name).outputs, [name === 'getBond' ? bond : survivalAt(bond, BigInt(now.block.timestamp))]));
    }
    throw new Error('unexpected RPC method ' + method);
  };
  return async (url, init) => {
    const { id, method, params } = JSON.parse(init.body);
    log.push({ url, method, params });
    const result = lie(method, params, structuredClone(answer(method, params)));
    return new Response(JSON.stringify(result instanceof Error ? { jsonrpc: '2.0', id, error: { code: -32000, message: result.message } } : { jsonrpc: '2.0', id, result }));
  };
}

const ARGS = ['--cert', 'c.json', '--registry', REGISTRY, '--block-hash', OLD.block.hash, '--rpc', RPC];
async function run(extra = [], { nodes = {}, input = certText, now = 9_100, args = ARGS } = {}) {
  const r = { out: '', err: '' };
  r.code = await main([...args, ...extra], {
    writeOut: (s) => (r.out += s + '\n'),
    writeErr: (s) => (r.err += s + '\n'),
    readInput: async () => input,
    now: () => now,
    mkClient: (u) => new RpcClient(u, { fetch: nodes[u] ?? (() => assert.fail('no RPC expected')) }),
  });
  for (const s of ['SECRETKEY', 'rpc-one', 'rpc-two']) assert.ok(!(r.out + r.err).includes(s), 'an RPC URL is never echoed: ' + r.out + r.err);
  return r;
}
const check = async (chain, opts = {}, extra = []) => {
  const r = await run(['--json', ...extra], { nodes: { [RPC]: node(chain, opts), [RPC2]: node(chain) } });
  return { ...r, report: JSON.parse(r.out) };
};

test('the exports of the sibling tool this one relies on still exist', () => {
  assert.equal(typeof cert.main, 'function');
  assert.match(cert.USAGE, /export <bondId> --registry/);
  assert.match(cert.USAGE, /--confirmations/);
});

test('SAME_STATE: exit 0, the report shape, both endpoints', async () => {
  const log = [];
  const r = await check(chainAt(200n, {}, 9_000n), { log }, ['--rpc2', RPC2]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.report.currentState, { status: 'SAME_STATE', blockNumber: '200', blockHash: chainAt(200n, {}, 9_000n).block.hash, ageSeconds: 100, changed: [] });
  assert.equal(r.report.ok, true);
  assert.equal(r.report.endpoints, 2);
  assert.equal(r.report.statement, CLAIM_STATEMENT);
  assert.match(r.report.trust, /trusting those nodes/);
  assert.deepEqual(r.report.warnings, []);
  assert.ok(log.every((l) => ['eth_chainId', 'eth_getBlockByNumber', 'eth_getProof', 'eth_call'].includes(l.method)));
});

test('CHANGED and CLOSED name the fields and exit 1; one endpoint and a stale head are warned about', async () => {
  const changed = await check(chainAt(200n, { principalAssets: 2n * 10n ** 12n, shares: 2n * 10n ** 24n, scdAccum: 10n ** 15n, scdCheckpoint: 1_900n }, 9_000n));
  assert.equal(changed.code, 1);
  assert.equal(changed.report.currentState.status, 'CHANGED');
  assert.deepEqual(changed.report.currentState.changed, ['scdCheckpoint', 'shares', 'principalAssets', 'scdAccum']);
  assert.match(changed.report.warnings.join(), /one endpoint only/);

  const dead = chainAt(200n, { state: 3n, shares: 0n, closedAt: 8_000n, scdCheckpoint: 8_000n, scdAccum: 77n + 10n ** 12n * 6_500n }, 9_000n);
  const closed = await run([], { nodes: { [RPC]: node(dead) }, now: 100_000 });
  assert.equal(closed.code, 1);
  assert.match(closed.out, /^CLOSED: the bond is now FALSIFIED/);
  assert.match(closed.out, /changed +state, .*closedAt/);
  assert.match(closed.out, /may be behind/);
  assert.match(closed.out, /needs an owner decision/);
});

test('IMPOSSIBLE: a rewritten member, or an endpoint chain that does not hold the trusted block', async () => {
  const rewritten = await check(chainAt(200n, { specHash: '0x' + '07'.repeat(32) }, 9_000n));
  assert.equal(rewritten.report.currentState.status, 'IMPOSSIBLE');
  assert.equal(rewritten.code, 1);
  const fork = await check(chainAt(200n, {}, 9_000n), { lie: (m, p, r) => (m === 'eth_getBlockByNumber' && p[0] === '0x64' ? { ...r, hash: '0x' + '0e'.repeat(32) } : r) });
  assert.equal(fork.report.currentState.status, 'IMPOSSIBLE');
  assert.match(fork.report.reason, /another block 100/);
});

test('every failure to look is UNKNOWN, never SAME_STATE', async () => {
  const same = chainAt(200n, {}, 9_000n);
  const lies = [
    { lie: (m, _p, r) => (m === 'eth_getProof' ? new Error('missing trie node https://rpc-one.example.org/v1/SECRETKEY') : r) },
    { lie: (m, _p, r) => (m === 'eth_getProof' ? { ...r, accountProof: r.accountProof.slice(0, -1) } : r) },
    { lie: (m, _p, r) => (m === 'eth_call' ? new Error('execution reverted') : r) },
    { chainId: 1n },
    { lie: (m, p, r) => (m === 'eth_getBlockByNumber' && p[0] === '0x64' ? null : r) },
  ];
  for (const opts of lies) {
    const r = await check(same, opts);
    assert.deepEqual([r.code, r.report.currentState.status, r.report.ok], [1, 'UNKNOWN', false], r.out);
    assert.equal(r.report.currentState.blockHash, null);
    assert.match(r.err, /^error: /);
  }
  const disagree = await run(['--rpc2', RPC2, '--json'], {
    nodes: { [RPC]: node(same), [RPC2]: node(same, { lie: (m, p, r) => (m === 'eth_getBlockByNumber' && p[0] === '0xc8' ? { ...r, hash: '0x' + '0d'.repeat(32) } : r) }) },
  });
  assert.equal(JSON.parse(disagree.out).currentState.status, 'UNKNOWN');
  assert.match(disagree.out, /disagree/);
  // the second endpoint is really used: for its chain id, and for the hash of the certificate's own block
  for (const [opts, re] of [
    [{ chainId: 1n }, /disagree on the chain id/],
    [{ lie: (m, p, r) => (m === 'eth_getBlockByNumber' && p[0] === '0x64' ? { ...r, hash: '0x' + '0d'.repeat(32) } : r) }, /disagree on the hash of block 100/],
  ]) {
    const r = await run(['--rpc2', RPC2, '--json'], { nodes: { [RPC]: node(same), [RPC2]: node(same, opts) } });
    assert.equal(JSON.parse(r.out).currentState.status, 'UNKNOWN');
    assert.match(JSON.parse(r.out).reason, re);
  }
  const behind = await check(chainAt(50n));
  assert.equal(behind.report.currentState.status, 'UNKNOWN');
  assert.match(behind.report.reason, /older than/);
});

test('`current` has exactly the fields the verification report accepts as opts.current', async () => {
  const same = chainAt(200n, {}, 9_000n);
  for (const opts of [{}, { chainId: 1n }]) {
    const { report } = await check(same, opts);
    assert.deepEqual(Object.keys(report.current).sort(), ['blockHash', 'blockNumber', 'changed', 'status']);
    for (const [k, v] of Object.entries(report.current)) assert.deepEqual(v, report.currentState[k]);
  }
  const refused = JSON.parse((await run(['--json'], { input: 'x' })).out);
  assert.deepEqual(refused.current, { status: 'UNKNOWN', changed: [], blockNumber: null, blockHash: null });
});

test('a node that repeats part of the endpoint URL in its error does not get the key printed', async () => {
  const same = chainAt(200n, {}, 9_000n);
  const messages = ['invalid key SECRETKEY', 'host rpc-one.example.org is down', RPC + '?x=1', 'see /v1/SECRETKEY', 'x'.repeat(76) + ' ' + RPC, 'x'.repeat(100) + ' https://rpc-one.exa', 'x'.repeat(112) + ' SECRETKEY'];
  for (const message of messages) {
    const r = await check(same, { lie: (m, _p, v) => (m === 'eth_getProof' ? new Error(message) : v) });
    assert.equal(r.report.currentState.status, 'UNKNOWN');
    assert.ok(!/SECRET|rpc-one/.test(r.out + r.err), r.err);
  }
  const plain = await check(same, { lie: (m, _p, v) => (m === 'eth_getProof' ? new Error('missing trie node') : v) });
  assert.match(plain.err, /missing trie node/);
});

test('--confirmations decides which block is read', async () => {
  const log = [];
  await check(chainAt(200n, {}, 9_000n), { log }, ['--confirmations', '7']); // the head is 205
  assert.ok(log.some((l) => l.method === 'eth_getBlockByNumber' && l.params[0] === '0xc6'));
});

test('a block from the future is warned about: its age says nothing', async () => {
  const r = await run(['--json'], { nodes: { [RPC]: node(chainAt(200n, {}, 9_000n)) }, now: 5_000 });
  assert.match(JSON.parse(r.out).warnings.join(), /in the future/);
});

test('the old certificate must be PROVEN before any endpoint is asked', async () => {
  const cases = [
    { args: ['--cert', 'c.json', '--registry', REGISTRY, '--block-hash', '0x' + '00'.repeat(32), '--rpc', RPC] },
    { args: ['--cert', 'c.json', '--registry', VAULT, '--block-hash', OLD.block.hash, '--rpc', RPC] },
    { input: 'PRIVATE not json' },
    { input: certText.replace('{', '{"bondId":"2",') },
  ];
  for (const c of cases) {
    const r = await run(['--json'], c); // no nodes: any request fails the test
    const j = JSON.parse(r.out);
    assert.deepEqual([r.code, j.ok, j.currentState.status], [1, false, 'UNKNOWN']);
    assert.ok(!(r.out + r.err).includes('PRIVATE'));
  }
});

test('a certificate that does not verify ends its error text in the failure code of the verifier or the parser', async () => {
  const withArg = (flag, value) => ARGS.map((a, i) => (ARGS[i - 1] === flag ? value : a));
  const v2 = certText.replace('popper-certificate/v1', 'popper-certificate/v2');
  const badProof = JSON.parse(certText);
  badProof.verifierProof.accountProof.pop();
  for (const [opts, re] of [
    [{ args: withArg('--block-hash', '0x' + '00'.repeat(32)) }, /^the certificate does not verify as PROVEN: .+ \[BLOCK_HASH\]$/],
    [{ args: withArg('--registry', VAULT) }, /^the certificate does not verify as PROVEN: .+ \[REGISTRY\]$/],
    [{ input: canonicalJson(badProof) }, /^the certificate does not verify as PROVEN: .+ \[MPT_[A-Z]+\]$/],
    [{ input: v2 }, /^the certificate does not verify as PROVEN: format must be popper-certificate\/v1 \[SCHEMA\]$/],
    [{ input: 'x' }, /^not a certificate: .+ \[INPUT\]$/],
  ]) {
    const r = await run(['--json'], opts);
    const j = JSON.parse(r.out);
    assert.match(j.error, re);
    assert.equal(r.err, `error: ${j.error}\n`);
    assert.deepEqual(Object.keys(j).sort(), ['current', 'currentState', 'error', 'ok'], 'no new member');
  }
  // the certificate read now is verified too: here the endpoint gives another hash for its block when asked a second time
  const log = [];
  await check(chainAt(200n, {}, 9_000n), { log });
  const reads = log.filter((l) => l.method === 'eth_getBlockByNumber' && l.params[0] === '0xc8').length;
  let asked = 0; // only the last of those reads is popper-verify-current's own, the others are popper-cert exporting
  const other = (m, p, r) => (m === 'eth_getBlockByNumber' && p[0] === '0xc8' && ++asked === reads ? { ...r, hash: '0x' + '0c'.repeat(32) } : r);
  const fresh = await check(chainAt(200n, {}, 9_000n), { lie: other });
  assert.equal(fresh.report.currentState.status, 'UNKNOWN');
  assert.match(fresh.report.reason, /^the fresh certificate does not verify: .+ \[BLOCK_HASH\]$/);
});

test('usage errors exit 2 and never echo a value', async () => {
  for (const [argv, re] of [
    [[], /--cert is required/],
    [[...ARGS, '--private-key', '0xDEADBEEF'], /unknown argument: --private-key/],
    [[...ARGS, '--private-key=0xDEADBEEF'], /unknown argument: --private-key/],
    [[...ARGS, '0xDEADBEEF'], /unknown argument/],
    [[...ARGS, '--rpc', RPC], /duplicate flag/],
    [[...ARGS, '--rpc2', RPC], /shares a host/],
    [[...ARGS, '--confirmations', '-1'], /--confirmations/],
    [[...ARGS, '--block-hash'], /duplicate flag/],
    [['--cert', 'c', '--registry', REGISTRY, '--block-hash', '0xDEADBEEF', '--rpc', RPC], /--block-hash must be/],
    [['--cert', 'c', '--registry', REGISTRY, '--block-hash', OLD.block.hash, '--rpc', 'http://remote.example.org'], /--rpc: /],
  ]) {
    const r = await run([], { args: argv });
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, re);
    assert.ok(!r.err.includes('DEADBEEF'));
  }
});

test('--help says what it is not, and the process entry point runs', () => {
  assert.ok(USAGE.trimEnd().endsWith('In no audit wave: needs an owner decision before real use.'));
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /popper-verify-current/);
});
