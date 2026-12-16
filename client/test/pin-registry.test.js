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
