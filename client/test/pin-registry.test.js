// pin-registry.test.js - the deployer tool that prints a pinned registry entry (README "Pin your registry").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRegistryEntry, parseArgs, readRegistryCode } from '../tools/pin-registry.mjs';
import { parseTiers, classifyRegistry } from '../js/tiers.js';
import { keccak256Hex } from '../js/keccak.js';
import { hexToBytes } from '../js/bytes.js';
import { fakeNode, REG } from './helpers/fake-node.js';

const CODE = '0x6001600101';
const mk = (opts) => () => fakeNode({ registryCode: CODE, ...opts });

test('readRegistryCode: one endpoint, hashes the code with the client keccak, pinned to a block', async () => {
  const r = await readRegistryCode(['https://a.example'], REG, mk({}));
  assert.equal(r.chainId, 31337n);
  assert.equal(r.size, 5);
  assert.equal(r.codehash, keccak256Hex(hexToBytes(CODE)));
  assert.equal(r.sources, 1);
  assert.equal(r.block, 5n);
});

test('readRegistryCode: two agreeing endpoints; disagreement on code, chain, or missing code is an error', async () => {
  assert.equal((await readRegistryCode(['https://a.example', 'https://b.example'], REG, mk({}))).sources, 2);
  let n = 0;
  await assert.rejects(readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: n++ ? '0x6002600201' : CODE })), /DIFFERENT code/);
  n = 0;
  await assert.rejects(readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, chainIdHex: n++ ? '0x1' : '0x7a69' })), /different chain ids/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ registryCode: '0x' })), /no contract code/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ codeFails: true })), /did not return the registry code/);
});

test('the printed entry is pinned (chainId + address + codehash) and the client classifies that deployment as KNOWN', async () => {
  const r = await readRegistryCode(['https://a.example'], REG, mk({}));
  const e = buildRegistryEntry({ chainId: r.chainId, address: REG, codehash: r.codehash, name: 'My registry' });
  assert.equal(e.chainId, 31337);
  assert.equal(e.address.toLowerCase(), REG);
  assert.equal(e.codehash, r.codehash);
  assert.equal(e.audited, false);
  const tiers = parseTiers({ version: 1, registries: [e], verifiers: [], vaults: [] });
  assert.deepEqual(tiers.warnings, []);
  assert.equal(tiers.registries.length, 1);
  assert.equal(classifyRegistry(tiers, { chainId: 31337n, address: REG, codehash: r.codehash }).known, true);
  // pinned: the same bytecode at another address or on another chain does NOT match
  assert.equal(classifyRegistry(tiers, { chainId: 31337n, address: '0x' + 'bb'.repeat(20), codehash: r.codehash }).known, false);
  assert.equal(classifyRegistry(tiers, { chainId: 1n, address: REG, codehash: r.codehash }).known, false);
});

test('parseArgs: known flags only, every flag needs a value', () => {
  assert.deepEqual(parseArgs(['--rpc', 'https://a', '--registry', '0x1', '--chain', '8453']), { rpc: 'https://a', registry: '0x1', chain: '8453' });
  assert.throws(() => parseArgs(['--bogus', 'x']), /unknown argument/);
  assert.throws(() => parseArgs(['--rpc']), /missing value/);
  assert.throws(() => parseArgs(['rpc', 'x']), /unknown argument/);
});

test('readRegistryCode: rejects head skew > MAX_BLOCK_SKEW and pins to lower head within skew', async () => {
  let n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, latest: n++ ? 100n : 10n })),
    /disagree about the chain head/,
  );
  n = 0;
  const r = await readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, latest: n++ ? 17n : 5n }));
  assert.equal(r.block, 5n);
  assert.deepEqual(r.warnings, []);
});

test('readRegistryCode: block.hash and block.timestamp agreement; missing block hash emits warning', async () => {
  let n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({
      registryCode: CODE,
      hashOf: n++ ? () => '0x' + '22'.repeat(32) : () => '0x' + '11'.repeat(32),
    })),
    /different block hashes/,
  );
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({
      registryCode: CODE,
      timestamp: n++ ? 999999 : 888888,
    })),
    /different block timestamps/,
  );
  // Missing block hash on one endpoint warns instead of failing
  n = 0;
  const r = await readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({
    registryCode: CODE,
    blockOf: n++
      ? (num) => ({ number: '0x' + num.toString(16), timestamp: '0x100' })
      : (num) => ({ number: '0x' + num.toString(16), hash: '0x' + '11'.repeat(32), timestamp: '0x100' }),
  }));
  assert.equal(r.blockHash, null);
  assert.ok(r.warnings.some((w) => /no block hash/.test(w)));
});

test('readRegistryCode: requires bondCount() and FEE_SINK() to respond cleanly and agree across endpoints', async () => {
  // Non-registry contract where bondCount() or FEE_SINK() reverts or fails
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['bondCount'] })), /bondCount\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ failCalls: ['bondCount'] })), /upstream timeout/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['FEE_SINK'] })), /FEE_SINK\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ failCalls: ['FEE_SINK'] })), /FEE_SINK\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ consts: { feeSink: 0 } })), /FEE_SINK\(\)/);
  // Disagreement across endpoints on bondCount() or FEE_SINK()
  let n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, consts: { bondCount: n++ ? 2 : 1 } })),
    /disagree on bondCount\(\)/,
  );
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, consts: { feeSink: n++ ? 8 : 7 } })),
    /disagree on FEE_SINK\(\)/,
  );
});

test('chainId > Number.MAX_SAFE_INTEGER is explicitly rejected in readRegistryCode and buildRegistryEntry', async () => {
  const tooBig = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
  await assert.rejects(
    readRegistryCode(['https://a.example'], REG, mk({ chainIdHex: '0x' + tooBig.toString(16) })),
    /MAX_SAFE_INTEGER/,
  );
  assert.throws(
    () => buildRegistryEntry({ chainId: tooBig, address: REG, codehash: '0x' + '11'.repeat(32) }),
    /MAX_SAFE_INTEGER/,
  );
  assert.throws(
    () => buildRegistryEntry({ chainId: 0n, address: REG, codehash: '0x' + '11'.repeat(32) }),
    /MAX_SAFE_INTEGER/,
  );
});

test('readRegistryCode: warns when --rpc and --rpc2 share the same hostKey', async () => {
  const r = await readRegistryCode(['https://same.example/key1', 'https://SAME.EXAMPLE/key2'], REG, mk({}));
  assert.equal(r.sources, 2);
  assert.ok(r.warnings.some((w) => /same host/.test(w)));
});

