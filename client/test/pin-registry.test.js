// pin-registry.test.js - the deployer tool that prints a pinned registry entry (README "Pin your registry").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRegistryEntry, parseArgs, readRegistryCode, normalizedHostKey, main } from '../tools/pin-registry.mjs';
import { parseTiers, classifyRegistry } from '../js/tiers.js';
import { keccak256Hex } from '../js/keccak.js';
import { hexToBytes, bytesToHex, bigintToBytes } from '../js/bytes.js';
import { selector } from '../js/abi.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { fakeNode, REG } from './helpers/fake-node.js';

const CODE = '0x6001600101';
const mk = (opts) => () => fakeNode({ registryCode: CODE, ...opts });

/** Wrap a fakeNode so specific eth_call selectors return overridden 32-byte uint words. */
function fakeNodeWithCallOverrides(opts, overridesByFn) {
  const client = fakeNode({ registryCode: CODE, ...opts });
  const selToHex = new Map();
  for (const [fnName, val] of Object.entries(overridesByFn)) {
    const fn = REGISTRY_ABI.find((i) => i.type === 'function' && i.name === fnName);
    selToHex.set(selector(fn), bytesToHex(bigintToBytes(BigInt(val), 32)));
  }
  const origBatch = client.ethCallBatch.bind(client);
  client.ethCallBatch = async (calls, tag) => {
    const res = await origBatch(calls, tag);
    return res.map((r, i) => {
      const sel = calls[i].data.slice(0, 10).toLowerCase();
      if (r.ok && selToHex.has(sel)) return { ok: true, data: selToHex.get(sel) };
      return r;
    });
  };
  return client;
}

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

test('parseArgs: known flags only, every flag needs a value, rejects duplicate flags (L3)', () => {
  assert.deepEqual(parseArgs(['--rpc', 'https://a', '--registry', '0x1', '--chain', '8453']), { rpc: 'https://a', registry: '0x1', chain: '8453' });
  assert.throws(() => parseArgs(['--bogus', 'x']), /unknown argument/);
  assert.throws(() => parseArgs(['--rpc']), /missing value/);
  assert.throws(() => parseArgs(['rpc', 'x']), /unknown argument/);
  assert.throws(() => parseArgs(['--rpc', 'https://a', '--rpc', 'https://b']), /duplicate argument/);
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

test('readRegistryCode (H1): block.hash and block.timestamp agreement; multi-RPC missing block.hash rejects, single-RPC warns', async () => {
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
  // H1: multi-RPC with missing block.hash on either endpoint MUST reject (never warn and print)
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({
      registryCode: CODE,
      blockOf: n++
        ? (num) => ({ number: '0x' + num.toString(16), timestamp: '0x100' })
        : (num) => ({ number: '0x' + num.toString(16), hash: '0x' + '11'.repeat(32), timestamp: '0x100' }),
    })),
    /omitted block\.hash/,
  );
  // Single RPC with missing block.hash still warns
  const r1 = await readRegistryCode(['https://a.example'], REG, mk({
    blockOf: (num) => ({ number: '0x' + num.toString(16), timestamp: '0x100' }),
  }));
  assert.equal(r1.blockHash, null);
  assert.ok(r1.warnings.some((w) => /no block hash/.test(w)));
});

test('readRegistryCode (H2): requires bondCount, FEE_SINK, COMMIT_MATURITY, REVEAL_WINDOW, MIN/MAX_COMMIT_DEPOSIT invariants and agreement', async () => {
  // Non-registry contract where any getter reverts or fails
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['bondCount'] })), /bondCount\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ failCalls: ['bondCount'] })), /upstream timeout/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['FEE_SINK'] })), /FEE_SINK\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ failCalls: ['FEE_SINK'] })), /FEE_SINK\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ consts: { feeSink: 0 } })), /FEE_SINK\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['COMMIT_MATURITY'] })), /COMMIT_MATURITY\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['REVEAL_WINDOW'] })), /REVEAL_WINDOW\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['MIN_COMMIT_DEPOSIT'] })), /MIN_COMMIT_DEPOSIT\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['MAX_COMMIT_DEPOSIT'] })), /MAX_COMMIT_DEPOSIT\(\)/);

  // H2 invariant violations (wrong constants or out-of-range deposit bounds)
  await assert.rejects(
    readRegistryCode(['https://a.example'], REG, () => fakeNodeWithCallOverrides({}, { COMMIT_MATURITY: 599n })),
    /COMMIT_MATURITY=599, expected 600/,
  );
  await assert.rejects(
    readRegistryCode(['https://a.example'], REG, () => fakeNodeWithCallOverrides({}, { REVEAL_WINDOW: 3600n })),
    /REVEAL_WINDOW=3600, expected 86400/,
  );
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ consts: { minDeposit: 0n } })), /invalid MIN_COMMIT_DEPOSIT/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ consts: { minDeposit: 100n, maxDeposit: 50n } })), /invalid MAX_COMMIT_DEPOSIT/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ consts: { maxDeposit: 1n << 96n } })), /invalid MAX_COMMIT_DEPOSIT/);

  // Disagreement across endpoints on any of the 6 fields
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
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => (n++ ? fakeNodeWithCallOverrides({}, { COMMIT_MATURITY: 601n }) : fakeNode({ registryCode: CODE }))),
    /disagree on COMMIT_MATURITY\(\)/,
  );
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => (n++ ? fakeNodeWithCallOverrides({}, { REVEAL_WINDOW: 86401n }) : fakeNode({ registryCode: CODE }))),
    /disagree on REVEAL_WINDOW\(\)/,
  );
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, consts: { minDeposit: n++ ? 2000n : 1000n } })),
    /disagree on MIN_COMMIT_DEPOSIT\(\)/,
  );
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, consts: { maxDeposit: n++ ? 2n * 10n ** 18n : 10n ** 18n } })),
    /disagree on MAX_COMMIT_DEPOSIT\(\)/,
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

test('readRegistryCode (M1): rejects same-host endpoints including trailing DNS dot, non-loopback port, IPv4-mapped IPv6, and loopback aliases', async () => {
  assert.equal(normalizedHostKey('https://rpc.example.com./a'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://RPC.EXAMPLE.COM:8443/a'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://rpc.example.com.:8443/b'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://[::ffff:192.0.2.1]:8443/a'), '192.0.2.1');
  assert.equal(normalizedHostKey('https://[::ffff:7f00:1]:8545/a'), '127.0.0.1:8545');
  assert.equal(normalizedHostKey('http://localhost:8545/a'), '127.0.0.1:8545');
  await assert.rejects(
    readRegistryCode(['https://same.example/key1', 'https://SAME.EXAMPLE/key2'], REG, mk({})),
    /share the same host/,
  );
  await assert.rejects(
    readRegistryCode(['https://rpc.example.com/a', 'https://rpc.example.com./b'], REG, mk({})),
    /share the same host/,
  );
  await assert.rejects(
    readRegistryCode(['https://rpc.example.com/a', 'https://rpc.example.com:8443/b'], REG, mk({})),
    /share the same host/,
  );
  await assert.rejects(
    readRegistryCode(['http://localhost:8545/a', 'http://127.0.0.1:8545/b'], REG, mk({})),
    /share the same host/,
  );
  assert.throws(
    () => parseArgs(['--rpc=https://provider.example/SUPER_SECRET_KEY']),
    (e) => /unknown argument: --rpc/.test(e.message) && !e.message.includes('SUPER_SECRET_KEY'),
  );
});

test('readRegistryCode (M4): rejects an endpoint whose chainId flips between probe() and connect()', async () => {
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, (u) => {
      const client = fakeNode({ registryCode: CODE });
      if (u === 'https://b.example') {
        let calls = 0;
        client.chainId = async () => (++calls === 1 ? 31337n : 1n);
      }
      return client;
    }),
    /changed chain id between probe and connect/,
  );
});

test('buildRegistryEntry & main (L3): validates codehash/name/source and accepts whitespace-padded CLI args', async () => {
  const validHash = '0x' + '11'.repeat(32);
  assert.throws(() => buildRegistryEntry({ chainId: 1n, address: REG, codehash: '0x1234' }), /codehash/);
  assert.throws(() => buildRegistryEntry({ chainId: 1n, address: REG, codehash: validHash, name: '' }), /name must be/);
  assert.throws(() => buildRegistryEntry({ chainId: 1n, address: REG, codehash: validHash, name: 'x'.repeat(81) }), /name must be/);
  assert.throws(() => buildRegistryEntry({ chainId: 1n, address: REG, codehash: validHash, source: '' }), /source must be/);
  assert.throws(() => buildRegistryEntry({ chainId: 1n, address: REG, codehash: validHash, source: 'x'.repeat(201) }), /source must be/);

  // main() accepts whitespace-padded --rpc, --rpc2, --registry, --chain via validateSettings()
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (s) => logs.push(s);
  console.error = () => {};
  try {
    const code = await main(
      ['--rpc', '  https://a.example  ', '--rpc2', '  https://b.example  ', '--registry', `  ${REG}  `, '--chain', '  31337  '],
      mk({}),
    );
    assert.equal(code, 0);
    const printed = JSON.parse(logs.join('\n'));
    assert.equal(printed.chainId, 31337);
    assert.equal(printed.address.toLowerCase(), REG);
    // Oversized --name exits with CLI error code 2
    const badNameCode = await main(['--rpc', 'https://a.example', '--registry', REG, '--name', 'n'.repeat(81)], mk({}));
    assert.equal(badNameCode, 2);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
});


