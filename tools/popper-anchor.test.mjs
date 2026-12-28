// popper-anchor.test.mjs - tools/popper-anchor.mjs against a scripted node. Run: node --test tools/popper-anchor.test.mjs
// The live round trip with a real certificate is in popper-anchor.e2e.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RpcClient } from '../client/js/rpc.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { encodeHeader } from '../client/js/certificate.js';
import { makeChain } from '../client/test/helpers/fake-chain.js';
import { main, USAGE } from './popper-anchor.mjs';

const RPC = 'https://rpc-one.example.org/v1/SECRETKEY';
const RPC2 = 'https://rpc-two.example.net/SECRETKEY2';
const quantity = (n) => '0x' + n.toString(16);

/** Blocks 100..160 by number, properly linked. */
function chainOf(timestamp = 2_000n) {
  const blocks = new Map([[100n, makeChain({ timestamp }).block]]);
  for (let n = 101n; n <= 160n; n++) {
    const b = { ...blocks.get(100n), number: quantity(n), parentHash: blocks.get(n - 1n).hash };
    blocks.set(n, { ...b, hash: keccak256Hex(encodeHeader(b)), transactions: [], size: '0x1' });
  }
  return blocks;
}
const blocks = chainOf();
const hash = (n) => blocks.get(BigInt(n)).hash;

/** `lie(block, number)` may change any block answer; `log` collects [method, params]; `batches: false` mimics a node without them. */
function node({ chain = blocks, chainId = 8453n, lie = (b) => b, log = [], batches = true } = {}) {
  const answer = ({ id, method, params }) => {
    log.push([method, params]);
    if (method === 'eth_chainId') return { jsonrpc: '2.0', id, result: quantity(chainId) };
    assert.equal(method, 'eth_getBlockByNumber', 'only two read methods are ever sent');
    assert.equal(params[1], false);
    const result = lie(structuredClone(chain.get(BigInt(params[0])) ?? null), BigInt(params[0]));
    return result instanceof Error ? { jsonrpc: '2.0', id, error: { code: -32000, message: result.message } } : { jsonrpc: '2.0', id, result };
  };
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    if (Array.isArray(body) && !batches) return new Response('no', { status: 400 });
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
  };
}

async function run(argv, { nodes = {}, files = {} } = {}) {
  const r = { out: '', err: '', files };
  r.code = await main(argv, {
    writeOut: (s) => (r.out += s + '\n'),
    writeErr: (s) => (r.err += s + '\n'),
    mkClient: (u) => new RpcClient(u, { fetch: nodes[u] ?? (() => assert.fail('no RPC expected')) }),
    readInput: async (p) => files[p] ?? Promise.reject(Object.assign(new Error('SENTINEL'), { code: 'ENOENT' })),
    exists: (p) => p in files,
    writeNewFile: (p, s) => {
      if (p in files) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      files[p] = s;
    },
  });
  for (const s of ['SECRETKEY', 'rpc-one', 'rpc-two', 'SENTINEL', 'my-anchor']) assert.ok(!(r.out + r.err).includes(s), `never echoed: ${s}`);
  return r;
}
const FILE = 'my-anchor.json';
const COLLECT = (from = 160, to = 100, ...more) => ['collect', '--rpc', RPC, '--from-block', String(from), '--to-block', String(to), '--out', FILE, ...more];
const collect = (opts = {}, argv = COLLECT(), more = {}) => run(argv, { nodes: { [RPC]: node(opts), ...more } });

test('collect then verify: the older hash comes out, over two read methods only', async () => {
  const log = [];
  const made = await collect({ log });
  assert.equal(made.code, 0, made.err);
  assert.deepEqual(new Set(log.map(([m]) => m)), new Set(['eth_chainId', 'eth_getBlockByNumber']));
  assert.deepEqual(log.slice(1).map(([, p]) => Number(p[0])), Array.from({ length: 61 }, (_, i) => 160 - i));
  assert.match(made.out, /one endpoint, not cross-checked/);
  const file = JSON.parse(made.files[FILE]);
  assert.deepEqual(Object.keys(file), ['chainId', 'format', 'from', 'headers', 'to']);
  assert.deepEqual([file.format, file.chainId, file.from, file.to, file.headers.length], [
    'popper-block-anchor/v1', '8453', { hash: hash(160), number: '160' }, { hash: hash(100), number: '100' }, 61,
  ]);

  const text = await run(['verify', FILE, '--trusted-hash', hash(160)], made);
  assert.equal(text.code, 0, text.err);
  assert.ok(text.out.startsWith(`block 100 has hash ${hash(100)}\n`));
  assert.match(text.out, /block 160, 60 parent links back/);
  const json = await run(['verify', FILE, '--trusted-hash', hash(160), '--json'], made);
  assert.deepEqual(JSON.parse(json.out), {
    ok: true, blockNumber: '100', blockHash: hash(100), declaredChainId: '8453',
    anchor: { kind: 'PARENT_CHAIN', fromNumber: '160', fromHash: hash(160), depth: 60 },
  });
});

test('collect: --json, a node without batches, and the smallest distance', async () => {
  const r = await collect({ batches: false }, COLLECT(101, 100, '--json'));
  assert.equal(r.code, 0, r.err);
  const { ok, headers, sources, to } = JSON.parse(r.out);
  assert.deepEqual([ok, headers, sources, to.hash], [true, 2, 1, hash(100)]);
});

test('collect: two endpoints must agree on chain id and on the newer hash', async () => {
  const argv = COLLECT(160, 100, '--rpc2', RPC2);
  const log = [];
  const good = await collect({}, argv, { [RPC2]: node({ log }) });
  assert.match(good.out, /both endpoints agree/);
  assert.equal(log.length, 2, 'the second endpoint is asked for its chain id and one block');
  const bad = [
    [node({ chainId: 1n }), /disagree on the chain id/], [node({ chain: chainOf(2_001n) }), /disagree on the hash/],
    [node({ lie: () => null }), /does not have the requested block/], [node({ lie: () => blocks.get(159n) }), /different block/],
    [node({ lie: (b) => ({ ...b, hash: null }) }), /different block/],
  ];
  for (const [other, message] of bad) {
    const r = await collect({}, argv, { [RPC2]: other });
    assert.equal(r.code, 1);
    assert.match(r.err, message);
    assert.deepEqual(r.files, {});
  }
});

test('collect: answers that cannot be rebuilt or do not link write nothing', async () => {
  const at = (n, f) => ({ lie: (b, number) => (number === n ? f(b) : b) });
  const other = chainOf(2_001n);
  const bad = [
    [at(130n, () => null), /does not have one of the blocks/], [at(130n, () => []), /does not have one of the blocks/],
    [at(130n, () => blocks.get(131n)), /different block/], [at(130n, (b) => ({ ...b, gasUsed: '0x1' })), /does not hash/],
    [at(130n, (b) => ({ ...b, hash: '0x' + '00'.repeat(32) })), /does not hash/], [at(130n, (b) => ({ ...b, hash: undefined })), /does not hash/],
    [at(130n, (b) => ({ ...b, stateRoot: undefined })), /cannot encode/], [at(130n, (b) => ({ ...b, withdrawalsRoot: undefined })), /cannot encode/],
    [at(130n, () => other.get(130n)), /do not link up/], // a reorg halfway
    [at(130n, () => new Error('header not found')), /header not found/],
    [{ chainId: 0n }, /bad chain id/],
  ];
  for (const [opts, message] of bad) {
    const r = await collect(opts, COLLECT(160, 100, '--json'));
    assert.equal(r.code, 1);
    assert.match(r.err, message);
    assert.equal(JSON.parse(r.out).ok, false);
    assert.deepEqual(r.files, {});
  }
});

test('collect: never overwrites, and checks that before any request', async () => {
  const r = await run(COLLECT(), { files: { [FILE]: 'mine' } });
  assert.equal(r.code, 1);
  assert.match(r.err, /never overwritten/);
  assert.equal(r.files[FILE], 'mine');
});

test('verify: a wrong hash, an edited, malformed or missing file is not proven', async () => {
  const { files } = await collect();
  const verify = (text, h = hash(160), ...more) => run(['verify', FILE, '--trusted-hash', h, ...more], { files: { [FILE]: text } });
  const good = files[FILE];
  const edit = (f) => {
    const a = JSON.parse(good);
    f(a);
    return JSON.stringify(a);
  };
  const cases = [
    [good, hash(159), 'HASH'], [edit((a) => a.headers.splice(5, 1)), hash(160), 'LINK'], [edit((a) => a.headers.reverse()), hash(160), 'HASH'],
    [edit((a) => (a.to.hash = hash(101))), hash(160), 'MISMATCH'], [edit((a) => (a.headers = [])), hash(160), 'EMPTY'],
    [good.replace('{', '{"SENTINEL":"1",'), hash(160), 'FORMAT'], ['SENTINEL', hash(160), 'FORMAT'], ['', hash(160), 'FORMAT'],
    [good.replace('"format"', '"format":"x","format"'), hash(160), 'FORMAT'],
  ];
  for (const [text, h, code] of cases) {
    const r = await verify(text, h, '--json');
    assert.equal(r.code, 1);
    const j = JSON.parse(r.out);
    assert.deepEqual([j.ok, j.code, j.blockHash], [false, code, undefined]);
    assert.equal((await verify(text, h)).out, '');
  }
  const missing = await run(['verify', 'SENTINEL', '--trusted-hash', hash(160)]);
  assert.deepEqual([missing.code, missing.err], [1, 'Error: cannot read the anchor file (ENOENT)\n']);
});

test('usage errors: exit 2, no request, no value echoed', async () => {
  const h = hash(160);
  const bad = [
    [], ['SENTINEL'], ['toString'], ['collect'], ['verify'], ['verify', FILE], ['verify', '--trusted-hash', h], ['verify', 'a', 'b', '--trusted-hash', h],
    ['verify', FILE, '--trusted-hash', 'SENTINEL'], ['verify', FILE, '--trusted-hash', h.slice(0, -2)], ['verify', FILE, '--trusted-hash', h, '--rpc', RPC],
    ['verify', FILE, '--trusted-hash', h, '--trusted-hash', h], ['verify', FILE, '--private-key', 'SENTINEL', '--trusted-hash', h], ['verify', FILE, '--trusted-hash'],
    COLLECT(100, 160), COLLECT(100, 100), COLLECT(8292, 100), COLLECT('latest', 100), COLLECT('0xa0', 100), COLLECT(160, '-1'), COLLECT('0160', 100),
    COLLECT(160, 100, '--private-key', 'SENTINEL'), COLLECT(160, 100, '--SENTINEL'), COLLECT(160, 100, 'SENTINEL'), COLLECT(160, 100, '--rpc', RPC),
    COLLECT(160, 100, '--json', '--json'), COLLECT(160, 100, '--rpc2', RPC.replace('v1', 'v2')), COLLECT(160, 100, '--rpc2', 'http://rpc-two.example.net/'),
    COLLECT(160, 100, '--rpc2', ''), COLLECT(160, 100, '--trusted-hash', h),
  ];
  for (const argv of bad) {
    const r = await run(argv);
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /see --help/);
    assert.equal(r.out, argv.includes('--json') ? r.out : '');
  }
});

test('--help ends with the no-audit-wave note and the wording stays honest', async () => {
  const r = await run(['--help']);
  assert.deepEqual([r.code, r.out], [0, USAGE + '\n']);
  assert.ok(USAGE.endsWith('In no audit wave: needs an owner decision before real use.'));
  assert.doesNotMatch(USAGE, /audited|risk-free|production-ready|private.key/i);
});

test('real files: new file with mode 0600, second run refused, oversized file refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-anchor-'));
  try {
    const file = join(dir, 'a.json');
    const lines = [];
    const io = { writeOut: (s) => lines.push(s), writeErr: (s) => lines.push(s), mkClient: (u) => new RpcClient(u, { fetch: node() }) };
    const argv = ['collect', '--rpc', RPC, '--from-block', '110', '--to-block', '100', '--out', file];
    assert.equal(await main(argv, io), 0);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    writeFileSync(file, 'mine');
    assert.equal(await main(argv, io), 1);
    assert.equal(await main(argv, { ...io, exists: () => false }), 1, 'the write itself refuses too: the file may appear while blocks are read');
    assert.match(lines.at(-1), /never overwritten/);
    assert.equal(readFileSync(file, 'utf8'), 'mine');
    rmSync(file);
    assert.equal(await main(argv, io), 0);
    assert.equal(await main(['verify', file, '--trusted-hash', hash(110)], io), 0);
    const big = join(dir, 'big.json');
    writeFileSync(big, 'é'.repeat(9 * 1024 * 1024)); // too many bytes but few enough characters, so only the limit on reading refuses it
    assert.equal(await main(['verify', big, '--trusted-hash', hash(110)], io), 1);
    assert.match(lines.at(-1), /too large/);
    assert.ok(!lines.join('\n').includes(dir), 'no path is echoed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
